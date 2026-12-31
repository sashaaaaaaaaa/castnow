// Track listing, subtitle extraction and audio remuxing via ffprobe/ffmpeg.
var execFile = require('child_process').execFile;
var fs = require('fs');
var os = require('os');
var path = require('path');
var debug = require('debug')('castnow:mkv');

var TEXT_CODECS = ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'];

var describe = function(stream, number) {
  var tags = stream.tags || {};
  var language = tags.language || 'und';
  var disposition = stream.disposition || {};
  return {
    index: stream.index,
    codec: stream.codec_name,
    language: language,
    title: tags.title || '',
    name: tags.title || (language !== 'und' ? language : 'Track ' + number),
    isDefault: !!disposition.default,
    isForced: !!disposition.forced,
    isHearingImpaired: !!disposition.hearing_impaired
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

var extractSubtitle = function(file, index, cb) {
  execFile('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:' + index, '-f', 'webvtt', 'pipe:1'],
    { maxBuffer: 50 * 1024 * 1024 }, cb);
};

var extractOneByOne = function(file, indexes, cb) {
  var results = [];
  var next = function(i) {
    if (i === indexes.length) return cb(results);
    extractSubtitle(file, indexes[i], function(err, vtt) {
      if (err) debug('could not extract subtitle %s: %o', indexes[i], err);
      results[i] = err ? null : vtt;
      next(i + 1);
    });
  };
  next(0);
};

// Every ffmpeg run reads the whole file, so write all the tracks in one run.
// Calls back with one entry per index: the WebVTT text, or null if it failed.
exports.extractSubtitles = function(file, indexes, cb) {
  if (!indexes.length) return cb([]);
  var directory;
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'castnow-subs-'));
  } catch (e) {
    return extractOneByOne(file, indexes, cb);
  }
  var outputs = indexes.map(function(index) { return path.join(directory, index + '.vtt'); });
  var cleanup = function() {
    outputs.forEach(function(output) { try { fs.unlinkSync(output); } catch (e) {} });
    try { fs.rmdirSync(directory); } catch (e) {}
  };
  process.once('exit', cleanup);

  var args = ['-v', 'error', '-nostdin', '-i', file];
  indexes.forEach(function(index, i) {
    args.push('-map', '0:' + index, '-f', 'webvtt', outputs[i]);
  });

  execFile('ffmpeg', args, { maxBuffer: 10 * 1024 * 1024 }, function(err) {
    var results;
    if (!err) {
      try {
        results = outputs.map(function(output) { return fs.readFileSync(output, 'utf8'); });
      } catch (e) { err = e; }
    }
    cleanup();
    process.removeListener('exit', cleanup);
    if (!err) return cb(results);
    // One bad track fails the whole run, so retry separately to keep the others.
    debug('single-pass extraction failed: %o', err);
    extractOneByOne(file, indexes, cb);
  });
};

// Make sure no ffmpeg remux keeps running after castnow exits (e.g. `q` mid-switch).
var liveChildren = [];
process.once('exit', function() {
  liveChildren.forEach(function(c) { try { c.kill('SIGKILL'); } catch (e) {} });
});

// Codecs Chromecast can play directly (in MKV and inside MP4) without transcoding.
var NATIVE_AUDIO = { aac: true, ac3: true, eac3: true, mp3: true };
exports.NATIVE_AUDIO = NATIVE_AUDIO;
// Remember the first working transcoder so later switches don't retry broken ones.
var workingEncoder = null;
var encoderSet = null; // null = not queried yet; false = query failed
var encoderWaiters = [];

// Query `ffmpeg -encoders` once so we never launch ffmpeg with an encoder this
// build lacks (e.g. native aac or libx264 missing on minimal ffmpeg builds).
var availableEncoders = function(cb) {
  if (encoderSet !== null) return process.nextTick(function() { cb(encoderSet); });
  encoderWaiters.push(cb);
  if (encoderWaiters.length > 1) return;
  execFile('ffmpeg', ['-hide_banner', '-encoders'], { maxBuffer: 10 * 1024 * 1024 }, function(err, stdout) {
    if (!err && stdout) {
      var set = {};
      String(stdout).split('\n').forEach(function(line) {
        var m = line.match(/^\s*[A-Z.]{6}\s+(\S+)/);
        if (m) set[m[1]] = true;
      });
      encoderSet = set;
    } else {
      encoderSet = false;
    }
    var waiting = encoderWaiters.splice(0);
    waiting.forEach(function(fn) { fn(encoderSet); });
  });
};

var encoderArgs = function(name) {
  if (name === 'aac') return ['-c:a', 'aac', '-b:a', '192k'];
  if (name === 'libmp3lame') return ['-c:a', 'libmp3lame', '-ac', '2', '-b:a', '192k'];
  if (name === 'ac3') return ['-c:a', 'ac3', '-ac', '2', '-b:a', '192k'];
  return ['-c:a', 'mp2', '-ac', '2', '-b:a', '192k'];
};

// Copy the video and one audio track into a seekable MP4. Audio that Chromecast
// plays natively in MP4 (including 5.1 E-AC-3/AC-3) is copied without re-encoding.
// Skips +faststart: serve-mp4 supports byte ranges, so the receiver reads moov at
// the end directly instead of ffmpeg rewriting the whole multi-GB file a second time.
// Returns a cancel() function that kills ffmpeg and suppresses the callback.
exports.remux = function(file, audio, output, cb) {
  var cancelled = false;
  var child = null;
  var finished = false;

  var cleanup = function() {
    try { fs.unlinkSync(output); } catch (e) {}
  };

  var cancel = function() {
    cancelled = true;
    cleanup();
    if (child) {
      try { child.kill('SIGKILL'); } catch (e) {}
    }
  };

  availableEncoders(function(set) {
    if (cancelled) return;
    var has = function(name) { return !set || !!set[name]; };
    var encoders = ['aac', 'libmp3lame', 'ac3', 'mp2'].filter(has);
    if (workingEncoder && encoders.indexOf(workingEncoder) === -1) encoders.unshift(workingEncoder);
    else if (workingEncoder) {
      encoders = [workingEncoder].concat(encoders.filter(function(n) { return n !== workingEncoder; }));
    }
    var audioOptions = [];
    if (NATIVE_AUDIO[audio.codec]) audioOptions.push({ name: 'copy', args: ['-c:a', 'copy'], transcode: false });
    encoders.forEach(function(name) {
      audioOptions.push({ name: name, args: encoderArgs(name), transcode: true });
    });

    var videoOptions = [
      { name: 'copy', args: ['-c:v', 'copy'] },
      { name: 'libx264', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'] },
      { name: 'mpeg4', args: ['-c:v', 'mpeg4', '-q:v', '4', '-pix_fmt', 'yuv420p'] }
    ].filter(function(v) { return v.name === 'copy' || has(v.name); });

    var isRetryable = function(err) {
      if (!err || cancelled || err.killed || err.code === 'ENOENT') return false;
      var msg = String(err.message || err);
      return /Unknown encoder|Encoder .* not found|Error selecting an encoder|not currently supported in container|Could not write header|incorrect codec parameters/i.test(msg);
    };

    var tryAudio = function(vi, ai, lastErr) {
      if (cancelled) return;
      if (vi === videoOptions.length) {
        return done(lastErr || new Error('No usable encoder for remux'));
      }
      if (ai === audioOptions.length) return tryAudio(vi + 1, 0, lastErr);

      var vOpt = videoOptions[vi];
      var aOpt = audioOptions[ai];
      var args = ['-v', 'error', '-nostdin', '-ignore_unknown', '-y', '-i', file,
        '-map', '0:v:0?', '-map', '0:' + audio.index, '-map_chapters', '-1', '-dn', '-sn']
        .concat(vOpt.args, aOpt.args, ['-max_muxing_queue_size', '1024', output]);
      child = execFile('ffmpeg', args, { maxBuffer: 10 * 1024 * 1024, timeout: 15 * 60 * 1000, killSignal: 'SIGKILL' }, function(err) {
        var idx = liveChildren.indexOf(child);
        if (idx !== -1) liveChildren.splice(idx, 1);
        child = null;
        if (cancelled) {
          cleanup();
          return;
        }
        if (!err) {
          if (aOpt.transcode) workingEncoder = aOpt.name;
          return done(null);
        }
        if (isRetryable(err)) {
          debug('remux attempt failed (%s, %s): %s', vOpt.name, aOpt.name, err.message || err);
          cleanup();
          return tryAudio(vi, ai + 1, err);
        }
        debug('remux failed: %s', String(err.message || err).slice(0, 500));
        done(err);
      });
      liveChildren.push(child);
    };

    tryAudio(0, 0);
  });

  var done = function(err) {
    if (cancelled || finished) return;
    finished = true;
    if (err) cleanup();
    cb(err || null);
  };

  return cancel;
};
