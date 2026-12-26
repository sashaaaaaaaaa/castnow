// Offers the embedded audio and subtitle tracks of a single local MKV file.
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var internalIp = require('internal-ip');
var mkv = require('../utils/mkv');
var serveMp4 = require('../utils/serve-mp4');
var debug = require('debug')('castnow:tracks');

var served = {}; // URL name -> temporary file
var directories = [];
var switchers = 0;
var run = Date.now().toString(36); // keeps addresses unique across runs
var listening = false;

var removeDirectory = function(directory) {
  try {
    fs.readdirSync(directory).forEach(function(name) { fs.unlinkSync(path.join(directory, name)); });
    fs.rmdirSync(directory);
  } catch (e) {}
};

var serve = function(port) {
  if (listening) return;
  listening = true;
  process.once('exit', function() { directories.forEach(removeDirectory); });
  http.createServer(function(req, res) {
    var target = served[req.url.slice(1)];
    if (!target) {
      res.statusCode = 404;
      return res.end('page not found');
    }
    serveMp4(req, res, target);
  }).listen(port);
};

// The receiver can't switch audio inside an MKV, so each other track gets its own file.
var audioSwitcher = function(options, file, tracks) {
  var files = {};
  var directory = null;
  var original = null;
  var current = 0;
  var port = options['tracks-port'] || 4105;
  var ip = options.myip || internalIp.v4.sync();
  tracks.forEach(function(t, i) { if (t.isDefault && !current) current = i; });
  var initial = current;

  var id = run + '-' + (++switchers);
  var disposed = false;
  serve(port);

  var dispose = function() {
    disposed = true;
    Object.keys(files).forEach(function(number) { delete served[id + '-' + number]; });
    if (directory) removeDirectory(directory);
  };

  return {
    tracks: tracks,
    current: function() { return current; },
    dispose: dispose,
    // Calls back with what to load: { path, type }.
    select: function(number, originalItem, cb) {
      original = original || originalItem;
      var done = function(item) {
        current = number;
        cb(null, item);
      };
      if (number === initial) return done(original);
      var item = { path: 'http://' + ip + ':' + port + '/' + id + '-' + number, type: 'video/mp4' };
      if (files[number]) return done(item);
      if (!directory) {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'castnow-'));
        directories.push(directory);
      }
      var output = path.join(directory, number + '.mp4');
      mkv.remux(file, tracks[number], output, function(err) {
        // The queue may have moved on while ffmpeg was running.
        if (disposed) return removeDirectory(directory);
        if (err) {
          try { fs.unlinkSync(output); } catch (e) {}
          return cb(err);
        }
        files[number] = served[id + '-' + number] = output;
        done(item);
      });
    }
  };
};

// Calls back with the item's embedded subtitles and, if it has several, an audio switcher.
exports.prepare = function(options, item, cb) {
  var file = item.media && item.media.metadata && item.media.metadata.filePath;
  if (!file || options.tomp4 || !/\.mkv$/i.test(file)) return cb([], null);

  mkv.probe(file, function(err, info) {
    if (err) {
      console.log('Could not read MKV tracks (are ffmpeg and ffprobe installed?)');
      debug('probe failed: %o', err);
      return cb([], null);
    }
    var switcher = info.audio.length > 1 ? audioSwitcher(options, file, info.audio) : null;
    if (info.subtitles.length) console.log('Extracting subtitle tracks...');

    var found = [];
    var extract = function(i) {
      if (i === info.subtitles.length) return cb(found, switcher);
      var track = info.subtitles[i];
      mkv.extractSubtitle(file, track.index, function(err, vtt) {
        if (err) debug('could not extract subtitle %s: %o', track.index, err);
        else found.push({
          name: track.name,
          language: track.language,
          data: vtt,
          isDefault: !!track.isDefault
        });
        extract(i + 1);
      });
    };
    extract(0);
  });
};
