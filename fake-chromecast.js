#!/usr/bin/env node
// Run castnow against a pretend Chromecast. Nothing is sent to a real device.
//
//   node fake-chromecast.js video.mkv        (from the castnow source folder)
//   tail -f /tmp/castnow-fake/cast.log       (in a second terminal)
//
// Set CASTNOW=/path/to/castnow to use a copy somewhere else.
// Resume history and .castnowrc come from /tmp/castnow-fake, not your home.

var fs = require('fs');
var path = require('path');
var http = require('http');
var Module = require('module');
var EventEmitter = require('events');
var execFileSync = require('child_process').execFileSync;

var root = path.resolve(process.env.CASTNOW || process.cwd());
var timeline;
try {
  timeline = require(require.resolve('chromecast-player/timelineHelper', { paths: [root] }));
} catch (e) {
  // Minimal fallback so the fake works without castnow's node_modules installed.
  timeline = function(player) {
    var startedAt = null;
    var offset = 0;
    var playing = false;
    player.on('playing', function(status) {
      playing = true;
      startedAt = Date.now();
      if (status && typeof status.currentTime === 'number') offset = status.currentTime * 1000;
    });
    player.on('paused', function(status) {
      if (playing && startedAt) offset += Date.now() - startedAt;
      if (status && typeof status.currentTime === 'number') offset = status.currentTime * 1000;
      playing = false;
      startedAt = null;
    });
    player.on('idle', function(status) {
      if (status && typeof status.currentTime === 'number') offset = status.currentTime * 1000;
      playing = false;
      startedAt = null;
    });
    return {
      getPosition: function() {
        return offset + (playing && startedAt ? Date.now() - startedAt : 0);
      }
    };
  };
}

var home = '/tmp/castnow-fake';
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
var logFile = path.join(home, 'cast.log');
fs.writeFileSync(logFile, '');
var log = function() {
  var line = require('util').format.apply(null, arguments);
  fs.appendFileSync(logFile, new Date().toTimeString().slice(0, 8) + '  ' + line + '\n');
};

var p = new EventEmitter();
var tl = timeline(p);
var session = 0;

// What `q` uses to close the receiver app, like `catt stop`.
p.session = { sessionId: 'fake' };
p.platform = { receiver: { stop: function(id, cb) { log('QUIT RECEIVER APP'); cb(null, []); } } };
var media = {};
var volume = { level: 0.5, muted: false };

// Length of a local file according to ffprobe, else ten minutes.
var durationOf = function(info) {
  var file = info && info.metadata && info.metadata.filePath;
  try {
    return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] })) || 600;
  } catch (e) {
    return 600;
  }
};

// Like many real status updates, only the first one for a file includes `media`.
var send = function(state, extra, withMedia) {
  var status = { mediaSessionId: session, playerState: state, currentTime: tl.getPosition() / 1000 };
  Object.keys(extra || {}).forEach(function(k) { status[k] = extra[k]; });
  if (withMedia) status.media = media;
  p.currentSession = status;
  p.emit(state.toLowerCase(), status);
  p.emit('status', status);
};

// Fetch each active subtitle, to show what the TV would receive.
var showSubtitles = function(ids) {
  (ids || []).forEach(function(id) {
    var track = (media.tracks || [])[id - 1];
    if (!track) return log('no subtitle track %s', id);
    http.get(track.trackContentId, function(res) {
      var body = '';
      res.on('data', function(d) { body += d; });
      res.on('end', function() {
        log('subtitle %s "%s" %s\n%s', id, track.name, track.trackContentId,
          body.split(/\r?\n/).slice(0, 5).join('\n'));
      });
    }).on('error', function(e) { log('subtitle fetch failed: %s', e.message); });
  });
};

p.load = function(item, cb) {
  session++;
  media = {};
  Object.keys(item.media || {}).forEach(function(k) { media[k] = item.media[k]; });
  media.duration = durationOf(media);
  log('LOAD %s start=%s tracks=%s active=%j', item.path, item.startTime || 0,
    (media.tracks || []).length, item.activeTrackIds || []);
  send('PLAYING', { currentTime: item.startTime || 0, activeTrackIds: item.activeTrackIds }, true);
  showSubtitles(item.activeTrackIds);
  if (cb) cb(null, p.currentSession);
};
p.getStatus = function(cb) {
  setImmediate(function() {
    var full = {};
    Object.keys(p.currentSession || {}).forEach(function(k) { full[k] = p.currentSession[k]; });
    full.currentTime = (tl.getPosition() || 0) / 1000;
    full.media = media;
    cb(null, full);
  });
};
p.getPosition = function() { return tl.getPosition(); };
p.seek = function(seconds, cb) {
  log('SEEK %s', Number(seconds).toFixed(1));
  send(p.currentSession.playerState, { currentTime: Number(seconds) });
  if (cb) cb(null);
};
p.play = function() { log('PLAY'); send('PLAYING'); };
p.pause = function() { log('PAUSE'); send('PAUSED'); };
p.stop = function(cb) {
  log('STOP');
  send('IDLE', { idleReason: 'CANCELLED' });
  if (cb) cb(null);
};
p.sessionRequest = function(request, cb) {
  log('%s %j', request.type, request.activeTrackIds);
  p.currentSession.activeTrackIds = request.activeTrackIds;
  showSubtitles(request.activeTrackIds);
  if (cb) cb(null);
};
var setVolume = function(level, muted, cb) {
  volume = { level: level, muted: muted };
  log('VOLUME %s%s', level.toFixed(2), muted ? ' (muted)' : '');
  if (cb) cb(null, volume);
};
p.getVolume = function(cb) { cb(null, volume); };
p.setVolume = function(level, cb) { setVolume(level, volume.muted, cb); };
p.mute = function(cb) { setVolume(volume.level, true, cb); };
p.unmute = function(cb) { setVolume(volume.level, false, cb); };

setInterval(function() {
  var s = p.currentSession;
  if (s && s.playerState === 'PLAYING' && tl.getPosition() / 1000 >= media.duration) {
    log('FINISHED');
    send('IDLE', { idleReason: 'FINISHED', currentTime: media.duration });
  }
}, 500);

var fakePlayer = function() {
  var plugins = [];
  return {
    use: function(fn) { plugins.push(fn); },
    attach: function() { console.log('The fake only supports playing files or URLs.'); process.exit(1); },
    launch: function(options, cb) {
      var ctx = new EventEmitter();
      ctx.mode = 'launch';
      ctx.options = options;
      var i = 0;
      var next = function() {
        if (i < plugins.length) return plugins[i++](ctx, next);
        cb(null, p, ctx);
        p.load(ctx.options);
      };
      next();
    }
  };
};

var load = Module._load;
Module._load = function(request) {
  if (request === 'chromecast-player') return fakePlayer;
  return load.apply(this, arguments);
};

process.argv = [process.argv[0], path.join(root, 'index.js')]
  .concat(process.argv.slice(2), ['--myip', '127.0.0.1']);
require(path.join(root, 'index.js'));
