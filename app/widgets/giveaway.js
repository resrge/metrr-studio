// Giveaway widget: entry card → slot-reel draw that slows onto the winner → reveal with confetti.
// Everything is driven by the source's data and the clock (drawAt + drawMs), so the animation is
// the same however often Metrr sends updates, and a page reload mid-draw picks up where it was.
(() => {
  const root = document.getElementById('gw');
  const $ = (sel) => root.querySelector(sel);
  const canvas = document.getElementById('confetti');
  const ctx = canvas.getContext('2d');
  let src = null;
  let raf = 0;
  let celebratedFor = null;
  let reelFor = null;
  let pieces = [];

  const rgba = (hex, fallback) => {
    const h = String(hex || fallback).replace('#', '').padEnd(8, 'f');
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return `rgba(${n(0)}, ${n(2)}, ${n(4)}, ${(n(6) / 255).toFixed(3)})`;
  };

  /** Small seeded random, so the reel is the same on every redraw of one draw. */
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const REEL_ROWS = 64;
  const WIN_ROW = 58;
  const VISIBLE = 5;

  function buildReel() {
    const strip = $('.gw-strip');
    strip.innerHTML = '';
    const names = src.entrants.map((e) => e.name);
    const rand = rng(Number(src.drawAt) || 1);
    for (let i = 0; i < REEL_ROWS; i++) {
      const row = document.createElement('div');
      row.className = 'gw-row';
      row.textContent = i === WIN_ROW ? src.winner : names.length ? names[Math.floor(rand() * names.length)] : '…';
      strip.appendChild(row);
    }
    reelFor = src.drawAt;
  }

  function applyStyle() {
    const s = src.style || {};
    const accent = rgba(s.glowColor || '#8b7cffff');
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--fg', rgba(s.color, '#ffffffff'));
    root.style.setProperty('--card', s.background ? rgba(s.background) : 'rgba(16, 16, 26, 0.9)');
    root.style.setProperty('--radius', `${Math.max(0, Number(s.radius) || 24)}px`);
    root.style.fontFamily = s.font ? `"${s.font.replace(/"/g, '')}", system-ui, sans-serif` : 'system-ui, "Segoe UI", sans-serif';
    // Everything scales with the widget's height.
    root.style.setProperty('--u', `${Math.max(4, window.innerHeight / 100)}px`);
  }

  function phaseNow() {
    if (src.winner && src.drawAt) {
      return Date.now() < src.drawAt + (src.drawMs || 6000) ? 'drawing' : 'winner';
    }
    return src.phase || 'idle';
  }

  function render() {
    if (!src) return;
    const phase = phaseNow();
    root.dataset.phase = phase;
    const count = src.entrants.length;
    $('.gw-title').textContent = String(src.text || 'Giveaway').replace(/\{count\}/g, String(count));
    $('.gw-status').textContent =
      phase === 'open' ? `Type ${src.keyword || '!enter'} in chat to join` : phase === 'closed' ? 'Entries are closed. Drawing soon!' : phase === 'idle' ? 'Starting soon' : '';
    $('.gw-count').textContent = `${count} ${count === 1 ? 'entry' : 'entries'}`;
    const recent = $('.gw-recent');
    const last = src.entrants.slice(-6).reverse();
    if (recent.dataset.key !== last.map((e) => e.name).join('|')) {
      recent.dataset.key = last.map((e) => e.name).join('|');
      recent.innerHTML = '';
      for (const [i, e] of last.entries()) {
        const chip = document.createElement('span');
        chip.className = `gw-chip${i === 0 ? ' new' : ''}`;
        chip.textContent = e.name;
        recent.appendChild(chip);
      }
    }

    if (phase === 'drawing') {
      if (reelFor !== src.drawAt) buildReel();
      const t = Math.min(1, (Date.now() - src.drawAt) / (src.drawMs || 6000));
      const eased = 1 - Math.pow(1 - t, 4);
      const rowH = $('.gw-reel').clientHeight / VISIBLE;
      $('.gw-reel').style.setProperty('--rowh', `${rowH}px`);
      const target = (WIN_ROW - Math.floor(VISIBLE / 2)) * rowH;
      $('.gw-strip').style.transform = `translateY(${-eased * target}px)`;
      // Motion blur while it's fast.
      $('.gw-strip').style.filter = `blur(${Math.max(0, (1 - t) * 3 - 0.4).toFixed(2)}px)`;
    }
    if (phase === 'winner') {
      $('.gw-name').textContent = src.winner;
      if (celebratedFor !== src.drawAt) {
        celebratedFor = src.drawAt;
        // Only burst for a draw that just finished (not when the page reloads later).
        if (Date.now() - (src.drawAt + (src.drawMs || 6000)) < 3000) confetti();
      }
    }
    const animating = phase === 'drawing' || pieces.length > 0;
    if (animating && !raf) raf = requestAnimationFrame(frame);
  }

  function confetti() {
    const s = src.style || {};
    const colors = [rgba(s.glowColor || '#8b7cffff'), '#ffd166', '#ef476f', '#06d6a0', '#4cc9f0', '#ffffff'];
    const w = canvas.width;
    const h = canvas.height;
    for (let i = 0; i < 220; i++) {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9;
      const speed = (0.6 + Math.random() * 0.9) * h * 0.028;
      pieces.push({
        x: w / 2 + (Math.random() - 0.5) * w * 0.1,
        y: h * 0.55,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        size: h * (0.008 + Math.random() * 0.012),
        rot: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.3,
        color: colors[i % colors.length],
        life: 1,
      });
    }
  }

  function frame() {
    raf = 0;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const g = canvas.height * 0.0009;
    pieces = pieces.filter((p) => p.life > 0 && p.y < canvas.height + 40);
    for (const p of pieces) {
      p.vy += g * 0.9;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.spin;
      p.life -= 0.0045;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.5));
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    }
    render();
  }

  window.Giveaway = {
    update(next) {
      src = { ...next, entrants: Array.isArray(next.entrants) ? next.entrants : [] };
      root.hidden = false;
      canvas.hidden = false;
      applyStyle();
      render();
    },
  };
  // The reel and winner time out on the clock even with no updates.
  setInterval(() => src && render(), 250);
  window.addEventListener('resize', () => src && (applyStyle(), render()));
})();
