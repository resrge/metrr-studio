// Every effect you can put on a source, its settings and their defaults: shared by the UI (the
// Effects section in a source's properties), the engine JSON builder and the tests. Parameter
// order is the order the engine's shaders read them in (`p0`, `p1`, … in effects_wgsl.rs).
// Plain script: works with require() and as a <script> (window.EffectsCatalog).
(function (root) {
  /** A slider. */
  const r = (label, def, min, max, step = 1, extra = {}) => ({ type: 'range', label, def, min, max, step, ...extra });
  /** A dropdown (value = option index). */
  const s = (label, def, options, extra = {}) => ({ type: 'select', label, def, options, ...extra });
  /** A tick box (1 / 0). */
  const b = (label, def, extra = {}) => ({ type: 'check', label, def: def ? 1 : 0, ...extra });
  /** A colour. */
  const c = (label, def) => ({ label, def });

  /**
   * Families can be switched off in Settings → Features to save GPU time (the engine never even
   * builds their shaders then). Colour correction is too basic to switch off.
   */
  const FAMILIES = {
    shaders: { name: 'Shader effects', desc: 'Animated looks: rainbow, glitch, swirl, thermal and more, plus your own shaders.' },
    masks: { name: 'Masks', desc: 'Cut a source to a shape, a gradient or another source, or colour-correct just part of it.' },
    sgs: { name: 'Stroke, glow & shadow', desc: 'Outlines, glows and drop shadows around cut-out sources (cameras with a background removed, logos, text).' },
    blur: { name: 'Blur & pixelate', desc: 'Gaussian, motion, zoom and tilt-shift blur; pixelate as squares, hexagons, triangles or dots.' },
    retro: { name: 'Retro effects', desc: 'CRT, VHS, Matrix rain, posterize, dither, NTSC colour bleed, interlacing.' },
    noise: { name: 'Noise', desc: 'Noise displacement (heat-haze wobble) and the Noise source.' },
    gradient: { name: 'Gradient source', desc: 'Animated linear, radial or conic gradients as a source.' },
    move: { name: 'Move', desc: 'Sources animate in and out when shown or hidden, and the Move transition glides shared sources to their new place.' },
  };

  const SHAPES = ['Rectangle', 'Ellipse', 'Rounded rectangle', 'Diamond', 'Star', 'Heart'];

  const EFFECTS = {
    // --- Colour (always available) ---------------------------------------------------------------
    color: {
      family: null, name: 'Color correction', desc: 'Brightness, contrast, saturation, gamma, hue and opacity.',
      params: [
        r('Brightness', 0, -1, 1, 0.01), r('Contrast', 1, 0, 2, 0.01), r('Saturation', 1, 0, 2, 0.01), r('Gamma', 1, 0.2, 3, 0.01),
        r('Hue', 0, -180, 180, 1, { unit: '°' }), r('Opacity', 1, 0, 1, 0.01), r('Hue cycle', 0, 0, 360, 1, { unit: '°/s', hint: 'Keeps turning the hue: a slow rainbow shift.' }),
      ],
    },
    // --- Keying and grading (0.23, always available) ---------------------------------------------
    chromakey: {
      family: null, name: 'Chroma key', desc: 'Green (or blue) screen: removes the key colour, and the colour it spills onto you.',
      params: [r('Similarity', 0.4, 0, 1, 0.005, { hint: 'How close to the key colour gets removed.' }), r('Smoothness', 0.08, 0, 1, 0.005, { hint: 'How soft the edge is.' }), r('Spill reduction', 0.1, 0, 1, 0.005, { hint: 'Takes the green tint off edges and hair.' })],
      colors: [c('Key colour', '#00ff00')],
    },
    bgremove: {
      family: null, name: 'Background removal', desc: 'Cuts you out of a camera without a green screen. Worked out on this PC; no service involved.',
      params: [r('Threshold', 0.5, 0.05, 0.95, 0.01, { hint: 'Higher keeps less of the background.' }), r('Softness', 0.15, 0.01, 0.5, 0.01, { hint: 'How soft the edge is.' })],
    },
    lut: {
      family: null, name: 'LUT', desc: 'A colour grade from a 3D LUT file (.cube), the kind DaVinci Resolve, Premiere and camera makers use.',
      params: [r('Amount', 1, 0, 1, 0.01)],
      lutFile: true,
    },
    // --- Shader effects --------------------------------------------------------------------------
    rainbow: { family: 'shaders', name: 'Rainbow', desc: 'Moving rainbow bands over the picture.', params: [r('Strength', 0.5, 0, 1, 0.01), r('Speed', 0.3, -3, 3, 0.01), r('Bands', 1.5, 0.2, 8, 0.1), r('Angle', 30, 0, 360, 1, { unit: '°' })] },
    wobble: { family: 'shaders', name: 'Wobble', desc: 'A wavy, underwater wobble.', params: [r('Amount', 6, 0, 60, 0.5, { unit: 'px' }), r('Speed', 1, 0, 10, 0.1), r('Waves', 3, 0.5, 20, 0.5)] },
    scanlines: { family: 'shaders', name: 'Scanlines', desc: 'Horizontal lines, optionally scrolling and tinted.', params: [r('Spacing', 4, 2, 40, 1, { unit: 'px' }), r('Strength', 0.35, 0, 1, 0.01), r('Scroll', 0, -200, 200, 1, { unit: 'px/s' })], colors: [c('Tint', '#ffffff')] },
    chroma: { family: 'shaders', name: 'Chromatic aberration', desc: 'Splits red and blue apart, like a cheap lens.', params: [r('Amount', 4, 0, 40, 0.5, { unit: 'px' }), r('Angle', 0, 0, 360, 1, { unit: '°' })] },
    glitch: { family: 'shaders', name: 'Glitch', desc: 'Random torn blocks and colour splits.', params: [r('Amount', 0.4, 0, 1, 0.01), r('Speed', 8, 0, 30, 0.5), r('Block size', 24, 4, 200, 1, { unit: 'px' })] },
    kaleido: { family: 'shaders', name: 'Kaleidoscope', desc: 'Mirrors the picture into segments.', params: [r('Segments', 6, 2, 24, 1), r('Spin', 10, -180, 180, 1, { unit: '°/s' }), r('Zoom', 1, 0.2, 4, 0.05)] },
    swirl: { family: 'shaders', name: 'Swirl', desc: 'Twists the middle of the picture.', params: [r('Strength', 0.5, -3, 3, 0.01, { unit: 'turns' }), r('Radius', 0.5, 0.05, 1, 0.01), r('Centre X', 0.5, 0, 1, 0.01), r('Centre Y', 0.5, 0, 1, 0.01)] },
    ripple: { family: 'shaders', name: 'Ripple', desc: 'Rings spreading out from the centre, like a drop in water.', params: [r('Amplitude', 4, 0, 40, 0.5, { unit: 'px' }), r('Wavelength', 40, 4, 400, 1, { unit: 'px' }), r('Speed', 2, -10, 10, 0.1)] },
    neon: { family: 'shaders', name: 'Neon edges', desc: 'Glowing outlines where the picture has edges.', params: [r('Strength', 2, 0, 8, 0.1), r('Keep picture', 0.3, 0, 1, 0.01)], colors: [c('Colour', '#33e0ff')] },
    invert: { family: 'shaders', name: 'Invert', desc: 'Negative colours.', params: [r('Amount', 1, 0, 1, 0.01)] },
    sepia: { family: 'shaders', name: 'Sepia', desc: 'Old-photo brown tint.', params: [r('Amount', 1, 0, 1, 0.01)] },
    thermal: { family: 'shaders', name: 'Thermal', desc: 'Heat-camera colours.', params: [r('Amount', 1, 0, 1, 0.01)] },
    nightvision: { family: 'shaders', name: 'Night vision', desc: 'Green, grainy night-vision look.', params: [r('Amount', 1, 0, 1, 0.01), r('Noise', 0.3, 0, 1, 0.01)] },
    vignette: { family: 'shaders', name: 'Vignette', desc: 'Darkens the corners.', params: [r('Amount', 0.5, 0, 1, 0.01), r('Softness', 0.5, 0.05, 1, 0.01)] },
    fisheye: { family: 'shaders', name: 'Fisheye', desc: 'Bulges (or pinches) the picture.', params: [r('Amount', 0.4, -1, 1, 0.01)] },
    shake: { family: 'shaders', name: 'Shake', desc: 'Camera shake. Good on a hotkey for big moments.', params: [r('Amount', 6, 0, 60, 0.5, { unit: 'px' }), r('Speed', 12, 0, 40, 0.5)] },
    custom: {
      family: 'shaders', name: 'Custom shader', desc: 'Your own WGSL. You write the body of effect(uv, color); S(uv) reads the picture, P(0)–P(3) are the sliders, u.time is seconds.',
      params: [r('Slider 1', 0.5, 0, 1, 0.01), r('Slider 2', 0.5, 0, 1, 0.01), r('Slider 3', 0.5, 0, 1, 0.01), r('Slider 4', 0.5, 0, 1, 0.01)],
      code: 'let w = sin(uv.y * 40.0 + u.time * 4.0) * 0.003 * P(0) * 10.0;\nlet c = S(uv + vec2<f32>(w, 0.0));\nreturn vec4<f32>(c.rgb, c.a);',
    },
    // --- Masks -----------------------------------------------------------------------------------
    mask: {
      family: 'masks', name: 'Mask', desc: 'Keep only part of the source (a shape, a gradient, or where another source is bright / visible), or colour-correct just that part.',
      params: [
        s('Mask from', 0, ['Shape', 'Gradient', 'Another source (brightness)', 'Another source (transparency)']),
        s('Shape', 1, SHAPES, { when: (p) => p[0] === 0 }),
        r('Centre X', 0.5, 0, 1, 0.01, { when: (p) => p[0] === 0 }), r('Centre Y', 0.5, 0, 1, 0.01, { when: (p) => p[0] === 0 }),
        r('Width', 0.8, 0.01, 1.5, 0.01, { when: (p) => p[0] === 0 }), r('Height', 0.8, 0.01, 1.5, 0.01, { when: (p) => p[0] === 0 }),
        r('Corner radius', 0.15, 0, 0.5, 0.01, { when: (p) => p[0] === 0 && p[1] === 2 }),
        r('Feather', 4, 0, 200, 1, { unit: 'px' }),
        b('Invert', 0),
        r('Rotation', 0, -180, 180, 1, { unit: '°', when: (p) => p[0] === 0 }),
        r('Angle', 90, 0, 360, 1, { unit: '°', when: (p) => p[0] === 1 && !p[13] }),
        r('Position', 0.5, 0, 1, 0.01, { when: (p) => p[0] === 1 }),
        r('Width', 0.3, 0.01, 1, 0.01, { when: (p) => p[0] === 1 }),
        b('Radial', 0, { when: (p) => p[0] === 1 }),
        s('Use it to', 0, ['Cut out (hide outside)', 'Colour-correct inside']),
      ],
      // "Colour-correct inside" settings live in `adjust` (see ADJUST).
      adjust: true,
      maskSource: true,
    },
    // --- Stroke, glow, shadow --------------------------------------------------------------------
    stroke: { family: 'sgs', name: 'Stroke', desc: 'An outline around the visible part (works on cut-outs, logos and text).', params: [s('Where', 0, ['Outside', 'Inside', 'Centred']), r('Width', 4, 1, 60, 1, { unit: 'px' })], colors: [c('Colour', '#ffffff')] },
    glow: { family: 'sgs', name: 'Glow', desc: 'A soft glow around (or inside) the edges.', params: [b('Inner glow', 0), r('Size', 16, 1, 120, 1, { unit: 'px' }), r('Intensity', 1.5, 0, 5, 0.05)], colors: [c('Colour', '#4f8dff')] },
    shadow: { family: 'sgs', name: 'Drop shadow', desc: 'A soft shadow behind the source.', params: [r('Offset X', 8, -100, 100, 1, { unit: 'px' }), r('Offset Y', 8, -100, 100, 1, { unit: 'px' }), r('Blur', 12, 0, 100, 1, { unit: 'px' }), r('Opacity', 0.6, 0, 1, 0.01)], colors: [c('Colour', '#000000')] },
    // --- Blur ------------------------------------------------------------------------------------
    blur: { family: 'blur', name: 'Blur', desc: 'Soften the whole source.', params: [s('Type', 0, ['Gaussian', 'Box']), r('Radius', 8, 0, 100, 0.5, { unit: 'px' })] },
    tiltshift: { family: 'blur', name: 'Tilt-shift', desc: 'Sharp band across the middle, blurred above and below: the miniature look.', params: [r('Focus position', 0.5, 0, 1, 0.01), r('Sharp band', 0.2, 0, 1, 0.01), r('Blur', 10, 0, 60, 0.5, { unit: 'px' }), r('Fade', 0.25, 0.01, 1, 0.01)] },
    motion: { family: 'blur', name: 'Motion blur', desc: 'Directional streaks.', params: [r('Angle', 0, 0, 360, 1, { unit: '°' }), r('Length', 20, 0, 200, 1, { unit: 'px' })] },
    zoomblur: { family: 'blur', name: 'Zoom blur', desc: 'Streaks rushing out from a point.', params: [r('Centre X', 0.5, 0, 1, 0.01), r('Centre Y', 0.5, 0, 1, 0.01), r('Amount', 0.2, 0, 1, 0.01)] },
    pixelate: { family: 'blur', name: 'Pixelate', desc: 'Big blocks: squares, hexagons, triangles or dots. Handy for hiding things on screen.', params: [s('Shape', 0, ['Squares', 'Hexagons', 'Triangles', 'Dots']), r('Size', 16, 2, 200, 1, { unit: 'px' })] },
    // --- Retro -----------------------------------------------------------------------------------
    crt: { family: 'retro', name: 'CRT', desc: 'Curved old-TV screen with scanlines and phosphor mask.', params: [r('Curvature', 0.3, 0, 1, 0.01), r('Scanlines', 0.5, 0, 1, 0.01), r('Shadow mask', 0.3, 0, 1, 0.01), r('Vignette', 0.4, 0, 1, 0.01), r('Brightness', 1.2, 0.5, 2, 0.01)] },
    vhs: { family: 'retro', name: 'VHS', desc: 'Tape noise, tracking wobble and colour smear.', params: [r('Noise', 0.3, 0, 1, 0.01), r('Tracking', 0.3, 0, 1, 0.01), r('Colour shift', 3, 0, 20, 0.5, { unit: 'px' }), r('Speed', 1, 0, 5, 0.1)] },
    matrix: { family: 'retro', name: 'Matrix rain', desc: 'Falling green glyphs, mixed with (or replacing) the picture.', params: [r('Column width', 14, 6, 60, 1, { unit: 'px' }), r('Speed', 1, 0.1, 5, 0.1), r('Mix with picture', 0.5, 0, 1, 0.01)], colors: [c('Colour', '#33ff66')] },
    posterize: { family: 'retro', name: 'Posterize', desc: 'Fewer colour levels, like a poster print.', params: [r('Levels', 5, 2, 32, 1)] },
    dither: { family: 'retro', name: 'Dither', desc: 'Few colours with a checker pattern, like old computers.', params: [r('Levels', 4, 2, 16, 1), r('Pixel size', 2, 1, 16, 1, { unit: 'px' })] },
    ntsc: { family: 'retro', name: 'NTSC bleed', desc: 'Colour smears sideways, like composite video.', params: [r('Bleed', 4, 0, 30, 0.5, { unit: 'px' })] },
    interlace: { family: 'retro', name: 'Interlace', desc: 'Every other line jitters: old broadcast TV.', params: [r('Amount', 2, 0, 20, 0.5, { unit: 'px' }), r('Speed', 1, 0, 5, 0.1)] },
    // --- Noise -----------------------------------------------------------------------------------
    displace: { family: 'noise', name: 'Noise displace', desc: 'Moves pixels around with smooth noise: heat haze, dream wobble.', params: [r('Amount', 6, 0, 80, 0.5, { unit: 'px' }), r('Scale', 60, 4, 600, 1, { unit: 'px' }), r('Speed', 0.5, 0, 5, 0.05), r('Detail', 3, 1, 6, 1)] },
    // --- Generators (the Gradient and Noise sources; not offered in the Add effect menu) ----------
    gradient: {
      family: 'gradient', name: 'Gradient', generator: true, desc: 'A linear, radial or conic gradient with up to four colours.',
      params: [s('Kind', 0, ['Linear', 'Radial', 'Conic']), r('Angle', 90, 0, 360, 1, { unit: '°' }), r('Spin', 0, -180, 180, 1, { unit: '°/s' }), r('Colours', 2, 2, 4, 1),
        r('Stop 1', 0, 0, 1, 0.01), r('Stop 2', 1, 0, 1, 0.01), r('Stop 3', 1, 0, 1, 0.01, { when: (p) => p[3] >= 3 }), r('Stop 4', 1, 0, 1, 0.01, { when: (p) => p[3] >= 4 })],
      colors: [c('Colour 1', '#4f8dff'), c('Colour 2', '#c86bff'), c('Colour 3', '#ff5c8a'), c('Colour 4', '#ffb020')],
      colorCount: (p) => p[3],
    },
    noise: {
      family: 'noise', name: 'Noise', generator: true, desc: 'Moving clouds, ridges, cells or turbulence: backgrounds, fog, smoke.',
      params: [s('Kind', 0, ['Clouds', 'Ridged', 'Cells', 'Turbulence']), r('Scale', 200, 10, 2000, 1, { unit: 'px' }), r('Detail', 4, 1, 6, 1), r('Speed', 0.2, 0, 3, 0.01), r('Contrast', 1, 0.2, 3, 0.01)],
      colors: [c('Dark', '#0d0f13'), c('Light', '#4f8dff')],
    },
  };

  /** Order and grouping of the Add effect menu. */
  const MENU = [
    ['Colour', ['color', 'lut']],
    ['Keying', ['chromakey', 'bgremove']],
    ['Masks', ['mask']],
    ['Stroke, glow & shadow', ['stroke', 'glow', 'shadow']],
    ['Blur & pixelate', ['blur', 'tiltshift', 'motion', 'zoomblur', 'pixelate']],
    ['Shader effects', ['rainbow', 'wobble', 'scanlines', 'chroma', 'glitch', 'kaleido', 'swirl', 'ripple', 'neon', 'invert', 'sepia', 'thermal', 'nightvision', 'vignette', 'fisheye', 'shake', 'custom']],
    ['Retro', ['crt', 'vhs', 'matrix', 'posterize', 'dither', 'ntsc', 'interlace']],
    ['Noise', ['displace']],
  ];

  /** Masks' "colour-correct inside" sliders (`fx.adjust`). */
  const ADJUST = [r('Brightness', 0, -1, 1, 0.01), r('Contrast', 1, 0, 2, 0.01), r('Saturation', 1, 0, 2, 0.01), r('Hue', 0, -180, 180, 1, { unit: '°' })];

  /** A new effect of this kind with every setting at its default. */
  function make(kind) {
    const def = EFFECTS[kind];
    if (!def) throw new Error(`Unknown effect ${kind}`);
    const fx = { kind, enabled: true, p: def.params.map((x) => x.def), c: (def.colors || []).map((x) => x.def) };
    if (def.code) fx.code = def.code;
    if (def.maskSource) fx.mask = '';
    if (def.adjust) fx.adjust = ADJUST.map((x) => x.def);
    if (def.lutFile) fx.file = '';
    return fx;
  }

  const isOn = (features, family) => !family || !features || features[family] !== false;

  /** Hex colour (#rgb / #rrggbb / #rrggbbaa) for the engine. */
  const hex = (v, fallback = '#ffffff') => (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v || '') ? v : fallback);

  /**
   * What the engine gets for an item's effects: switched-off families left out entirely (their
   * shaders are never built), every value clamped to its range, missing values filled in.
   */
  function forEngine(effects, features) {
    const out = [];
    for (const fx of effects || []) {
      const def = EFFECTS[fx?.kind];
      if (!def || !fx.enabled || !isOn(features, def.family)) continue;
      const p = def.params.map((d, i) => {
        const v = Number(fx.p?.[i]);
        if (!Number.isFinite(v)) return d.def;
        if (d.type === 'range') return Math.min(d.max, Math.max(d.min, v));
        if (d.type === 'select') return Math.min(d.options.length - 1, Math.max(0, Math.round(v)));
        return v ? 1 : 0;
      });
      const c = (def.colors || []).map((d, i) => hex(fx.c?.[i], d.def));
      const e = { kind: fx.kind, p, c };
      if (def.adjust) {
        const a = ADJUST.map((d, i) => {
          const v = Number(fx.adjust?.[i]);
          return Number.isFinite(v) ? Math.min(d.max, Math.max(d.min, v)) : d.def;
        });
        e.adjust = a; // brightness, contrast, saturation, hue° (the engine turns them into the shader's form)
        e.c = [];
      }
      if (def.maskSource) e.mask = String(fx.mask || '');
      if (fx.kind === 'custom') e.code = String(fx.code || '').slice(0, 20000);
      if (def.lutFile) {
        // No file yet: nothing to do.
        if (!fx.file) continue;
        e.file = String(fx.file).slice(0, 1000);
      }
      out.push(e);
    }
    return out;
  }

  /** Which families an item's effects use (to warn when one is switched off). */
  const familiesUsed = (effects) => [...new Set((effects || []).map((fx) => EFFECTS[fx.kind]?.family).filter(Boolean))];

  const api = { EFFECTS, FAMILIES, MENU, ADJUST, make, forEngine, isOn, familiesUsed };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EffectsCatalog = api;
})(typeof window !== 'undefined' ? window : globalThis);
