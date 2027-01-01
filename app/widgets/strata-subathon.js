// GENERATED from Strata 0.20.1 renderer/subathon.js by tools/build-metrr-subathon.mjs — don't edit here.
// Strata's Subathon generator, so a Live Subathon looks exactly like the graphic designed in Strata.
(() => {
// Subathon generator: goal lists, a goal progress bar, a timer card, a "how it works" card,
// or all of them on one 1920 × 1080 overlay. Output is a template spec (see templates.js),
// so everything comes out as editable text and shape layers.

const SUB_LAYOUTS = [
  ['list', 'Goal List', 'A column of goals; reached ones are ticked off and the next one stands out'],
  ['bar', 'Goal Bar', 'The next goal with a progress bar (e.g. 37 / 50 subs)'],
  ['timer', 'Timer Card', 'Big countdown with what adds time'],
  ['rules', 'How It Works', 'What each sub, bit or donation adds to the timer'],
  ['overlay', 'Full Overlay', 'Timer, goal bar and goal list together on a transparent 1920 × 1080 overlay'],
];

const SUB_THEMES = {
  neon: { name: 'Neon', card: '#120b1f', card2: '#231338', text: '#ffffff', muted: '#b9a8d6', accent: '#a970ff', done: '#3ddc97', font: 'Segoe UI', title: 'Impact', glow: true },
  candy: { name: 'Candy', card: '#ffe3f1', card2: '#ffffff', text: '#5a1840', muted: '#a35c86', accent: '#ff4fa3', done: '#2fbf8f', font: 'Segoe UI', title: 'Segoe UI', bold: true },
  clean: { name: 'Clean', card: '#ffffff', card2: '#f1f3f7', text: '#16181d', muted: '#6b7280', accent: '#2563eb', done: '#16a34a', font: 'Segoe UI', title: 'Segoe UI', bold: true },
  gamer: { name: 'Gamer', card: '#0b0f0b', card2: '#141c14', text: '#eaffea', muted: '#8fb58f', accent: '#39ff14', done: '#39ff14', font: 'Consolas', title: 'Impact', glow: true },
  cozy: { name: 'Cozy', card: '#2b1d14', card2: '#3b2a1e', text: '#fff4e6', muted: '#d9b99b', accent: '#ffb35c', done: '#9fd67a', font: 'Georgia', title: 'Georgia', bold: true },
};

const SUB_DEFAULTS = {
  layout: 'list', theme: 'neon', accent: '', title: 'SUBATHON GOALS', unit: 'subs', current: 37,
  goals: '25 Viewer games night\n50 Face reveal\n100 Spicy noodle challenge\n150 24-hour stream\n200 Dye my hair (chat picks)\n300 Charity marathon',
  timer: '12:00:00', rules: '1 sub = +5 min\nGifted sub = +5 min\n100 bits = +1 min\n$1 donation = +1 min',
  tickDone: true, showCount: true,
};

// "50 Face reveal" / "50 - Face reveal" / "50: Face reveal" → { at: 50, text }
function parseGoals(text) {
  return String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^\$?([\d,.]+)\s*[kK]?\s*(?:[-:|=.)]\s*)?(.*)$/.exec(l);
    if (!m) return { at: null, text: l };
    let at = Number(m[1].replace(/,/g, ''));
    if (/^\$?[\d,.]+\s*[kK]/.test(l)) at *= 1000;
    return { at: Number.isFinite(at) ? at : null, text: m[2].trim() || l };
  }).slice(0, 12);
}

const fmt = (n) => (n >= 10000 ? `${+(n / 1000).toFixed(1)}k` : n.toLocaleString('en-US'));
const fit = (text, width, size, k = 0.56) => Math.max(14, Math.min(size, Math.floor(width / Math.max(1, text.length * k))));
const glow = (t, c) => (t.glow ? { glow: { on: true, color: c, opacity: 70, spread: 0, size: 18 } } : null);
const shadow = { shadow: { on: true, color: '#000000', opacity: 45, angle: 90, distance: 4, spread: 0, size: 12 } };

// Where things stand: which goals are done and which is next.
function progress(goals, current) {
  const done = goals.filter((g) => g.at != null && current >= g.at);
  const next = goals.find((g) => g.at != null && current < g.at) ?? null;
  const prevAt = done.length ? Math.max(...done.map((g) => g.at)) : 0;
  const frac = next ? Math.max(0, Math.min(1, (current - prevAt) / Math.max(1, next.at - prevAt))) : 1;
  return { done, next, prevAt, frac };
}

/* ---------- pieces, drawn at an offset (ox, oy) ---------- */

function listPiece(o, t, A, ox, oy, W) {
  const goals = parseGoals(o.goals), { next } = progress(goals, o.current);
  const rowH = 64, gap = 10, head = 96, pad = 20;
  const H = head + goals.length * (rowH + gap) + (o.showCount ? 64 : 10) + pad;
  const L = [
    { k: 'shape', name: 'Goals card', geo: ['round', ox, oy, W, H, 22], fill: t.card, opacity: 0.94, fx: { ...shadow, ...(glow(t, A) ?? {}) } },
    { k: 'shape', name: 'Title bar', geo: ['round', ox + 14, oy + 14, W - 28, 66, 16], fill: A },
    { k: 'text', name: 'Title', content: o.title || 'SUBATHON GOALS', x: ox + W / 2, y: oy + 66, size: fit(o.title || 'SUBATHON GOALS', W - 60, 46, 0.52), font: t.title, bold: t.bold, align: 'center', color: '#ffffff', fx: shadow },
  ];
  goals.forEach((g, i) => {
    const y = oy + head + i * (rowH + gap), isDone = g.at != null && o.current >= g.at, isNext = g === next;
    L.push({ k: 'shape', name: `Goal ${i + 1} row`, geo: ['round', ox + pad, y, W - pad * 2, rowH, 14], fill: isNext ? A : t.card2, opacity: isNext ? 0.28 : isDone ? 0.55 : 1,
      stroke: isNext ? { color: A, width: 3 } : undefined });
    L.push({ k: 'shape', name: `Goal ${i + 1} badge`, geo: ['round', ox + pad + 8, y + 8, 104, rowH - 16, 10], fill: isDone && o.tickDone ? t.done : A, opacity: isDone ? 0.8 : 1 });
    const badge = isDone && o.tickDone ? '✓' : g.at != null ? fmt(g.at) : '•';
    L.push({ k: 'text', name: `Goal ${i + 1} count`, content: badge, x: ox + pad + 60, y: y + rowH / 2 + 12, size: fit(badge, 90, 34), font: t.font, bold: true, align: 'center', color: '#ffffff' });
    const tw = W - pad * 2 - 140;
    L.push({ k: 'text', name: `Goal ${i + 1}`, content: g.text, x: ox + pad + 130, y: y + rowH / 2 + 10, size: fit(g.text, tw, 30, 0.5), font: t.font, bold: isNext || t.bold, color: isDone ? t.muted : t.text, opacity: isDone ? 0.75 : 1 });
  });
  if (o.showCount) {
    const label = `${fmt(o.current)} ${o.unit}${next ? ` · next at ${fmt(next.at)}` : ' · all goals hit!'}`;
    L.push({ k: 'text', name: 'Count', content: label, x: ox + W / 2, y: oy + H - pad - 12, size: fit(label, W - 40, 30, 0.5), font: t.font, bold: true, align: 'center', color: t.muted });
  }
  return { layers: L, h: H };
}

function barPiece(o, t, A, ox, oy, W) {
  const goals = parseGoals(o.goals), { next, frac, prevAt } = progress(goals, o.current);
  const H = 150, bx = ox + 24, bw = W - 48, by = oy + 78, bh = 46;
  const label = next ? `NEXT GOAL: ${next.text}` : 'ALL GOALS HIT!';
  const count = next ? `${fmt(o.current)} / ${fmt(next.at)} ${o.unit}` : `${fmt(o.current)} ${o.unit}`;
  const countSize = fit(count, W * 0.3, 32, 0.6), countW = count.length * countSize * 0.6;
  const L = [
    { k: 'shape', name: 'Bar card', geo: ['round', ox, oy, W, H, 22], fill: t.card, opacity: 0.94, fx: shadow },
    { k: 'text', name: 'Next goal', content: label, x: ox + 26, y: oy + 56, size: fit(label, W - 52 - countW - 30, 36, 0.6), font: t.title, bold: t.bold, color: t.text },
    { k: 'text', name: 'Count', content: count, x: ox + W - 26, y: oy + 56, size: countSize, font: t.font, bold: true, align: 'right', color: A },
    { k: 'shape', name: 'Bar track', geo: ['round', bx, by, bw, bh, bh / 2], fill: t.card2, stroke: { color: A, width: 2 } },
  ];
  const fw = Math.round(bw * frac);
  if (fw >= bh) L.push({ k: 'shape', name: 'Bar fill', geo: ['round', bx, by, fw, bh, bh / 2], fill: A, fx: glow(t, A) });
  const pct = `${Math.round(frac * 100)}%`;
  L.push({ k: 'text', name: 'Percent', content: pct, x: bx + bw / 2, y: by + bh / 2 + 11, size: 30, font: t.font, bold: true, align: 'center', color: '#ffffff', fx: shadow });
  return { layers: L, h: H, meta: { prevAt } };
}

function timerPiece(o, t, A, ox, oy, W) {
  const rules = String(o.rules ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 3);
  const H = 230;
  const L = [
    { k: 'shape', name: 'Timer card', geo: ['round', ox, oy, W, H, 22], fill: t.card, opacity: 0.94, fx: { ...shadow, ...(glow(t, A) ?? {}) } },
    { k: 'text', name: 'Label', content: 'SUBATHON', x: ox + W / 2, y: oy + 52, size: 34, font: t.title, bold: t.bold, align: 'center', color: A },
    { k: 'text', name: 'Timer', content: o.timer || '00:00:00', x: ox + W / 2, y: oy + 150, size: fit(o.timer || '00:00:00', W - 50, 104, 0.6), font: t.title, bold: true, align: 'center', color: t.text, fx: glow(t, A) ?? shadow },
  ];
  if (rules.length) {
    const line = rules.join('  ·  ');
    L.push({ k: 'text', name: 'Rules', content: line, x: ox + W / 2, y: oy + 200, size: fit(line, W - 40, 24, 0.5), font: t.font, align: 'center', color: t.muted });
  }
  return { layers: L, h: H };
}

function rulesPiece(o, t, A, ox, oy, W) {
  const rules = String(o.rules ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10);
  const rowH = 58, head = 100, H = head + rules.length * rowH + 24;
  const L = [
    { k: 'shape', name: 'Rules card', geo: ['round', ox, oy, W, H, 22], fill: t.card, opacity: 0.94, fx: shadow },
    { k: 'shape', name: 'Title bar', geo: ['round', ox + 14, oy + 14, W - 28, 66, 16], fill: A },
    { k: 'text', name: 'Title', content: 'HOW IT WORKS', x: ox + W / 2, y: oy + 66, size: 44, font: t.title, bold: t.bold, align: 'center', color: '#ffffff', fx: shadow },
  ];
  rules.forEach((r, i) => {
    const y = oy + head + i * rowH;
    const [what, add] = r.split(/\s*=\s*/);
    L.push({ k: 'shape', name: `Rule ${i + 1} dot`, geo: ['ellipse', ox + 44, y + 26, 9, 9], fill: A });
    L.push({ k: 'text', name: `Rule ${i + 1}`, content: what, x: ox + 70, y: y + 37, size: fit(what, W * 0.5, 32, 0.5), font: t.font, bold: t.bold, color: t.text });
    if (add) L.push({ k: 'text', name: `Rule ${i + 1} time`, content: add, x: ox + W - 34, y: y + 37, size: fit(add, W * 0.34, 32, 0.5), font: t.font, bold: true, align: 'right', color: A });
  });
  return { layers: L, h: H };
}

/* ---------- the whole graphic ---------- */

function subathonTemplate(opts = {}) {
  const o = { ...SUB_DEFAULTS, ...opts, current: Math.max(0, Number(opts.current ?? SUB_DEFAULTS.current) || 0) };
  const t = SUB_THEMES[o.theme] ?? SUB_THEMES.neon;
  const A = /^#[0-9a-f]{6}$/i.test(o.accent || '') ? o.accent : t.accent;
  const name = (SUB_LAYOUTS.find((l) => l[0] === o.layout) ?? SUB_LAYOUTS[0])[1];
  const M = 10; // margin so glows and shadows aren't cut off
  let w, h, layers;
  if (o.layout === 'bar') { w = 1280; const p = barPiece(o, t, A, M, M, w - 2 * M); h = p.h + 2 * M + 8; layers = p.layers; }
  else if (o.layout === 'timer') { w = 640; const p = timerPiece(o, t, A, M, M, w - 2 * M); h = p.h + 2 * M + 8; layers = p.layers; }
  else if (o.layout === 'rules') { w = 640; const p = rulesPiece(o, t, A, M, M, w - 2 * M); h = p.h + 2 * M + 8; layers = p.layers; }
  else if (o.layout === 'overlay') {
    w = 1920; h = 1080;
    const timer = timerPiece(o, t, A, 40, 40, 640);
    const list = listPiece(o, t, A, 1920 - 40 - 560, 40, 560);
    const bar = barPiece(o, t, A, 360, 1080 - 40 - 150, 1200);
    layers = [...timer.layers, ...list.layers, ...bar.layers];
  } else { w = 640; const p = listPiece(o, t, A, M, M, w - 2 * M); h = p.h + 2 * M + 8; layers = p.layers; }
  return { id: `subathon-${o.layout}`, group: 'overlay', name: `Subathon ${name}`, w, h: Math.ceil(h), transparent: true, layers, subathon: o };
}


// Draws a template spec (shapes, text, shadow / glow / stroke) onto a canvas at full size.
function roundRect(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function hexA(h, a = 1) {
  const s = String(h || '#000000').replace('#', '');
  const n = (i) => parseInt(s.slice(i, i + 2), 16) || 0;
  return 'rgba(' + n(0) + ', ' + n(2) + ', ' + n(4) + ', ' + a + ')';
}
function render(spec, canvas) {
  if (canvas.width !== spec.w || canvas.height !== spec.h) { canvas.width = spec.w; canvas.height = spec.h; }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, spec.w, spec.h);
  for (const L of spec.layers) {
    ctx.save();
    ctx.globalAlpha = L.opacity ?? 1;
    const fx = L.fx || {};
    if (fx.glow && fx.glow.on !== false) { ctx.shadowColor = hexA(fx.glow.color, (fx.glow.opacity ?? 75) / 100); ctx.shadowBlur = fx.glow.size ?? 18; }
    else if (fx.shadow && fx.shadow.on !== false) {
      const a = ((fx.shadow.angle ?? 90) * Math.PI) / 180, d = fx.shadow.distance ?? 6;
      ctx.shadowColor = hexA(fx.shadow.color, (fx.shadow.opacity ?? 55) / 100); ctx.shadowBlur = fx.shadow.size ?? 10;
      ctx.shadowOffsetX = -Math.cos(a) * d; ctx.shadowOffsetY = Math.sin(a) * d;
    }
    if (L.k === 'shape') {
      const g = L.geo;
      if (g[0] === 'round') roundRect(ctx, g[1], g[2], g[3], g[4], g[5] || 0);
      else if (g[0] === 'ellipse') { ctx.beginPath(); ctx.ellipse(g[1], g[2], g[3], g[4], 0, 0, Math.PI * 2); }
      else if (g[0] === 'rect') { ctx.beginPath(); ctx.rect(g[1], g[2], g[3], g[4]); }
      if (L.fill) { ctx.fillStyle = L.fill; ctx.fill(); }
      if (L.stroke) { ctx.shadowColor = 'transparent'; ctx.strokeStyle = L.stroke.color; ctx.lineWidth = L.stroke.width; ctx.stroke(); }
    } else if (L.k === 'text') {
      const fam = L.font === 'system-ui' ? 'system-ui' : '"' + L.font + '", "Segoe UI", system-ui, sans-serif';
      ctx.font = (L.italic ? 'italic ' : '') + (L.bold ? 'bold ' : '') + L.size + 'px ' + fam;
      ctx.textAlign = L.align || 'left';
      ctx.textBaseline = 'alphabetic';
      String(L.content).split('\n').forEach((line, i) => {
        const y = L.y + i * L.size * 1.2;
        if (fx.stroke && fx.stroke.on !== false) { ctx.lineJoin = 'round'; ctx.strokeStyle = fx.stroke.color; ctx.lineWidth = (fx.stroke.size || 2) * 2; ctx.strokeText(line, L.x, y); ctx.shadowColor = 'transparent'; }
        ctx.fillStyle = L.color;
        ctx.fillText(line, L.x, y);
      });
    }
    ctx.restore();
  }
}

  window.StrataSubathon = { SUB_DEFAULTS, SUB_THEMES, SUB_LAYOUTS, parseGoals, progress, subathonTemplate, render };
})();
