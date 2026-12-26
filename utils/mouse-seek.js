// Mouse seeking: click or drag on the timeline, or use the scroll wheel.
// Uses SGR mouse reporting, which also works in terminals wider than 223 columns.
var ENABLE = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
var DISABLE = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';
var WHEEL_STEP = 10; // seconds per notch

module.exports = function(opts) {
  var target = null; // position being previewed, in seconds
  var dragging = false;
  var timer = null;
  var request = 0;
  var pending = null; // click waiting to be located on screen

  var preview = function(seconds) {
    target = seconds;
    opts.preview(seconds);
  };

  var clamp = function(seconds) {
    return Math.max(0, Math.min(seconds, opts.getDuration() - 1));
  };

  var commit = function() {
    clearTimeout(timer);
    var id = ++request;
    // Keep showing the target until the receiver answers, so the bar doesn't jump back.
    var done = function() {
      if (id !== request || dragging) return;
      clearTimeout(timer);
      preview(null);
    };
    timer = setTimeout(done, 3000);
    opts.seek(target, done);
  };

  var handle = function(button, column, released) {
    if (!(opts.getDuration() > 0)) return;
    var wheel = button & 64;
    var motion = button & 32;

    if (wheel) {
      if (dragging || (button & 3) > 1) return; // ignore horizontal scrolling
      var from = target === null ? opts.getPosition() : target;
      request++;
      preview(clamp(from + ((button & 1) ? -WHEEL_STEP : WHEEL_STEP)));
      clearTimeout(timer);
      timer = setTimeout(commit, 300);
      return;
    }

    if (!released && !motion) {
      if ((button & 3) !== 0) return; // left button only
      dragging = true;
      request++;
      clearTimeout(timer);
    }
    if (!dragging) return;

    var width = Math.max(1, opts.getColumns() - 1);
    preview(clamp(((column - 1) / width) * opts.getDuration()));
    if (released) {
      dragging = false;
      commit();
    }
  };

  // A left press only counts if it lands on the timeline. The UI ends just above
  // the cursor, so ask the terminal for the cursor row and hold events until then.
  var locate = function(event) {
    pending = { events: [event], row: event.row, expires: Date.now() + 500 };
    opts.write('\x1b[6n');
  };

  var located = function(cursorRow) {
    var click = pending;
    pending = null;
    if (!click || Date.now() > click.expires) return;
    if (click.row >= cursorRow - opts.getHeight() && click.row < cursorRow) {
      click.events.forEach(function(e) { handle(e.button, e.column, e.released); });
    }
  };

  return {
    // One chunk of input can hold several mouse events and cursor reports.
    input: function(data) {
      var pattern = /\x1b\[(?:<(\d+);(\d+);(\d+)([Mm])|(\d+);\d+R)/g;
      var match;
      while ((match = pattern.exec(String(data)))) {
        if (match[5]) {
          located(Number(match[5]));
          continue;
        }
        var event = {
          button: Number(match[1]),
          column: Number(match[2]),
          row: Number(match[3]),
          released: match[4] === 'm'
        };
        var leftPress = !event.released && !(event.button & (64 | 32 | 3));
        if (leftPress) locate(event);
        else if (pending && !(event.button & 64)) pending.events.push(event);
        else handle(event.button, event.column, event.released);
      }
    },
    getTarget: function() { return target; }
  };
};

module.exports.ENABLE = ENABLE;
module.exports.DISABLE = DISABLE;
