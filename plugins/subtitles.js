var http = require('http');
var fs = require('fs');
var path = require('path');
var srt2vtt = require('srt2vtt');
var internalIp = require('internal-ip');
var debug = require('debug')('castnow:subtitles');
var got = require('got');
var trackMatch = require('../utils/track-match');

var gotClient = got.default || got;
var internalIpLib = internalIp.default || internalIp;

var srtToVtt = function(options, cb) {
  var source = options.subtitles;
  var encoder = options['bypass-srt-encoding'] ? srt2vtt.raw : srt2vtt;
  var handleContent = function(err, content) {
    if (err) return cb(err);
    if (!isSrt(source)) return cb(null, content);
    encoder(content, function(err, data) {
      if (err) return cb(err);
      debug('converted srt to vtt: %s', source);
      cb(null, data);
    });
  };

  if (fs.existsSync(source)) return fs.readFile(source, handleContent);
  Promise.resolve(gotClient(source, { responseType: 'text' })).then(function(res) {
    handleContent(null, res && typeof res.body === 'string' ? res.body : String(res || ''));
  }).catch(function(err) { handleContent(err); });
};

var findSubtitles = function(videoPath) {
  var base = path.join(path.dirname(videoPath), path.basename(videoPath, path.extname(videoPath)));
  var found = [base + '.srt', base + '.vtt'].filter(function(file) { return fs.existsSync(file); })[0];
  if (found) debug('subtitles found in %s', found);
  return found;
};

var isSrt = function(path) {
  return path.substr(-4).toLowerCase() === '.srt';
};

// Shift WebVTT cue timestamps while leaving headers and cue identifiers intact.
var applyOffset = function(vtt, offset) {
  if (!offset) return vtt;
  var shift = Math.round(offset * 1000);
  var shiftStamp = function(stamp) {
    var parts = stamp.split(':');
    var hours = parts.length === 3 ? parseInt(parts[0], 10) : 0;
    var minutes = parseInt(parts[parts.length - 2], 10);
    var secondsParts = parts[parts.length - 1].split('.');
    var millis = ((hours * 3600 + minutes * 60 + parseInt(secondsParts[0], 10)) * 1000) + parseInt(secondsParts[1], 10) + shift;
    millis = Math.max(0, millis);
    var h = Math.floor(millis / 3600000);
    var m = Math.floor((millis % 3600000) / 60000);
    var sec = Math.floor((millis % 60000) / 1000);
    var ms = millis % 1000;
    var pad = function(n, width) { var value = String(n); while (value.length < width) value = '0' + value; return value; };
    if (parts.length === 2 && (h > 0 || m >= 60)) {
      return pad(h, 2) + ':' + pad(m % 60, 2) + ':' + pad(sec, 2) + '.' + pad(ms, 3);
    }
    return (parts.length === 3 ? pad(h, 2) + ':' : '') + pad(m + (parts.length === 2 ? h * 60 : 0), 2) + ':' + pad(sec, 2) + '.' + pad(ms, 3);
  };
  // Only timing lines are changed, so timestamps in subtitle text stay as written.
  return vtt.replace(/^[ \t]*(?:\d+:)?\d{2}:\d{2}\.\d{3}[ \t]+-->.*$/gm, function(line) {
    return line.replace(/(\d{2,}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})/g, shiftStamp);
  });
};

var textTrackStyle = function(options) {
  return {
    backgroundColor: '#00000000',
    foregroundColor: options['subtitle-color'] || '#FFFF00FF',
    edgeType: 'OUTLINE',
    edgeColor: '#000000FF',
    fontScale: options['subtitle-scale'],
    fontStyle: 'NORMAL',
    fontFamily: 'Droid Sans',
    fontGenericFamily: 'SANS_SERIF',
    windowColor: '#AA00FFFF',
    windowRoundedCornerRadius: 10,
    windowType: 'NONE'
  };
};

var sources = []; // tracks of the item now playing
var generation = 0;
// Keeps addresses unique across runs, so the receiver can't reuse an earlier video's file.
var run = Date.now().toString(36);
var offset = 0;
var address = null;

var serve = function(options) {
  if (address) return address;
  var port = options['subtitle-port'] || 4101;
  var ip = options.myip || (internalIpLib && internalIpLib.internalIpV4Sync && internalIpLib.internalIpV4Sync()) || (internalIpLib && internalIpLib.v4 && internalIpLib.v4.sync && internalIpLib.v4.sync()) || (ip && ip.v4 && ip.v4.sync && ip.v4.sync());
  address = 'http://' + ip + ':' + port;

  http.createServer(function(req, res) {
    debug('incoming request %s', req.url);
    var source = sources[Number(req.url.split('/')[2])];
    if (!source) {
      res.statusCode = 404;
      return res.end();
    }
    var body = Buffer.from(applyOffset(source.data, offset), 'utf8');
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Content-Length': body.length,
      'Content-type': 'text/vtt;charset=utf-8'
    });
    res.end(body);
  }).listen(port);
  debug('started webserver on address %s using port %s', ip, port);

  options.adjustSubtitleOffset = function(delta) {
    offset = Math.round((offset + delta) * 1000) / 1000;
    debug('subtitle offset changed to %s seconds', offset);
    return offset;
  };
  options.getSubtitleOffset = function() { return offset; };
  return address;
};

var preferredSubtitleId = function(found, options) {
  var idx = trackMatch.findPreferredIndex(found, {
    language: options['subtitle-language'],
    track: options['subtitle-track']
  });
  return idx === -1 ? null : idx + 1;
};

// Adds text tracks to `item`. `external` is a subtitle file or URL given for it;
// without one, a file named like the video is used.
var prepare = function(options, item, external, embedded, cb) {
  var filePath = item.media && item.media.metadata && item.media.metadata.filePath;
  var source = external || (filePath && findSubtitles(filePath));

  var attach = function(found, active) {
    sources = found;
    generation++;
    offset = parseFloat(options['subtitle-offset'] || 0);
    if (!isFinite(offset)) offset = 0;
    if (!found.length) return cb();
    var url = serve(options) + '/' + run + '-' + generation + '/';
    item.media = item.media || {};
    item.media.textTrackStyle = textTrackStyle(options);
    item.media.tracks = found.map(function(track, i) {
      return {
        trackId: i + 1,
        type: 'TEXT',
        trackContentId: url + i,
        trackContentType: 'text/vtt',
        name: track.name,
        language: track.language,
        subtype: 'SUBTITLES'
      };
    });
    // External file or an explicit request starts on track 1. Embedded-only
    // playlists prefer the configured subtitle language, then the MKV default track.
    if (active) {
      item.activeTrackIds = [1];
    } else if (found.length) {
      var preferred = preferredSubtitleId(found, options);
      var defaultId = 1;
      for (var i = 0; i < found.length; i++) {
        if (found[i].isDefault) {
          defaultId = i + 1;
          break;
        }
      }
      item.activeTrackIds = [preferred || defaultId];
    } else {
      item.activeTrackIds = [];
    }
    cb();
  };

  if (!source) return attach(embedded, false);
  srtToVtt({ subtitles: source, 'bypass-srt-encoding': options['bypass-srt-encoding'] }, function(err, data) {
    if (err) return attach(embedded, false);
    attach([{ name: 'External', language: 'und', data: String(data) }].concat(embedded), true);
  });
};

exports.prepare = prepare;
exports.applyOffset = applyOffset;
