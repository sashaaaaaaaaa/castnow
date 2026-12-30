var fs = require('fs');
var diveSync = require('diveSync');
var path = require('path');
var join = path.join;
var extname = path.extname;
var debug = require('debug')('castnow:directories');

var acceptedExtensions = {
  '.mp3': true,
  '.mp4': true,
  '.m4v': true,
  '.mov': true,
  '.mkv': true,
  '.mk3d': true,
  '.mka': true,
  '.webm': true,
  '.ts': true,
  '.m2ts': true,
  '.mts': true,
  '.avi': true,
  '.flac': true,
  '.aac': true,
  '.m4a': true,
  '.ogg': true,
  '.wav': true
};

function filter(filePath, dir) {
  if (dir) return true;
  return acceptedExtensions[extname(filePath).toLowerCase()];
}

var isDir = function(item) {
  return fs.existsSync(item.path) && fs.lstatSync(item.path).isDirectory();
};

// check which items in the playlist are
// actually directories and get all mp4 and
// mp3 files out of those.
var flattenFiles = function(playlist, recursive) {
  var items = [];
  playlist.forEach(function(item) {
    if (isDir(item)) {
      debug('directory found: %s', item.path);
      var opts = { recursive: recursive, filter: filter };
      var files = [];
      diveSync(item.path, opts, function(err, file) {
        if (err) throw err;
        debug('added file %s', file);
        files.push(file);
      });
      // Natural order, so that ep2 comes before ep10.
      files.sort(function(a, b) {
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      }).forEach(function(file) {
        items.push({ path: file });
      });
      return;
    }
    items.push(item);
  });
  return items;
};

var directories = function(ctx, next) {
  if (ctx.mode !== 'launch') return next();
  ctx.options.playlist = flattenFiles(ctx.options.playlist, ctx.options.recursive);
  next();
};

module.exports = directories;
