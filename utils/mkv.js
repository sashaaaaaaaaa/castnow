// Track listing, subtitle extraction and audio remuxing via ffprobe/ffmpeg.
var execFile = require('child_process').execFile;

var TEXT_CODECS = ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'];

var describe = function(stream, number) {
  var tags = stream.tags || {};
  var language = tags.language || 'und';
  return {
    index: stream.index,
    codec: stream.codec_name,
    language: language,
    name: tags.title || (language !== 'und' ? language : 'Track ' + number),
    isDefault: !!(stream.disposition && stream.disposition.default)
  };
};

exports.probe = function(file, cb) {
  execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', file],
    { maxBuffer: 10 * 1024 * 1024 }, function(err, stdout) {
      if (err) return cb(err);
      var streams;
      try { streams = JSON.parse(stdout).streams || []; } catch (e) { return cb(e); }
      var ofType = function(type) {
        return streams.filter(function(s) { return s.codec_type === type; });
      };
      cb(null, {
        audio: ofType('audio').map(function(s, i) { return describe(s, i + 1); }),
        // Image based subtitles (PGS, VobSub) can't be converted to text.
        subtitles: ofType('subtitle').filter(function(s) {
          return TEXT_CODECS.indexOf(s.codec_name) !== -1;
        }).map(function(s, i) { return describe(s, i + 1); })
      });
    });
};

exports.extractSubtitle = function(file, index, cb) {
  execFile('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:' + index, '-f', 'webvtt', 'pipe:1'],
    { maxBuffer: 50 * 1024 * 1024 }, cb);
};

// Copy the video and one audio track into a seekable MP4.
exports.remux = function(file, audio, output, cb) {
  var codec = audio.codec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k'];
  execFile('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', file, '-map', '0:v:0', '-map', '0:' + audio.index,
    '-c:v', 'copy'].concat(codec, ['-movflags', '+faststart', output]),
    { maxBuffer: 10 * 1024 * 1024 }, cb);
};
