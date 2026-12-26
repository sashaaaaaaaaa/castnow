var path = require('path');

// Remember what was asked for before later plugins replace it with a stream URL.
module.exports = function(ctx, next) {
  if (ctx.mode !== 'launch' || !ctx.options.playlist || ctx.options.playlist.length !== 1) return next();
  var identity = ctx.options.playlist[0].path;
  if (/\.xspf$/i.test(identity)) return next();
  ctx.options.originalKey = /^https?:\/\//i.test(identity) || /^magnet:/i.test(identity)
    ? identity
    : path.resolve(identity);
  next();
};
