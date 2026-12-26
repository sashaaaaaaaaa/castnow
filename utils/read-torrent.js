// Load a torrent from a magnet link, an http(s) URL or a local file.
var fs = require('fs');
var got = require('got');
var parseTorrent = require('parse-torrent');

module.exports = function(source, cb) {
  var parse = function(err, data) {
    if (err) return cb(err);
    var torrent;
    try {
      torrent = parseTorrent(data);
      if (!torrent.infoHash) throw new Error('Not a valid torrent or magnet link');
    } catch (e) {
      return cb(e);
    }
    cb(null, torrent);
  };

  // Callbacks are always asynchronous.
  if (/^magnet:/.test(source)) return process.nextTick(parse, null, source);
  if (/^https?:\/\//.test(source)) return got(source, { encoding: null }, parse);
  fs.readFile(source, parse);
};
