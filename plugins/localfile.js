var http = require('http');
var internalIp = require('internal-ip');
var router = require('router');
var path = require('path');
var serveMp4 = require('../utils/serve-mp4');
var debug = require('debug')('castnow:localfile');
var fs = require('fs');
var mime = require('mime');

var internalIpLib = internalIp.default || internalIp;
var mimeLib = mime.default || mime;

var isFile = function(item) {
  return fs.existsSync(item.path) && fs.statSync(item.path).isFile();
};

var contains = function(arr, cb) {
  for (var i=0, len=arr.length; i<len; i++) {
    if (cb(arr[i], i)) return true;
  }
  return false;
};

var localfile = function(ctx, next) {
  if (ctx.mode !== 'launch') return next();
  if (!contains(ctx.options.playlist, isFile)) return next();

  var route = router();
  var list = ctx.options.playlist.slice(0);
  var ip = (ctx.options.myip || (internalIpLib.internalIpV4Sync && internalIpLib.internalIpV4Sync()) || (internalIpLib.v4 && internalIpLib.v4.sync && internalIpLib.v4.sync()));
  var port = ctx.options['localfile-port'] || 4100;

  ctx.options.playlist = list.map(function(item, idx) {
    if (!isFile(item)) return item;
    var mimeType = (mimeLib.getType ? mimeLib.getType(item.path) : (mimeLib.lookup ? mimeLib.lookup(item.path) : null)) || 'application/octet-stream';
    var type = mimeType.split('/')[0];
    if (type !== 'audio' && type !== 'video') mimeType = 'video/mp4';
    return {
      path: 'http://' + ip + ':' + port + '/' + idx,
      type: mimeType,
      media: {
        metadata: {
          filePath: item.path,
          title: path.basename(item.path)
        }
      }
    };
  });

  route.all('/:idx', function(req, res) {
    if (!list[req.params.idx]) {
      res.statusCode = '404';
      return res.end('page not found');
    }
    debug('incoming request serving %s', list[req.params.idx].path);
    serveMp4(req, res, list[req.params.idx].path);
  });

  http.createServer(function(req, res) {
    route(req, res, function(err) {
      if (res.headersSent) return;
      res.statusCode = err ? (err.status || err.statusCode || 500) : 404;
      res.end(err ? (err.message || 'Server Error') : 'Not Found');
    });
  }).listen(port);
  debug('started webserver on address %s using port %s', ip, port);
  next();

};

module.exports = localfile;
