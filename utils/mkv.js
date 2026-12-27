// Track listing, subtitle extraction and audio remuxing via ffprobe/ffmpeg.
var execFile = require('child_process').execFile;
var fs = require('fs');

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
  // MP4 audio support varies by ffmpeg build; try common encoders before failing.
  var codecs = audio.codec === 'aac'
    ? [['-c:a', 'copy']]
    : [
        ['-c:a', 'aac', '-ac', '2', '-b:a', '192k'],
        ['-c:a', 'libmp3lame', '-ac', '2', '-b:a', '192k'],
        ['-c:a', 'ac3', '-ac', '2', '-b:a', '192k'],
        ['-c:a', 'mp2', '-ac', '2', '-b:a', '192k']
      ];

  var tryCodec = function(i, lastErr) {
    if (i === codecs.length) return cb(lastErr || new Error('No usable audio encoder for remux'));
    var args = ['-v', 'error', '-nostdin', '-y', '-i', file, '-map', '0:v:0', '-map', '0:' + audio.index,
      '-c:v', 'copy'].concat(codecs[i], ['-movflags', '+faststart', output]);
    execFile('ffmpeg', args, { maxBuffer: 10 * 1024 * 1024 }, function(err) {
      if (!err) return cb(null);
      // Try the next encoder only for encoder/codec-selection failures.
      var msg = String(err.message || err);
      if (/Unknown encoder|Encoder .* not found|Error selecting an encoder/i.test(msg)) {
        try { fs.unlinkSync(output); } catch (e) {}
        return tryCodec(i + 1, err);
      }
      cb(err);
    });
  };

  tryCodec(0);
};
