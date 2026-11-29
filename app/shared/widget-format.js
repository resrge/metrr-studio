// What a widget shows right now: shared by the widget page (which draws it), the UI (which shows
// it in the properties panel) and the tests. Plain script: works with require() and as a <script>
// (window.WidgetFormat).
(function (root) {
  const pad = (n) => String(n).padStart(2, '0');

  /**
   * A length of time as text.
   * format: 'auto' (m:ss, or h:mm:ss from an hour), 'hms' (always h:mm:ss), 'ms' (minutes keep
   * counting past 60), 's' (just seconds).
   * round: 'up' for countdowns (5:00 shows until a full second has gone), 'down' for stopwatches.
   */
  function duration(ms, format = 'auto', round = 'down') {
    ms = Math.max(0, ms || 0);
    const total = round === 'up' ? Math.ceil(ms / 1000 - 1e-6) : Math.floor(ms / 1000 + 1e-6);
    const s = total % 60;
    const m = Math.floor(total / 60) % 60;
    const h = Math.floor(total / 3600);
    if (format === 's') return String(total);
    if (format === 'ms') return `${Math.floor(total / 60)}:${pad(s)}`;
    if (format === 'hms' || h > 0) return `${h}:${pad(m)}:${pad(s)}`;
    return `${m}:${pad(s)}`;
  }

  /** "mm:ss", "h:mm:ss", "90" (seconds) or "5m" → seconds; null if it can't be read. */
  function parseDuration(text) {
    const t = String(text || '').trim().toLowerCase();
    if (!t) return null;
    const units = t.match(/^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/);
    if (units && (units[1] || units[2] || units[3])) {
      return Math.round((Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0)));
    }
    const parts = t.split(':');
    if (parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
    return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
  }

  /** When a countdown to a time of day ("19:30") ends: the next time the clock shows it. */
  function nextTimeOfDay(hhmm, now = Date.now()) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return null;
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  function clock(now, { hour12 = true, seconds = false } = {}) {
    const d = new Date(now);
    let h = d.getHours();
    const suffix = hour12 ? (h >= 12 ? ' PM' : ' AM') : '';
    if (hour12) h = h % 12 || 12;
    const time = `${hour12 ? h : pad(h)}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}${suffix}`;
    return {
      time,
      date: d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }),
      weekday: d.toLocaleDateString(undefined, { weekday: 'long' }),
    };
  }

  /** Time left on a countdown, in ms. */
  function countdownLeft(src, now) {
    if (src.endsAt) return Math.max(0, src.endsAt - now);
    if (typeof src.remaining === 'number') return Math.max(0, src.remaining);
    return Math.max(0, (src.duration || 0) * 1000);
  }

  /** Time on a stopwatch, in ms. */
  function stopwatchElapsed(src, now) {
    return Math.max(0, (src.elapsed || 0) + (src.startedAt ? now - src.startedAt : 0));
  }

  const running = (src) =>
    src.widget === 'countdown' ? Boolean(src.endsAt) && src.endsAt > Date.now() : src.widget === 'stopwatch' ? Boolean(src.startedAt) : false;

  /** The text a widget shows at `now`, and whether a countdown has finished. */
  function render(src, now = Date.now()) {
    const vars = {};
    let done = false;
    if (src.widget === 'countdown') {
      const left = countdownLeft(src, now);
      done = Boolean(src.endsAt) && left <= 0;
      vars.time = duration(left, src.format, 'up');
    } else if (src.widget === 'stopwatch') {
      vars.time = duration(stopwatchElapsed(src, now), src.format, 'down');
    } else if (src.widget === 'clock') {
      Object.assign(vars, clock(now, src));
    } else if (src.widget === 'counter') {
      vars.count = String(src.count ?? 0);
    }
    const template = done && src.doneText ? src.doneText : src.text ?? '';
    const text = String(template).replace(/\{(\w+)\}/g, (all, key) => (key in vars ? vars[key] : all));
    return { text, done };
  }

  const api = { duration, parseDuration, nextTimeOfDay, clock, countdownLeft, stopwatchElapsed, running, render };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WidgetFormat = api;
})(typeof window !== 'undefined' ? window : globalThis);
