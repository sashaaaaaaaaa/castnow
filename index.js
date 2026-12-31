#!/usr/bin/env node

var fs = require('fs');
var path = require('path');
var player = require('chromecast-player')();
var chalk = require('chalk');
var keypress = require('keypress');
var ui = require('playerui')();

// playerui doesn't report its height, so keep track of which labels it draws.
var setLabels = {};
var shownLabels = [];
['setLabel', 'showLabels'].forEach(function(method) {
  var original = ui[method];
  ui[method] = function(name) {
    if (method === 'setLabel') setLabels[name] = true;
    else shownLabels = Array.prototype.slice.call(arguments);
    return original.apply(ui, arguments);
  };
});
// playerui redraws over its previous frame, so anything else printed while it is
// showing would leave a frozen copy behind. Remove the frame, print, redraw.
var uiDrawn = false;
var uiBusy = false;
var uiHidden = false;
var uiShow = ui.show;
var uiRender = ui.render;
var uiHide = ui.hide;
ui.render = function() {
  uiBusy = true;
  var result = uiRender.apply(ui, arguments);
  uiBusy = false;
  if (!uiHidden && shownLabels.length) uiDrawn = true;
  return result;
};
ui.hide = function() {
  uiBusy = true;
  uiHide.apply(ui, arguments);
  uiBusy = false;
  uiHidden = true;
  uiDrawn = false;
};
ui.show = function() {
  uiHidden = false;
  return uiShow.apply(ui, arguments);
};
[process.stdout, process.stderr].forEach(function(stream) {
  if (!stream.isTTY) return;
  var write = stream.write;
  stream.write = function(data) {
    // Escape sequences such as mouse setup don't move the cursor.
    var chunk = Buffer.isBuffer(data) ? data.toString('utf8') : data;
    if (uiBusy || !uiDrawn || typeof chunk !== 'string' || /^\x1b\[(\?|6n)/.test(chunk)) {
      return write.apply(stream, arguments);
    }
    ui.hide();
    uiBusy = true;
    var result = write.apply(stream, arguments);
    uiBusy = false;
    ui.show();
    return result;
  };
});
var uiHeight = function() {
  // Shown labels, plus one row of padding above and below.
  return shownLabels.filter(function(name) { return setLabels[name]; }).length + 2;
};
var circulate = require('array-loop');
var xtend = require('xtend');
var shuffle = require('array-shuffle');
var unformatTime = require('./utils/unformat-time');
var playbackHistory = require('./utils/playback-history');
var mouseSeek = require('./utils/mouse-seek');
var debug = require('debug')('castnow');
var debouncedSeeker = require('debounced-seeker');
var mime = require('mime');
var mimeLib = mime.default || mime;
var noop = function() {};

// plugins
var directories = require('./plugins/directories');
var xspf = require('./plugins/xspf');
var localfile = require('./plugins/localfile');
var torrent = require('./plugins/torrent');
var transcode = require('./plugins/transcode');
var resume = require('./plugins/resume');
var queue = require('./plugins/queue');
var stdin = require('./plugins/stdin');

var home = process.env[(process.platform == 'win32') ? 'USERPROFILE' : 'HOME'];
var rcOpts = [];
try {
  rcOpts = fs.readFileSync(path.join(home, '.castnowrc')).toString().trim().split(/\s+/);
} catch(err) {}

var optConfig = {
  boolean: "tomp4 quiet bypass-srt-encoding loop shuffle recursive exit help".split(/\s+/),
  string: "device address subtitles subtitle-language subtitle-track audio-language audio-track subtitle-scale subtitle-color subtitle-offset subtitle-port myip type seek volume-step localfile-port transcode-port torrent-port stdin-port tracks-port temp-dir command".split(/\s+/)
}
var args = rcOpts.concat(process.argv.slice(2));
// minimist reads a negative value as a separate flag, so join it to its option.
for (var i = 0; i < args.length - 1; i++) {
  if (args[i] === '--subtitle-offset' && /^-\.?\d/.test(args[i + 1])) {
    args.splice(i, 2, args[i] + '=' + args[i + 1]);
  }
}
var opts = require('minimist')(args, optConfig);

// Eliminate duplicate option values, prefering the final option value.
for (var opt in opts) {
  if (opts.hasOwnProperty(opt) && opt[0].toLowerCase() != opt[0].toUpperCase() && Array.isArray(opts[opt]))
    opts[opt] = opts[opt].pop()
}

if (opts.help) {
  return console.log([
    '',
    'Usage: castnow [<media>, <media>, ...] [OPTIONS]',
    '',
    'Option                   Meaning',
    '--tomp4                  Convert file to mp4 during playback',
    '--device <name>          The name of the Chromecast device that should be used',
    '--address <ip>           The IP address or hostname of your Chromecast device',
    '--subtitles <path/url>   Path or URL to an SRT or VTT file (first file of a playlist)',
    '--subtitle-language <l>  Preferred subtitle language(s): tags/aliases (en,eng,jpn), title words, /regex/, or 1-based index (e.g. en,2,/director/)',
    '--subtitle-track <n>     Preferred subtitle track by 1-based index (alias for numeric --subtitle-language value)',
    '--audio-language <l>     Preferred audio language(s): tags/aliases (en,eng,jpn), title words, /regex/, or 1-based index (e.g. jpn,en,/commentary/)',
    '--audio-track <n>        Preferred audio track by 1-based index (alias for numeric --audio-language value)',
    '--subtitle-scale <scale> Subtitle font scale',
    '--subtitle-color <color> Subtitle font RGBA color',
    '--subtitle-offset <seconds> Shift subtitle timing (positive = later, negative = earlier)',
    '--subtitle-port <port>   Specify the port to be used for serving subtitles',
    '--myip <ip>              Your local IP address',
    '--quiet                  No output',
    '--peerflix-* <value>     Pass options to peerflix',
    '--ffmpeg-* <value>       Pass options to ffmpeg',
    '--type <type>            Explicitly set the mime-type (e.g. "video/mp4")',
    '--bypass-srt-encoding    Disable automatic UTF-8 encoding of SRT subtitles',
    '--seek <hh:mm:ss>        Seek to the specified time on start using the format hh:mm:ss or mm:ss',
    '--loop                   Loop over playlist, or file, forever',
    '--shuffle                Play in random order',
    '--recursive              List all files in directories recursively',
    '--volume-step <step>     Step at which the volume changes. Helpful for speakers that are softer or louder than normal. Value ranges from 0 to 1 (e.g. ".05")',
    '--localfile-port <port>  Specify the port to be used for serving a local file',
    '--transcode-port <port>  Specify the port to be used for serving a transcoded file',
    '--torrent-port <port>    Specify the port to be used for serving a torrented file',
    '--tracks-port <port>     Specify the port to be used for serving switched audio tracks',
    '--temp-dir <path>        Directory for temporary remuxed/transcoded track files',
    '--stdin-port <port>      Specify the port to be used for serving a file read from stdin',
    '--command <key1>,<key2>  Execute key command(s) (where each <key> is one of the keys listed below)',
    '--exit                   Exit when playback begins or --command completes',

    '--help                   This help screen',
    '',
    'Player controls',
    '',
    'Key                      Action',
    'space                    Toggle between play and pause',
    'm                        Toggle mute',
    't                        Toggle subtitles',
    'up                       Volume Up',
    'down                     Volume Down',
    'left                     Seek backward',
    'right                    Seek forward',
    'd                        Toggle remaining/total time display',
    'c                        Next subtitle track (embedded text subs)',
    'a                        Next audio track (local media file)',
    'shift+c                  Previous subtitle track (embedded text subs)',
    'shift+a                  Previous audio track (local media file)',
    'g                        Subtitles 0.5 seconds earlier',
    'h                        Subtitles 0.5 seconds later',
    'r                        Reset subtitle timing',
    'mouse click/drag         Click or drag on the progress bar to seek',
    'mouse wheel              Seek 10 seconds',
    'n / >                    Next in playlist',
    'p / <                    Previous in playlist',
    's                        Stop playback',
    'q                        Quit playlist and close the receiver app',
    ''
  ].join('\n'));
}

if (opts._.length) {
  opts.playlist = opts._.map(function(item) {
    return {
      path: item
    };
  });
}

delete opts._;

if (opts.quiet || opts.exit || process.env.DEBUG) {
  ui.hide();
}

var volumeStep = 0.05;
var stepOption = opts['volume-step'];

if (stepOption) {
  var parsed = parseFloat(stepOption);

  if (isNaN(parsed)) {
    fatalError('invalid --volume-step');
  }

  if (parsed < 0 || parsed > 1) {
    fatalError('--volume-step must be between 0 and 1');
  }

  volumeStep = parsed;
}

debug('volume step: %s', volumeStep);

ui.showLabels('state');

function fatalError(err) {
  ui.hide(err);
  debug(err);
  console.log(chalk.red(err));
  process.exit();
}

var last = function(fn, l) {
  return function() {
    var args = Array.prototype.slice.call(arguments);
    args.push(l);
    l = fn.apply(null, args);
    return l;
  };
};

var ctrl = function(err, p, ctx) {
  if (err) {
    ui.hide();
    debug('player error: %o', err);
    console.log(chalk.red(err));
    process.exit();
  }

  var playlist = ctx.options.playlist;
  var playlist_history = ctx.options.playlist_history;
  var volume;
  var is_keyboard_interactive = process.stdin.isTTY || false;

  if (is_keyboard_interactive) {
    keypress(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
  }

  var quitting = false;

  // Leave the whole queue: drop remaining items, close the receiver app, then exit.
  var quit = function() {
    if (quitting) return;
    // Abandon anything still queued so a late FINISHED event cannot advance.
    playlist.length = 0;
    if (playlist_history) playlist_history.length = 0;
    var receiver = p.platform && p.platform.receiver;
    if (!receiver || !p.session) return process.exit();
    // Save first, as the position is lost once the app has closed.
    saveProgress();
    finished = true;
    quitting = true;
    // Don't hang if the device never answers.
    setTimeout(function() { process.exit(); }, 3000);
    // platform.stop() isn't used: it closes our connection before sending.
    receiver.stop(p.session.sessionId, function(err) {
      if (err) debug('could not stop the receiver app: %o', err);
      process.exit();
    });
  };

  ctx.once('closed', function() {
    if (quitting) return process.exit();
    ui.hide();
    console.log(chalk.red('lost connection'));
    process.exit();
  });

  // get initial volume
  p.getVolume(function(err, status) {
    volume = status;
  });

  // Status updates often omit `media`, so remember it for the current session.
  var mediaInfo = {};
  var rememberMedia = function(status) {
    if (!status) return;
    if (status.mediaSessionId !== mediaInfo.sessionId) {
      mediaInfo = { sessionId: status.mediaSessionId };
    }
    if (!status.media) return;
    if (status.media.duration) mediaInfo.duration = Number(status.media.duration);
    if (status.media.tracks) mediaInfo.tracks = status.media.tracks;
  };
  var currentMedia = function() {
    rememberMedia(p.currentSession);
    return mediaInfo;
  };
  p.on('status', rememberMedia);
  rememberMedia(p.currentSession);

  // Display elapsed and remaining playback time in the terminal UI.
  // chromecast-player exposes the current position in milliseconds and the
  // media duration in seconds.
  var formatClock = function(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '--:--';
    seconds = Math.floor(seconds);
    var hours = Math.floor(seconds / 3600);
    var minutes = Math.floor((seconds % 3600) / 60);
    var secs = seconds % 60;
    var mm = (minutes < 10 ? '0' : '') + minutes;
    var ss = (secs < 10 ? '0' : '') + secs;
    return hours ? hours + ':' + mm + ':' + ss : mm + ':' + ss;
  };

  var mouse = null;
  var showTotalTime = false;

  var updatePlaybackTime = function() {
    if (!p.getPosition) return;
    var duration = currentMedia().duration;
    var position = Number(p.getPosition()) / 1000;
    var target = mouse ? mouse.getTarget() : null;
    if (target !== null) {
      position = target;
    }
    if (!isFinite(position) || position < 0) return;

    // The bar follows the same position as the clock.
    if (duration > 0 && !ctx.options.disableTimeline) {
      ui.setProgress(Math.min(100, position / duration * 100));
    }

    var timeLabel;
    if (showTotalTime) {
      timeLabel = formatClock(position) + ' elapsed  /  ' + formatClock(duration) + ' total';
    } else {
      var remaining = duration > 0 ? Math.max(0, duration - position) : NaN;
      timeLabel = formatClock(position) + ' elapsed  /  -' + formatClock(remaining) + ' remaining';
    }
    ui.setLabel('time', 'Time', timeLabel);
    showPlaybackLabels();
    ui.render();
  };

  if (!ctx.options.disableTimeline) {
    p.on('position', updatePlaybackTime);
  }

  // Some receivers emit position updates infrequently; refresh the clock
  // independently so the terminal display remains current while playing.
  var playbackTimeTimer = setInterval(updatePlaybackTime, 1000);
  if (playbackTimeTimer.unref) playbackTimeTimer.unref();

  var resumeKey = ctx.options.resumeKey;
  // Don't save before the initial seek is done, or after playback has finished.
  var awaitingSeek = !!ctx.options.seek;
  var finished = false;
  var saveProgress = function() {
    if (!resumeKey || ctx.mode !== 'launch') return;
    if (ctx.options.disableSeek || awaitingSeek || finished) return;
    var position = p.getPosition ? p.getPosition() / 1000 : 0;
    var duration = currentMedia().duration;
    if (position > 0) playbackHistory.save(resumeKey, position, duration);
  };
  var progressTimer = setInterval(saveProgress, 10000);
  if (progressTimer.unref) progressTimer.unref();
  process.once('exit', saveProgress);

  var seekImmediate = function(offset) {
    if (ctx.options.disableSeek || offset === 0) return;
    var seconds = Math.max(0, (p.getPosition() / 1000) + offset);
    debug('seeking to %s', seconds);
    p.seek(seconds);
  };

  if (opts.exit) {
    // cannot debounce or seek never executes before we exit
    var seek = seekImmediate;
  } else {
    var seek = debouncedSeeker(function(offset) {
      // handles seeking offset = seconds
      seekImmediate(offset);
    }, 500);
  }

  var updateTitle = function() {
    p.getStatus(function(err, status) {
      rememberMedia(status);
      if (!status || !status.media ||
          !status.media.metadata ||
          !status.media.metadata.title) return;

      var metadata = status.media.metadata;
      var title;
      if (metadata.artist) {
        title = metadata.artist + ' - ' + metadata.title;
      } else {
        title = metadata.title;
      }
      ui.setLabel('source', 'Source', title);
      ui.showLabels('state', 'source');
      ui.render();
    });
  };

  var initialSeek = function() {
    var seconds = ctx.options.resumePosition || unformatTime(ctx.options.seek);
    debug('seeking to %s', seconds);
    p.seek(seconds, function(err) {
      if (!err) awaitingSeek = false;
    });
  };

  p.on('playing', function() { updateTitle(); updatePlaybackTime(); });

  if (!ctx.options.disableSeek && ctx.options.seek) {
    p.once('playing', initialSeek);
  }

  updateTitle();

  var loading = false; // an item is being prepared or loaded
  var generation = 0;  // counts items, so late audio switches are dropped
  // Extra next/prev presses while a load is in flight are queued so keys feel responsive.
  var pendingDelta = 0;
  // Set while the user is skipping so a stop-triggered IDLE is not treated as natural end.
  var userSkipping = false;

  var nextInPlaylist = function() {
    if (ctx.mode !== 'launch' || quitting) return;
    if (loading) {
      pendingDelta++;
      return;
    }
    if (!playlist.length) return quit();
    loading = true;
    userSkipping = true;
    switching = false;
    pendingAudioSteps = 0;
    manualAudio = false;
    var file = playlist.shift();
    if (ctx.options.loop)
      playlist.push(file);
    else
      playlist_history.push(file);

    saveProgress();
    awaitingSeek = true;
    p.removeListener('playing', initialSeek);
    debug('loading next in playlist: %o', file);

    var doneLoading = function() {
      loading = false;
      userSkipping = false;
      if (quitting) return;
      if (pendingDelta > 0) {
        pendingDelta--;
        nextInPlaylist();
      } else if (pendingDelta < 0) {
        pendingDelta++;
        previousInPlaylist();
      }
    };

    ctx.options.prepareItem(file, function(session) {
      if (quitting) {
        loading = false;
        userSkipping = false;
        pendingDelta = 0;
        return;
      }
      p.stop(function() {
        if (quitting) {
          loading = false;
          userSkipping = false;
          pendingDelta = 0;
          return;
        }
        ui.showLabels('state');
        generation++;
        switching = false;
        pendingAudioSteps = 0;
        if (ctx.options.audioSwitcher) ctx.options.audioSwitcher.dispose();
        var item = session.load;
        ctx.options.path = item.path;
        ctx.options.type = item.type;
        ctx.options.media = item.media;
        ctx.options.audioSwitcher = session.audioSwitcher;
        ctx.options.seek = undefined;
        resumeKey = session.resumeKey;
        subtitleId = item.activeTrackIds[0] || 0;
        lastSubtitleId = subtitleId || 1;
        mediaInfo = {};
        audioNote = null;
        updateTrackLine();
        p.load(xtend(item, { autoplay: true, startTime: session.resumeAt }), function(err) {
          if (quitting) {
            loading = false;
            userSkipping = false;
            pendingDelta = 0;
            return;
          }
          if (err) {
            debug('could not load %s: %o', item.path, err);
            awaitingSeek = false;
          } else {
            finished = false;
            awaitingSeek = false;
            lastLoaded = { path: item.path, type: item.type };
          }
          doneLoading();
          if (!err) schedulePreferredAudio();
        });
      });
    });
  };

  var previousInPlaylist = function() {
    if (ctx.mode !== 'launch' || quitting) return;
    if (loading) {
      pendingDelta--;
      return;
    }
    if (ctx.options.loop) {
      playlist.unshift(playlist.pop());
      playlist.unshift(playlist.pop());
      nextInPlaylist();
    }
    else if (0 < playlist_history.length) {
      playlist.unshift(playlist_history.pop());
      if (0 < playlist_history.length) playlist.unshift(playlist_history.pop());
      nextInPlaylist();
    }
  };

  p.on('status', last(function(status, memo) {
    if (opts.exit && status.playerState == 'PLAYING') process.exit();
    if (status.playerState === 'PLAYING') finished = false;
    if (status.playerState !== 'IDLE') return;
    if (status.idleReason !== 'FINISHED') return;
    if (memo && memo.playerState === 'IDLE') return;
    // Manual n/p stop the current item; ignore that IDLE so we don't double-advance.
    if (userSkipping || loading) return status;
    finished = true;
    awaitingSeek = false;
    if (resumeKey) playbackHistory.remove(resumeKey);
    nextInPlaylist();
    return status;
  }));

  var subtitleId = (ctx.options.activeTrackIds || [])[0] || 0; // 0 is off
  var lastSubtitleId = subtitleId || 1;

  // The "Tracks" line always says what is active. `audioNote` replaces the
  // audio part while a switch is being prepared or after it has failed.
  var hasTrackLine = false;
  var audioNote = null;

  var showPlaybackLabels = function() {
    var names = ['state', 'source', 'time'];
    if (hasTrackLine) names.push('track');
    ui.showLabels.apply(ui, names);
  };

  var trackName = function(number, list) {
    return (number + 1) + '/' + list.length + ' ' + list[number].name;
  };

  var updateTrackLine = function() {
    var parts = [];
    var media = ctx.options.media;
    var subtitles = (media && media.tracks) || currentMedia().tracks;
    if (subtitles && subtitles.length) {
      var subLabel = 'Subtitles ' + (subtitles[subtitleId - 1] ? trackName(subtitleId - 1, subtitles) : 'off');
      var subOffset = ctx.options.getSubtitleOffset ? ctx.options.getSubtitleOffset() : 0;
      if (subOffset) subLabel += ' (' + (subOffset > 0 ? '+' : '') + subOffset.toFixed(1) + 's)';
      parts.push(subLabel);
    }
    var audio = ctx.options.audioSwitcher;
    if (audio) parts.push('Audio ' + (audioNote || trackName(audio.current(), audio.tracks)));
    hasTrackLine = parts.length > 0;
    debug('tracks: %s', parts.join(' | '));
    if (hasTrackLine) ui.setLabel('track', 'Tracks', parts.join('  |  '));
    showPlaybackLabels();
    ui.render();
  };

  var showSubtitle = function(id, cb) {
    subtitleId = id;
    if (id) lastSubtitleId = id;
    p.sessionRequest({ type: 'EDIT_TRACKS_INFO', activeTrackIds: id ? [id] : [] }, cb);
    updateTrackLine();
  };

  var cycleSubtitles = function(step) {
    var available = currentMedia().tracks;
    if (!available) return;
    var count = available.length + 1; // one extra for "off"
    showSubtitle((subtitleId + step + count) % count);
  };

  var switching = false;
  var pendingAudioSteps = 0;
  var manualAudio = false; // user chose audio manually for this item
  var lastLoaded = { path: ctx.options.path, type: ctx.options.type };

  // Fresh position from the receiver, with a safe fallback when timeline info is missing.
  var currentPosition = function(cb) {
    var fallback = function() {
      var pos = p.getPosition && p.getPosition();
      cb(typeof pos === 'number' && isFinite(pos) && pos > 0 ? pos / 1000 : 0);
    };
    if (!p.getStatus) return fallback();
    p.getStatus(function(err, status) {
      if (!err && status && typeof status.currentTime === 'number' && isFinite(status.currentTime)) {
        return cb(status.currentTime);
      }
      fallback();
    });
  };

  var switchAudioTo = function(number, isAuto) {
    var audio = ctx.options.audioSwitcher;
    if (!audio || quitting) return;
    switching = true;
    var label = trackName(number, audio.tracks);
    var previousNumber = audio.current();
    audioNote = 'preparing ' + label + '...';
    updateTrackLine();

    var started = generation;
    audio.select(number, { priority: true, background: !!isAuto }, function(err, item) {
      if (started !== generation || loading || quitting) return;
      // User took over manually while we were preparing an automatic switch.
      if (isAuto && manualAudio) {
        switching = false;
        audioNote = null;
        updateTrackLine();
        if (pendingAudioSteps) {
          var steps = pendingAudioSteps;
          pendingAudioSteps = 0;
          cycleAudio(steps);
        }
        return;
      }
      if (err) {
        switching = false;
        var queued = pendingAudioSteps;
        pendingAudioSteps = 0;
        debug('could not switch audio: %o', err);
        // On an automatic preferred-audio switch, quietly keep the audio already playing.
        audioNote = isAuto ? null : 'could not switch to ' + label;
        updateTrackLine();
        if (queued) cycleAudio(queued);
        return;
      }

      var wasPlaying = !p.currentSession || p.currentSession.playerState !== 'PAUSED';
      currentPosition(function(position) {
        if (started !== generation || loading || quitting) return;
        if (isAuto && manualAudio) {
          switching = false;
          audioNote = null;
          updateTrackLine();
          if (pendingAudioSteps) {
            var steps = pendingAudioSteps;
            pendingAudioSteps = 0;
            cycleAudio(steps);
          }
          return;
        }
        var media = xtend(ctx.options.media);
        delete media.duration;
        delete media.contentId;
        delete media.contentType;
        awaitingSeek = true; // don't save the position while reloading
        var loadOpts = {
          path: item.path,
          type: item.type,
          media: media,
          streamType: ctx.options.streamType || 'BUFFERED',
          autoplay: wasPlaying,
          startTime: position,
          activeTrackIds: subtitleId ? [subtitleId] : []
        };
        var tryLoad = function(retried) {
          p.load(loadOpts, function(loadErr) {
            if (started !== generation || loading || quitting) return;
            if (loadErr && !retried) {
              debug('audio load failed, retrying once: %o', loadErr);
              return tryLoad(true);
            }
            if (loadErr) {
              // A failed LOAD can stop the session on the TV; restore what was playing.
              pendingAudioSteps = 0;
              debug('could not load switched audio, restoring previous stream: %o', loadErr);
              var restoreOpts = xtend(loadOpts, {
                path: lastLoaded.path,
                type: lastLoaded.type
              });
              return p.load(restoreOpts, function(restoreErr) {
                if (started !== generation || loading || quitting) return;
                switching = false;
                awaitingSeek = false;
                if (!restoreErr) audio.commit(previousNumber);
                audioNote = isAuto ? null : 'could not switch to ' + label;
                updateTrackLine();
              });
            }
            switching = false;
            awaitingSeek = false;
            audio.commit(number);
            lastLoaded = { path: item.path, type: item.type };
            audioNote = null;
            updateTrackLine();
            audio.prefetchNext();
            if (pendingAudioSteps) {
              var steps = pendingAudioSteps;
              pendingAudioSteps = 0;
              cycleAudio(steps);
            }
          });
        };
        tryLoad(false);
      });
    });
  };

  var cycleAudio = function(step) {
    var audio = ctx.options.audioSwitcher;
    if (!audio || quitting) return;
    manualAudio = true; // don't let automatic preferred-audio override the user's choice
    if (switching || loading) {
      // Queue extra presses instead of dropping them; applied once loading finishes.
      pendingAudioSteps += step;
      return;
    }
    pendingAudioSteps = 0;
    var count = audio.tracks.length;
    var number = (((audio.current() + step) % count) + count) % count;
    switchAudioTo(number, false);
  };

  // True when the receiver is already playing the audio we want.
  var onDesiredAudio = function(audio) {
    var target = audio.desiredIndex;
    if (target === undefined || audio.current() !== target) return false;
    // A default track with a codec the receiver can't decode in the container (Vorbis/DTS)
    // only has sound once its remuxed MP4 is loaded.
    return audio.isDirect(target) || lastLoaded.path !== audio.originalPath;
  };

  // Switch to --audio-language once playback is underway. Never blocks playback.
  var schedulePreferredAudio = function() {
    var audio = ctx.options.audioSwitcher;
    if (!audio || quitting) return;
    audio.prefetchNext();
    if (onDesiredAudio(audio) || manualAudio) return;
    var target = audio.desiredIndex;
    var started = generation;
    var attempts = 0;
    var tryStart = function() {
      if (started !== generation || quitting || loading || manualAudio) return;
      if (ctx.options.audioSwitcher !== audio || onDesiredAudio(audio)) return;
      // Wait for initial seek / playback session to settle before reloading.
      if ((awaitingSeek || !p.currentSession) && attempts < 5) {
        attempts++;
        var again = setTimeout(tryStart, 2000);
        if (again.unref) again.unref();
        return;
      }
      switchAudioTo(target, true);
    };
    var timer = setTimeout(tryStart, 800);
    if (timer.unref) timer.unref();
  };

  var adjustSubtitles = function(delta) {
    if (!ctx.options.adjustSubtitleOffset) return;
    var offset = ctx.options.adjustSubtitleOffset(delta);
    if (Object.is(offset, -0)) offset = 0;
    updateTrackLine();
    // Chromecast does not expose a dedicated in-place track URL update. Toggling
    // the text track forces the receiver to request the updated, no-cache VTT.
    if (!currentMedia().tracks) return;
    if (!subtitleId) return;
    var id = subtitleId;
    p.sessionRequest({ type: 'EDIT_TRACKS_INFO', activeTrackIds: [] }, function(err) {
      if (err) return debug('could not refresh subtitle track: %o', err);
      setTimeout(function() {
        // Unless the user has picked another track meanwhile.
        if (subtitleId === id) showSubtitle(id);
      }, 150);
    });
    debug('subtitle offset: %s seconds', offset);
  };

  var keyMappings = {

    // toggle between play / pause
    space: function() {
      if (p.currentSession.playerState === 'PLAYING') {
        p.pause();
      } else if (p.currentSession.playerState === 'PAUSED') {
        p.play();
      }
    },

    // toggle between mute / unmute
    m: function() {
      if(!volume) {
        return;
      } else if (volume.muted) {
        p.unmute(function(err, status) {
          if (err) return;
          volume = status;
        });
      } else {
        p.mute(function(err, status) {
          if (err) return;
          volume = status;
        });
      }
    },

    t: function() {
      if (!currentMedia().tracks) return;
      showSubtitle(subtitleId ? 0 : lastSubtitleId);
    },

    // next subtitle / audio track
    c: function() { cycleSubtitles(1); },
    a: function() { cycleAudio(1); },
    // previous subtitle / audio track (shift)
    C: function() { cycleSubtitles(-1); },
    A: function() { cycleAudio(-1); },

    // volume up
    up: function() {
      if (!volume || volume.level >= 1) {
        return;
      }

      var newVolume = Math.min(volume.level + volumeStep, 1);

      p.setVolume(newVolume, function(err, status) {
        if (err) {
          return;
        }

        debug("volume up: %s", status.level);

        volume = status;
      });
    },

    // volume down
    down: function() {
      if (!volume || volume.level <= 0) {
        return;
      }

      var newVolume = Math.max(volume.level - volumeStep, 0);

      p.setVolume(newVolume, function(err, status) {
        if (err) {
          return;
        }

        debug("volume down: %s", status.level);

        volume = status;
      });
    },

    // next / previous item in playlist
    n: function() {
      nextInPlaylist();
    },
    '>': function() {
      nextInPlaylist();
    },
    p: function() {
      previousInPlaylist();
    },
    '<': function() {
      previousInPlaylist();
    },

    // Subtitle timing: positive offset delays subtitles, negative advances them.
    g: function() { adjustSubtitles(-0.5); },
    h: function() { adjustSubtitles(0.5); },
    r: function() {
      if (!ctx.options.adjustSubtitleOffset) return;
      adjustSubtitles(-(ctx.options.getSubtitleOffset ? ctx.options.getSubtitleOffset() : 0));
    },

    // toggle elapsed/remaining vs elapsed/total time display
    d: function() {
      showTotalTime = !showTotalTime;
      updatePlaybackTime();
    },

    // stop playback
    s: function() {
      p.stop();
    },

    // quit the whole queue and close the receiver app
    q: quit,

    // Rewind, one "seekCount" per press
    left: function() {
      seek(-30);
    },

    // Forward, one "seekCount" per press
    right: function() {
      seek(30);
    }
  };

  if (is_keyboard_interactive && process.stdout.isTTY && !ctx.options.disableSeek &&
      !ctx.options.disableTimeline && !opts.quiet && !opts.exit && !process.env.DEBUG) {
    mouse = mouseSeek({
      getDuration: function() { return currentMedia().duration; },
      getPosition: function() { return p.getPosition() / 1000; },
      getColumns: function() { return process.stdout.columns; },
      getHeight: uiHeight,
      write: function(data) { process.stdout.write(data); },
      seek: function(seconds, done) {
        debug('seeking to %s', seconds);
        p.seek(seconds, done);
      },
      preview: function(seconds) {
        var duration = currentMedia().duration;
        var shown = seconds === null ? p.getPosition() / 1000 : seconds;
        ui.setProgress(shown / duration * 100);
        updatePlaybackTime();
      }
    });
    process.stdout.write(mouseSeek.ENABLE);
    process.stdin.on('data', mouse.input);
    // Give the terminal its mouse back however we exit.
    process.once('exit', function() { process.stdout.write(mouseSeek.DISABLE); });
    process.once('SIGTERM', function() { process.exit(); });
    process.once('SIGHUP', function() { process.exit(); });
  }

  if (is_keyboard_interactive) {
    process.stdin.on('keypress', function(ch, key) {
      // keypress provides no `key` for punctuation, only the character.
      var name = (key && key.name) || ch;
      if (key && key.shift && !key.ctrl && (name === 'c' || name === 'a')) name = name.toUpperCase();
      if (name && keyMappings.hasOwnProperty(name)) {
        debug('key pressed: %s', name);
        keyMappings[name]();
      }
      if (key && key.ctrl && key.name == 'c') {
        process.exit();
      }
    });
  }

  if (ctx.mode === 'launch') {
    updateTrackLine();
    lastLoaded = { path: ctx.options.path, type: ctx.options.type };
    schedulePreferredAudio();
  }

  if (opts.command) {
    var commands = opts.command.split(",");
    commands.forEach(function(command) {
      if (!keyMappings[command]) {
        fatalError('invalid --command: ' + command);
      }
    });

    var index = 0;
    function run_commands() {
      if (index < commands.length) {
        var command = commands[index++];
        keyMappings[command]();
        p.getStatus(run_commands);
      } else {
        if (opts.exit) {
          process.exit();
        }
      }
    }

    p.getStatus(run_commands);
  }
};

var capitalize = function(str) {
  return str.substr(0, 1).toUpperCase() + str.substr(1);
};

var logState = (function() {
  var inter;
  var dots = circulate(['.', '..', '...', '....']);
  return function(status) {
    if (inter) clearInterval(inter);
    debug('player status: %s', status);
    inter = setInterval(function() {
      ui.setLabel('state', 'State', capitalize(status) + dots());
      ui.render();
    }, 300);
  };
})();

player.use(function(ctx, next) {
  ctx.on('status', logState);
  next();
});

player.use(stdin);
player.use(directories);
player.use(resume);
player.use(torrent);
player.use(xspf);
player.use(localfile);
player.use(transcode);

player.use(function(ctx, next) {
  if (ctx.mode !== 'launch') return next();
  if (ctx.options.type)
    // If a --type has been provided, then respect it.
    ctx.options.playlist.map(function(item) {item.type = ctx.options.type;});
  else {
    ctx.options.playlist.map(function(item){
      if (!item.type) {
        // These will be URLs (the MIME type for files is filled in by the localfile plugin).
        var mimeType = (mimeLib.getType ? mimeLib.getType(item.path) : (mimeLib.lookup ? mimeLib.lookup(item.path) : '')) || '';
        var type = mimeType ? mimeType.split('/')[0] : '';
        if (type === 'audio' || type === 'video') item.type = mimeType;
      }
    });
  }
  next()
});

player.use(function(ctx, next) {
  if (ctx.mode !== 'launch') return next();
  if (ctx.options.shuffle)
    ctx.options.playlist = shuffle(ctx.options.playlist);
  ctx.options = xtend(ctx.options, ctx.options.playlist[0]);
  var file = ctx.options.playlist.shift();
  if (ctx.options.loop)
    ctx.options.playlist.push(file);
  else
    ctx.options.playlist_history = [file];
  next();
});

player.use(queue);

if (!opts.playlist) {
  debug('attaching...');
  player.attach(opts, ctrl);
} else {
  debug('launching...');
  player.launch(opts, ctrl);
}

process.on('SIGINT', function() {
  process.exit();
});

process.on('exit', function() {
  ui.hide();
});

module.exports = player;
