var fs = require('fs');
var rangeParser = require('range-parser');
var mime = require('mime');

var mimeLib = mime.default || mime;

module.exports = function(req, res, filePath) {
  var stat;
  try {
    stat = fs.statSync(filePath);
  } catch (e) {
    res.statusCode = 404;
    return res.end('not found');
  }
  var total = stat.size;
  var range = req.headers.range;
  var type = (mimeLib.getType ? mimeLib.getType(filePath) : (mimeLib.lookup ? mimeLib.lookup(filePath) : null)) || 'application/octet-stream';

  res.setHeader('Content-Type', type);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (range) {
    var parsed = rangeParser(total, range);
    if (parsed === -1) {
      res.statusCode = 416;
      res.setHeader('Content-Range', 'bytes */' + total);
      return res.end();
    }
    if (parsed && parsed !== -2 && parsed[0]) {
      var part = parsed[0];
      var chunksize = (part.end - part.start) + 1;
      res.setHeader('Content-Range', 'bytes ' + part.start + '-' + part.end + '/' + total);
      res.setHeader('Content-Length', chunksize);
      res.statusCode = 206;
      if (req.method === 'HEAD') return res.end();
      var stream = fs.createReadStream(filePath, { start: part.start, end: part.end });
      stream.on('error', function() { res.destroy(); });
      return stream.pipe(res);
    }
  }

  res.setHeader('Content-Length', total);
  res.statusCode = 200;
  if (req.method === 'HEAD') return res.end();
  var full = fs.createReadStream(filePath);
  full.on('error', function() { res.destroy(); });
  return full.pipe(res);
};
