// Offers the embedded audio and subtitle tracks of supported local media files.
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var internalIp = require('internal-ip');
var mkv = require('../utils/mkv');
var serveMp4 = require('../utils/serve-mp4');
var trackMatch = require('../utils/track-match');
var debug = require('debug')('castnow:tracks');

var internalIpLib = internalIp.default || internalIp;

var SUPPORTED_CONTAINERS = {
  '.mkv': true,
  '.mk3d': true,
  '.mka': true,
  '.mp4': true,
  '.m4v': true,
  '.mov': true,
  '.webm': true,
  '.ts': true,
  '.m2ts': true,
  '.mts': true,
  '.avi': true
};

var isSupportedContainer = function(file) {
  return !!file && !!SUPPORTED_CONTAINERS[path.extname(file).toLowerCase()];
};

var served = {}; // URL name -> temporary file
var switchers = 0;
var run = Date.now().toString(36); // keeps addresses unique across runs

var server = null;
var serverPort = 0;
var serverQueue = [];
var serverStarting = false;

var removeFile = function(file) {
  try { fs.unlinkSync(file); } catch (e) {}
};

var removeDirectory = function(directory) {
  if (!directory) return;
  try {
    fs.readdirSync(directory).forEach(function(name) { removeFile(path.join(directory, name)); });
    fs.rmdirSync(directory);
  } catch (e) {}
};

// Serve remuxed files. Falls back to a free port if the configured one is busy.
var ensureServer = function(options, cb) {
  if (server && server.listening) return cb(null, server.address().port);
  serverQueue.push({ options: options, cb: cb });
  if (serverStarting) return;
  serverStarting = true;

  var port = Number(options['tracks-port']) || 4105;
  var tryListen = function(targetPort, retried) {
    var s = http.createServer(function(req, res) {
      var key = req.url.split('?')[0].slice(1);
      var target = served[key];
      if (!target) {
        res.statusCode = 404;
        return res.end('page not found');
      }
      serveMp4(req, res, target);
    });
    s.on('error', function(err) {
      debug('tracks server error: %o', err);
      if (!retried) return tryListen(0, true); // port busy: let the OS pick a free one
      var waiting = serverQueue.splice(0);
      serverStarting = false;
      server = null;
      waiting.forEach(function(w) { w.cb(err); });
    });
    s.listen(targetPort, function() {
      server = s;
      serverPort = s.address().port;
      serverStarting = false;
      process.once('exit', function() { try { s.close(); } catch (e) {} });
      debug('tracks server listening on port %s', serverPort);
      var waiting = serverQueue.splice(0);
      waiting.forEach(function(w) { w.cb(null, serverPort); });
    });
  };
  tryListen(port, false);
};

// All temporary MP4s live in one hidden directory per process, on a filesystem
// that has enough free space (never silently filling a nearly-full /tmp).
var tempDir = null;
var tempDirFor = function(file, options) {
  if (tempDir) return tempDir;
  options = options || {};
  var configured = options['temp-dir'];
  if (configured) {
    try { fs.mkdirSync(configured, { recursive: true }); } catch (e) {}
    try {
      tempDir = fs.mkdtempSync(path.join(configured, '.castnow-tracks-' + process.pid + '-'));
      process.once('exit', function() { removeDirectory(tempDir); });
      debug('remux temp directory: %s', tempDir);
      return tempDir;
    } catch (e) {
      debug('could not use configured temp dir %s: %o', configured, e);
    }
  }
  var needed = 0;
  try { needed = fs.statSync(file).size; } catch (e) {}
  // Room for current + prefetched copy plus headroom.
  var minFree = needed * 2 + 2 * 1024 * 1024 * 1024;
  var candidates = [os.tmpdir(), path.dirname(file), os.homedir()];
  var chosen = null;

  candidates.forEach(function(dir) {
    var free = 0;
    try {
      fs.accessSync(dir, fs.W_OK);
      var st = fs.statfsSync(dir);
      free = st.bavail * st.bsize;
    } catch (e) { return; }
    if (!chosen && free >= minFree) chosen = dir;
  });

  // If nothing meets the threshold, use the volume with the most free space.
  if (!chosen) {
    var mostFree = -1;
    candidates.forEach(function(dir) {
      try {
        fs.accessSync(dir, fs.W_OK);
        var st = fs.statfsSync(dir);
        var free = st.bavail * st.bsize;
        if (free > mostFree) { mostFree = free; chosen = dir; }
      } catch (e) {}
    });
  }
  chosen = chosen || os.tmpdir();

  try {
    tempDir = fs.mkdtempSync(path.join(chosen, '.castnow-tracks-' + process.pid + '-'));
  } catch (e) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'castnow-tracks-'));
  }
  process.once('exit', function() { removeDirectory(tempDir); });
  debug('remux temp directory: %s', tempDir);
  return tempDir;
};

// One ffmpeg remux at a time so disk bandwidth isn't split many ways.
// Interactive jobs go first and interrupt background prefetch jobs.
var remuxQueue = [];
var remuxRunning = false;
var currentTask = null;

var pumpRemux = function() {
  if (remuxRunning) return;
  var task = remuxQueue.shift();
  if (!task) return;
  if (task.cancelled) return process.nextTick(pumpRemux);
  remuxRunning = true;
  currentTask = task;
  task.run(function() {
    if (currentTask === task) currentTask = null;
    remuxRunning = false;
    setImmediate(pumpRemux);
  });
};

var scheduleRemux = function(task, opts) {
  opts = opts || {};
  if (opts.priority) remuxQueue.unshift(task); else remuxQueue.push(task);

  // A key-press switch shouldn't wait behind an unrelated background remux.
  if (opts.priority && !opts.background && remuxRunning && currentTask &&
      currentTask.background && currentTask.key !== task.key && currentTask.preempt) {
    debug('preempting background remux for interactive switch');
    currentTask.preempt();
  }
  pumpRemux();
};

var cancelTask = function(task) {
  task.cancelled = true;
  var idx = remuxQueue.indexOf(task);
  if (idx !== -1) remuxQueue.splice(idx, 1);
};

// Wraps a cancellable ffmpeg run into a scheduler job whose callbacks always
// settle exactly once, whether it finishes, fails, gets preempted or cancelled
// before it even starts. Used for both switcher jobs and playlist lookahead.
var createTask = function(spec) {
  var task = {
    key: spec.key || '',
    background: !!spec.background,
    cancelled: false,
    cancelRun: null,
    cancel: null,
    preempt: null,
    run: null,
    complete: null,
    _onDone: spec.onDone
  };

  task.complete = function(err) {
    var fn = task._onDone;
    task._onDone = null;
    if (fn) fn(task.cancelled ? (err || new Error('audio switch cancelled')) : (err || null));
  };

  var abort = function() {
    if (task.cancelled) return;
    cancelTask(task);
    if (task.cancelRun) task.cancelRun(); // kills ffmpeg and frees the serial slot now
    task.complete(new Error('audio switch cancelled'));
  };
  task.cancel = abort;
  task.preempt = abort;

  task.run = function(done) {
    if (task.cancelled) {
      task.complete(new Error('audio switch cancelled'));
      return done();
    }
    var finished = false;
    var stoppedEarly = false;
    var finish = function() {
      if (finished) return;
      finished = true;
      done();
    };
    var cancelRemux = spec.runRemux(function(err) {
      if (!stoppedEarly) task.complete(err);
      finish();
    });
    task.cancelRun = function() {
      if (stoppedEarly) return;
      stoppedEarly = true;
      if (cancelRemux) cancelRemux();
      finish(); // release the remux slot immediately; ffmpeg exits in background
    };
  };
  return task;
};

// Single-slot lookahead cache for the next playlist item's preferred audio.
var lookahead = null;
var lookaheadToken = 0;

var clearLookahead = function() {
  lookaheadToken++; // invalidate any in-flight ffprobe for an older lookahead
  if (!lookahead) return;
  var old = lookahead;
  lookahead = null;
  old.cancelled = true;
  if (old.task) old.task.cancel();
  if (old.ready && old.path) removeFile(old.path);
  delete served[old.urlKey];
};

var audioUrlItem = function(options, port, urlKey) {
  var ip = options.myip || (internalIpLib.internalIpV4Sync && internalIpLib.internalIpV4Sync()) || (internalIpLib.v4 && internalIpLib.v4.sync && internalIpLib.v4.sync());
  return { path: 'http://' + ip + ':' + port + '/' + urlKey, type: 'video/mp4' };
};

// The receiver can't reliably switch audio inside a container, so non-native tracks
// get their own stream-copied/remuxed MP4 served over HTTP.
var audioSwitcher = function(options, file, tracks, originalItem) {
  var files = {};   // track number -> cached MP4 path
  var pending = {}; // track number -> callbacks waiting on an in-progress remux
  var jobs = {};    // track number -> scheduled/running task
  var current = 0;
  for (var i = 0; i < tracks.length; i++) {
    if (tracks[i].isDefault) { current = i; break; }
  }
  // Track that the unmodified MKV plays by default on the receiver.
  var nativeIndex = current;
  var preferredIndex = preferredAudioIndex(tracks, options);
  var desiredIndex = preferredIndex !== -1 ? preferredIndex : nativeIndex;

  var id = run + '-' + (++switchers);
  var disposed = false;
  var prefetchTimers = [];
  var switcher = null;

  var failPendingList = function(callbacks, err) {
    callbacks.forEach(function(cb) { cb(err); });
  };

  var failPending = function(number, err) {
    var callbacks = pending[number] || [];
    delete pending[number];
    failPendingList(callbacks, err);
  };

  // Builds the URL only once the HTTP server is listening on a known port,
  // and always calls callbacks asynchronously.
  var deliver = function(number, callbacks) {
    ensureServer(options, function(err, port) {
      var result = isDirect(number)
        ? { path: originalItem.path, type: originalItem.type }
        : audioUrlItem(options, port, id + '-' + number);
      process.nextTick(function() {
        callbacks.forEach(function(fn) {
          if (disposed) return fn(new Error('audio switch cancelled'));
          fn(err || null, err ? undefined : result);
        });
      });
    });
  };

  var dispose = function() {
    if (disposed) return;
    disposed = true;
    prefetchTimers.forEach(function(t) { clearTimeout(t); });
    prefetchTimers = [];
    Object.keys(jobs).forEach(function(number) { jobs[number].cancel(); });
    Object.keys(files).forEach(function(number) {
      delete served[id + '-' + number];
      removeFile(files[number]);
    });
    Object.keys(pending).forEach(function(number) {
      failPending(number, new Error('audio switch cancelled'));
    });
  };

  var isDirect = function(number) {
    return number === nativeIndex && !!mkv.NATIVE_AUDIO[tracks[number].codec];
  };

  var runRemux = function(number, opts) {
    var urlKey = id + '-' + number;
    var output = path.join(tempDirFor(file, options), id + '-' + number + '.mp4');
    var task = createTask({
      key: urlKey,
      background: !!opts.background,
      onDone: function(err) {
        if (jobs[number] === task) delete jobs[number];
        var callbacks = pending[number] || [];
        delete pending[number];
        if (err || disposed) {
          removeFile(output);
          delete served[urlKey];
          return failPendingList(callbacks, err || new Error('audio switch cancelled'));
        }
        files[number] = output;
        served[urlKey] = output;
        deliver(number, callbacks);
      },
      runRemux: function(cb) {
        return mkv.remux(file, tracks[number], output, function(err) {
          if (task.cancelled || disposed) removeFile(output);
          cb(err);
        });
      }
    });
    jobs[number] = task;
    scheduleRemux(task, opts);
  };

  switcher = {
    tracks: tracks,
    originalPath: originalItem.path,
    defaultIndex: nativeIndex,
    preferredIndex: preferredIndex,
    desiredIndex: desiredIndex,
    isDirect: isDirect,
    current: function() { return current; },
    // Mark a track as playing (called once the receiver confirmed loading it).
    commit: function(number) { current = number; },
    // Adopt a prefetched file that is already on disk.
    adopt: function(number, mp4Path, oldUrlKey) {
      files[number] = mp4Path;
      served[id + '-' + number] = mp4Path;
      if (oldUrlKey && oldUrlKey !== id + '-' + number) delete served[oldUrlKey];
    },
    // Take over a lookahead remux that is still running (or queued) so its
    // progress isn't wasted and its lifecycle belongs to this item.
    adoptInFlight: function(number, output, oldUrlKey, task) {
      if (disposed) { task.cancel(); return false; }
      jobs[number] = task;
      pending[number] = pending[number] || [];
      var myUrlKey = id + '-' + number;
      task._onDone = function(remuxErr) {
        if (jobs[number] === task) delete jobs[number];
        var callbacks = pending[number] || [];
        delete pending[number];
        if (task.cancelled || remuxErr || disposed) {
          removeFile(output);
          delete served[oldUrlKey];
          delete served[myUrlKey];
          return failPendingList(callbacks, remuxErr || new Error('audio switch cancelled'));
        }
        files[number] = output;
        served[myUrlKey] = output;
        if (oldUrlKey && oldUrlKey !== myUrlKey) delete served[oldUrlKey];
        deliver(number, callbacks);
      };
      // Move ahead of other background jobs if still waiting in the queue.
      var qIdx = remuxQueue.indexOf(task);
      if (qIdx > 0) {
        remuxQueue.splice(qIdx, 1);
        remuxQueue.unshift(task);
      }
      return true;
    },
    hasFile: function(number) { return !!files[number]; },
    dispose: dispose,
    // Calls back with what to load: { path, type }. Always asynchronous.
    // Does not change current() until commit() is called.
    select: function(number, a, b) {
      var opts = (a && typeof a === 'object') ? a : {};
      var cb = typeof a === 'function' ? a : b;
      if (!cb) return;
      if (disposed) {
        return process.nextTick(function() { cb(new Error('audio switch cancelled')); });
      }
      if (!tracks[number]) {
        return process.nextTick(function() { cb(new Error('no such audio track')); });
      }
      if (isDirect(number)) return deliver(number, [cb]);
      if (files[number]) return deliver(number, [cb]);

      if (pending[number] || jobs[number]) {
        pending[number] = pending[number] || [];
        pending[number].push(cb);
        // Promote a queued job to the front if the user is explicitly asking for it.
        if (opts.priority && jobs[number]) {
          var qIdx = remuxQueue.indexOf(jobs[number]);
          if (qIdx > 0) {
            remuxQueue.splice(qIdx, 1);
            remuxQueue.unshift(jobs[number]);
          }
          // Upgrade an in-flight background job so a later press doesn't kill it.
          if (!opts.background) jobs[number].background = false;
        }
        return;
      }
      pending[number] = [cb];
      runRemux(number, {
        priority: opts.priority !== undefined ? opts.priority : true,
        background: !!opts.background
      });
    },
    prefetch: function(number) {
      if (disposed || !tracks[number] || isDirect(number) || files[number] || pending[number]) return;
      var noop = function() {};
      pending[number] = [noop];
      runRemux(number, { priority: false, background: true }, noop);
    },
    // Once playback settles, quietly prepare the next track so the next `a` press is instant.
    prefetchNext: function() {
      if (disposed || tracks.length < 2) return;
      var t = setTimeout(function() {
        switcher.prefetch((current + 1) % tracks.length);
      }, 2000);
      if (t.unref) t.unref();
      prefetchTimers.push(t);
    }
  };
  return switcher;
};

var preferredAudioIndex = function(tracks, options) {
  return trackMatch.findPreferredIndex(tracks, {
    language: options['audio-language'],
    track: options['audio-track']
  });
};

// Pre-remux the preferred audio of the next playlist item in the background so
// pressing `n` (or an episode ending) starts on the right language right away.
exports.prefetchItem = function(options, nextItem) {
  if ((!options['audio-language'] && !options['audio-track']) || options.tomp4 || !nextItem) return clearLookahead();
  var file = nextItem.media && nextItem.media.metadata && nextItem.media.metadata.filePath;
  if (!isSupportedContainer(file)) return clearLookahead();
  var key = file + '|l=' + String(options['audio-language'] || '') + '|t=' + String(options['audio-track'] || '');
  if (lookahead && lookahead.key === key) return;
  clearLookahead();
  var token = lookaheadToken;

  mkv.probe(file, function(err, info) {
    if (token !== lookaheadToken || err || !info.audio || info.audio.length < 2) return;
    var prefIndex = preferredAudioIndex(info.audio, options);
    var nativeIndex = 0;
    for (var i = 0; i < info.audio.length; i++) {
      if (info.audio[i].isDefault) { nativeIndex = i; break; }
    }
    var target = prefIndex !== -1 ? prefIndex : nativeIndex;
    if (target === nativeIndex && mkv.NATIVE_AUDIO[info.audio[nativeIndex].codec]) return; // plays natively

    var entry = {
      key: key,
      file: file,
      index: target,
      path: null,
      ready: false,
      urlKey: 'pre-' + (++switchers),
      task: null
    };

    var output = path.join(tempDirFor(file, options), entry.urlKey + '.mp4');
    entry.path = output;

    var task = createTask({
      key: entry.urlKey,
      background: true,
      onDone: function(remuxErr) {
        if (task.cancelled || remuxErr) {
          removeFile(output);
          delete served[entry.urlKey];
          if (lookahead === entry) lookahead = null;
          if (remuxErr && !task.cancelled) debug('lookahead remux failed: %o', remuxErr);
          return;
        }
        entry.ready = true;
        served[entry.urlKey] = output;
      },
      runRemux: function(cb) {
        return mkv.remux(file, info.audio[target], output, function(remuxErr) {
          if (task.cancelled) removeFile(output);
          cb(remuxErr);
        });
      }
    });

    entry.task = task;
    lookahead = entry;
    scheduleRemux(task, { priority: false, background: true });
  });
};

// Claims a finished lookahead file for `file` + audio index so it is used
// directly at position 0 and cleaned up with its switcher.
var takePrefetched = function(file, index) {
  if (!lookahead || !lookahead.ready || lookahead.file !== file || lookahead.index !== index) return null;
  var entry = lookahead;
  lookahead = null; // ownership moves to the switcher (do not delete file here)
  return { path: entry.path, urlKey: entry.urlKey };
};

// Calls back with (subtitles, audioSwitcher, readyPreferred).
// Playback never blocks waiting for a remux: if the preferred audio isn't ready
// yet, it is remuxed in the background and switched in once available.
exports.prepare = function(options, item, cb) {
  var file = item.media && item.media.metadata && item.media.metadata.filePath;
  if (!file || options.tomp4 || !isSupportedContainer(file)) return cb([], null, null);
  var originalItem = { path: item.path, type: item.type };

  mkv.probe(file, function(err, info) {
    if (err) {
      console.log('Could not read media tracks (are ffmpeg and ffprobe installed?)');
      debug('probe failed: %o', err);
      return cb([], null, null);
    }
    var switcher = info.audio.length > 1 ? audioSwitcher(options, file, info.audio, originalItem) : null;
    var readyPreferred = null;

    if (switcher) {
      var target = switcher.desiredIndex;
      var pre = takePrefetched(file, target);
      if (pre) {
        switcher.adopt(target, pre.path, pre.urlKey);
        readyPreferred = { index: target, fromCache: true };
      } else if (lookahead && lookahead.file === file && lookahead.index === target && lookahead.task && !lookahead.task.cancelled) {
        // Lookahead is already mid-remux for this item: adopt the running job.
        var entry = lookahead;
        lookahead = null;
        if (switcher.adoptInFlight(target, entry.path, entry.urlKey, entry.task)) {
          switcher.select(target, { priority: true, background: true }, function(remuxErr) {
            if (remuxErr) debug('adopted preferred audio remux: %o', remuxErr);
          });
        }
      } else if (!switcher.isDirect(target)) {
        clearLookahead(); // stale lookahead for something else
        // Start remuxing preferred audio right away, overlapping device scan/connect.
        switcher.select(target, { priority: true, background: true }, function(remuxErr) {
          if (remuxErr) debug('background preferred audio remux: %o', remuxErr);
        });
      }
    }

    if (!info.subtitles.length) return cb([], switcher, readyPreferred);
    console.log('Extracting subtitle tracks...');
    var indexes = info.subtitles.map(function(track) { return track.index; });
    mkv.extractSubtitles(file, indexes, function(results) {
      var found = [];
      info.subtitles.forEach(function(track, i) {
        if (results[i] === null) return;
        found.push({
          name: track.name,
          title: track.title || '',
          language: track.language,
          data: results[i],
          isDefault: !!track.isDefault,
          isForced: !!track.isForced,
          isHearingImpaired: !!track.isHearingImpaired
        });
      });
      cb(found, switcher, readyPreferred);
    });
  });
};
