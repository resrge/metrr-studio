// Effects catalog (app/shared/effects-catalog.js) against the engine's shaders.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const FX = require('../app/shared/effects-catalog.js');

const rust = fs.readFileSync(path.join(__dirname, '../engine/src/effects.rs'), 'utf8');
const wgsl = fs.readFileSync(path.join(__dirname, '../engine/src/effects_wgsl.rs'), 'utf8');
const passes = rust.slice(rust.indexOf('fn passes_for'), rust.indexOf('fn padding'));

for (const [kind, def] of Object.entries(FX.EFFECTS)) {
  // The engine knows every kind the UI can send.
  assert.ok(passes.includes(`"${kind}"`), `engine has no passes for ${kind}`);
  assert.ok(def.params.length <= 16, `${kind}: at most 16 settings`);
  assert.ok((def.colors || []).length <= 4, `${kind}: at most 4 colours`);
  assert.ok(def.family === null || FX.FAMILIES[def.family], `${kind}: unknown family ${def.family}`);
  for (const p of def.params) {
    if (p.type === 'range') assert.ok(p.min <= p.def && p.def <= p.max, `${kind}.${p.label}: default inside its range`);
    if (p.type === 'select') assert.ok(p.def >= 0 && p.def < p.options.length, `${kind}.${p.label}: default is an option`);
  }
  const made = FX.make(kind);
  assert.equal(made.p.length, def.params.length);
  assert.equal(made.enabled, true);
}
// Every shader entry the catalog relies on exists.
for (const entry of ['fx_prep', 'fx_color', 'fx_mask', 'fx_blur', 'fx_alphablur', 'gen_gradient', 'gen_noise']) {
  assert.ok(wgsl.includes(`fn ${entry}(`), `missing ${entry}`);
}
// The menu offers every effect except the generators, once each.
const inMenu = FX.MENU.flatMap(([, kinds]) => kinds);
assert.equal(new Set(inMenu).size, inMenu.length);
for (const [kind, def] of Object.entries(FX.EFFECTS)) assert.equal(inMenu.includes(kind), !def.generator, kind);

// forEngine: clamps, fills in, drops what's off.
const glow = { ...FX.make('glow'), p: [0, 9999, 'x'], c: ['red'] };
const [g] = FX.forEngine([glow]);
assert.deepEqual(g.p, [0, 120, 1.5]);
assert.deepEqual(g.c, ['#4f8dff']);
assert.equal(FX.forEngine([{ ...FX.make('blur'), enabled: false }]).length, 0, 'disabled effects are not sent');
assert.equal(FX.forEngine([FX.make('crt'), FX.make('color')], { retro: false }).length, 1, 'switched-off families are not sent');
assert.equal(FX.forEngine([{ kind: 'nope', enabled: true }]).length, 0, 'unknown kinds are dropped');
const mask = FX.forEngine([{ ...FX.make('mask'), mask: 'abc', adjust: [5, 1, 1, 0] }])[0];
assert.equal(mask.mask, 'abc');
assert.deepEqual(mask.adjust, [1, 1, 1, 0], 'adjust values clamped');
const custom = FX.forEngine([FX.make('custom')])[0];
assert.ok(custom.code.includes('return'), 'custom shader keeps its code');
assert.deepEqual(FX.familiesUsed([FX.make('glow'), FX.make('color'), FX.make('crt')]).sort(), ['retro', 'sgs']);

console.log('effects catalog ok');
