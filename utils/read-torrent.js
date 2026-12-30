// Load a torrent from a magnet link, an http(s) URL or a local file.
var fs = require('fs');
var got = require('got');
var parseTorrent = null; // ESM-only package; loaded lazily via import()

var gotClient = got.default || got;
var parseTorrentFn = null;

module.exports = function(source, cb) {
  var parse = function(err, data) {
    if (err) return cb(err);
    Promise.resolve().then(function() {
      var fn = parseTorrentFn;
      if (typeof fn === 'function') return fn;
      return import('parse-torrent').then(function(m) { parseTorrentFn = m.default || m; return parseTorrentFn; });
    }).then(function(fn) {
      return typeof fn === 'function' ? fn(data) : Promise.reject(new Error('parse-torrent unavailable'));
    }).then(function(torrent) {
      if (Array.isArray(torrent)) torrent = torrent[0];
      if (!torrent || !torrent.infoHash) throw new Error('Not a valid torrent or magnet link');
      cb(null, torrent);
    }).catch(function(e) {
      cb(e);
    });
  };

  // Callbacks are always asynchronous.
  if (/^magnet:/.test(source)) return process.nextTick(parse, null, source);
  if (/^https?:\/\//.test(source)) {
    return Promise.resolve(gotClient(source, { responseType: 'buffer' })).then(function(res) {
      parse(null, res && res.body ? res.body : res);
    }).catch(function(err) { parse(err); });
  }
  fs.readFile(source, parse);
};
