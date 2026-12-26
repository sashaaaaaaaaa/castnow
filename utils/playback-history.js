var fs = require('fs');
var path = require('path');

var home = process.env[(process.platform === 'win32') ? 'USERPROFILE' : 'HOME'] || process.cwd();
var historyPath = path.join(home, '.castnow-history.json');

function read() {
  try {
    var data = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch (err) {
    return {};
  }
}

function write(data) {
  var tmp = historyPath + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, historyPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (ignore) {}
  }
}

exports.get = function(key) {
  return key ? read()[key] : null;
};

exports.save = function(key, position, duration) {
  if (!key || !isFinite(position) || position < 0) return;
  var data = read();
  // Avoid retaining entries for media which has effectively finished.
  if (duration > 0 && position >= duration - 30) {
    delete data[key];
  } else {
    data[key] = {
      position: Math.floor(position),
      duration: duration > 0 ? Math.floor(duration) : null,
      updatedAt: Math.floor(Date.now() / 1000)
    };
  }
  write(data);
};

exports.remove = function(key) {
  if (!key) return;
  var data = read();
  delete data[key];
  write(data);
};
