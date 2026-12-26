// Sets up subtitles, MKV tracks and the resume position for each item as it is loaded.
var path = require('path');
var xtend = require('xtend');
var history = require('../utils/playback-history');
var subtitles = require('./subtitles');
var tracks = require('./tracks');

var keyFor = function(options, item, single) {
  if (options.isStdin) return null;
  var filePath = item.media && item.media.metadata && item.media.metadata.filePath;
  if (filePath) return path.resolve(filePath);
  // Torrents are replaced by a local stream URL, so use what was typed.
  if (single && options.originalKey) return options.originalKey;
  return typeof item.path === 'string' ? item.path : null;
};

module.exports = function(ctx, next) {
  if (ctx.mode !== 'launch') return next();
  var options = ctx.options;
  var single = options.playlist.length + (options.loop ? 0 : options.playlist_history.length) === 1;
  // --subtitles belongs to the file that plays first.
  var external = options.subtitles;
  var first = null;

  // Calls back with a copy of `item` to load, leaving the queued one untouched.
  var prepare = function(item, cb) {
    first = first || item;
    var load = xtend(item);
    if (item.media) load.media = xtend(item.media);
    load.activeTrackIds = [];
    tracks.prepare(options, load, function(embedded, switcher) {
      subtitles.prepare(ctx.options, load, item === first ? external : null, embedded, function() {
        var key = keyFor(options, load, single);
        var saved = key && history.get(key);
        cb({
          load: load,
          audioSwitcher: switcher,
          resumeKey: key,
          resumeAt: saved && saved.position > 0 ? saved.position : 0
        });
      });
    });
  };

  // The first item was already merged into the options; it is the last one played.
  var current = options.loop ? options.playlist[options.playlist.length - 1] : options.playlist_history[0];
  prepare(current, function(session) {
    ctx.options.media = session.load.media;
    ctx.options.activeTrackIds = session.load.activeTrackIds;
    ctx.options.audioSwitcher = session.audioSwitcher;
    ctx.options.resumeKey = session.resumeKey;
    // An explicit --seek always wins over the automatic resume position.
    if (!ctx.options.seek && session.resumeAt) {
      ctx.options.seek = String(session.resumeAt);
      ctx.options.resumePosition = session.resumeAt;
    }
    ctx.options.prepareItem = prepare;
    next();
  });
};
