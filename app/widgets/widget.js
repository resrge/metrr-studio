// Draws one widget (countdown, clock, stopwatch, counter). Metrr hands it the widget's settings
// with window.metrrWidget(source) whenever they change; timers run from absolute times, so the page
// keeps counting on its own between updates.
(() => {
  const box = document.getElementById('box');
  const el = document.getElementById('t');
  const ring = document.getElementById('ring');
  let src = null;
  let lastText = null;
  let lastSecond = null;
  let wasDone = false;

  const rgba = (hex, fallback = '#ffffffff') => {
    const h = String(hex || fallback).replace('#', '').padEnd(8, 'f');
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return `rgba(${n(0)}, ${n(2)}, ${n(4)}, ${(n(6) / 255).toFixed(3)})`;
  };

  function applyStyle() {
    const s = src.style || {};
    const size = Math.max(4, Number(s.size) || 72);
    el.style.fontFamily = s.font ? `"${s.font.replace(/"/g, '')}", system-ui, sans-serif` : 'system-ui, "Segoe UI", sans-serif';
    el.style.fontSize = `${size}px`;
    el.style.fontWeight = s.bold ? '800' : '400';
    el.style.fontStyle = s.italic ? 'italic' : 'normal';
    el.style.color = rgba(s.color);
    el.style.textAlign = s.align || 'center';
    const outline = Math.max(0, Number(s.outline) || 0);
    el.style.webkitTextStroke = outline ? `${outline * 2}px ${rgba(s.outlineColor, '#000000ff')}` : '';
    const shadows = [];
    if (s.shadow) shadows.push(`0 ${Math.round(size / 18)}px ${Math.round(size / 6)}px ${rgba(s.shadowColor, '#000000aa')}`);
    if (s.glow) shadows.push(`0 0 ${Math.round(size / 5)}px ${rgba(s.glowColor || s.color)}`, `0 0 ${Math.round(size / 2.5)}px ${rgba(s.glowColor || s.color)}`);
    el.style.textShadow = shadows.join(', ');
    el.style.background = s.background ? rgba(s.background, '#00000000') : 'transparent';
    el.style.padding = s.background ? `${Math.round(size * 0.18)}px ${Math.round(size * 0.45)}px` : '0';
    el.style.borderRadius = `${Math.max(0, Number(s.radius) || 0)}px`;
    document.documentElement.style.setProperty('--glow', rgba(s.glowColor || s.color || '#ffffffff'));
    box.style.justifyContent = { left: 'flex-start', right: 'flex-end' }[s.align] || 'center';
    el.style.transformOrigin = `${{ left: 'left', right: 'right' }[s.align] || 'center'} center`;
    lastText = null;
  }

  /** Shrink (never grow) the text so it always fits the widget's box. */
  function fit() {
    el.style.transform = 'none';
    const k = Math.min(1, box.clientWidth / Math.max(1, el.offsetWidth), box.clientHeight / Math.max(1, el.offsetHeight));
    el.style.setProperty('--fit', String(k));
    if (k < 1) el.style.transform = `scale(${k})`;
  }

  /** Restart a CSS animation class on an element. */
  function play(node, cls) {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
  }

  /** Countdown flourishes: a punch on each of the last 10 seconds, a burst at zero. */
  function effects(done) {
    if (src.widget !== 'countdown' || !src.finalEffect) {
      wasDone = done;
      return;
    }
    const running = Boolean(src.endsAt);
    const left = window.WidgetFormat.countdownLeft(src, Date.now());
    const second = Math.ceil(left / 1000);
    if (running && !done && second <= 10 && second >= 1 && second !== lastSecond) play(el, 'tick');
    if (done && !wasDone && running) {
      play(el, 'burst');
      play(ring, 'go');
    }
    lastSecond = second;
    wasDone = done;
  }

  function tick() {
    if (!src) return;
    const { text, done } = window.WidgetFormat.render(src, Date.now());
    if (text !== lastText) {
      lastText = text;
      el.textContent = text;
      fit();
    }
    effects(done);
  }

  window.metrrWidget = (next) => {
    if (next.widget === 'giveaway') {
      src = null;
      box.hidden = true;
      window.Giveaway.update(next);
      return;
    }
    src = next;
    applyStyle();
    tick();
  };

  // Checked often but only redrawn when the text changes, so digits flip on time without
  // repainting every frame.
  setInterval(tick, 100);
  window.addEventListener('resize', () => {
    lastText = null;
    tick();
  });
})();
