// Metrr multiview (0.20): Preview and Program on top, every scene below, live. Used in the main
// window (click a scene to switch) and in the Multiview projector (look only).
// The engine sends every scene in one grid picture (frame.multiview); this cuts it into tiles.
(function (root) {
  'use strict';

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /**
   * @param host           element to fill
   * @param o.interactive  scenes can be clicked
   * @param o.onPick(id)   click on a scene
   * @param o.onTake(id)   double-click on a scene
   */
  function createMultiview(host, o = {}) {
    const box = el('div', 'mv');
    const top = el('div', 'mv-top');
    const big = (kind) => {
      const pane = el('div', `mv-big mv-${kind}`);
      const canvas = el('canvas');
      canvas.width = 16;
      canvas.height = 9;
      const label = el('div', 'mv-label');
      const tag = el('span', 'mv-tag', kind === 'program' ? 'Program' : 'Preview');
      const name = el('span', 'mv-name');
      label.append(tag, name);
      pane.append(canvas, label);
      return { pane, canvas, ctx: canvas.getContext('2d', { alpha: false }), name, pending: null };
    };
    const preview = big('preview');
    const program = big('program');
    top.append(preview.pane, program.pane);
    const grid = el('div', 'mv-grid');
    box.append(top, grid);
    host.append(box);

    const atlas = document.createElement('canvas');
    const actx = atlas.getContext('2d', { alpha: false });
    let state = { scenes: [], program: '', preview: '', studio: false };
    let tiles = new Map(); // id -> { tile, canvas, ctx }
    let gridFrame = null;
    let lastGrid = null;

    function setState(s) {
      state = { ...state, ...s };
      preview.pane.hidden = !state.studio;
      box.classList.toggle('mv-studio', Boolean(state.studio));
      const name = (id) => (state.scenes.find((x) => x.id === id) || {}).name || '';
      program.name.textContent = name(state.program);
      preview.name.textContent = name(state.preview);
      // Rebuild the tiles only when the list of scenes changes.
      const key = state.scenes.map((x) => `${x.id}:${x.name}`).join('|');
      if (key !== grid.dataset.key) {
        grid.dataset.key = key;
        grid.innerHTML = '';
        const next = new Map();
        state.scenes.forEach((sc, i) => {
          const tile = el('div', 'mv-tile');
          tile.dataset.id = sc.id;
          const canvas = el('canvas');
          canvas.width = 16;
          canvas.height = 9;
          const label = el('div', 'mv-label');
          if (i < 9 && o.interactive) label.append(el('span', 'mv-key', String(i + 1)));
          label.append(el('span', 'mv-name', sc.name));
          tile.append(canvas, label);
          if (o.interactive) {
            tile.title = state.studio ? 'Click: edit in Preview · Double-click: send to Program' : 'Click: go live with this scene';
            tile.addEventListener('click', () => o.onPick && o.onPick(sc.id));
            tile.addEventListener('dblclick', () => o.onTake && o.onTake(sc.id));
          }
          grid.append(tile);
          next.set(sc.id, { tile, canvas, ctx: canvas.getContext('2d', { alpha: false }) });
        });
        tiles = next;
        if (lastGrid) gridFrame = lastGrid; // repaint into the new tiles
      }
      const n = Math.max(1, state.scenes.length);
      const cols = n <= 4 ? n : n <= 6 ? 3 : n <= 8 ? 4 : n <= 12 ? 4 : n <= 15 ? 5 : 6;
      grid.style.setProperty('--mv-cols', String(cols));
      for (const [id, t] of tiles) {
        t.tile.classList.toggle('live', id === state.program);
        t.tile.classList.toggle('next', state.studio && id === state.preview && id !== state.program);
        if (o.interactive) t.tile.title = state.studio ? 'Click: edit in Preview · Double-click: send to Program' : 'Click: go live with this scene';
      }
    }

    /** Any preview frame from the engine. */
    function frame(f) {
      if (!f || f.vertical) return;
      if (f.multiview) {
        gridFrame = f;
        lastGrid = f;
      } else if (f.studio) {
        if (state.studio) preview.pending = f;
      } else {
        program.pending = f;
      }
    }

    function paintBig(b) {
      const f = b.pending;
      if (!f) return;
      b.pending = null;
      if (b.canvas.width !== f.width || b.canvas.height !== f.height) {
        b.canvas.width = f.width;
        b.canvas.height = f.height;
      }
      b.ctx.putImageData(new ImageData(new Uint8ClampedArray(f.data.buffer, f.data.byteOffset, f.data.byteLength), f.width, f.height), 0, 0);
    }
    function paintGrid() {
      const f = gridFrame;
      if (!f) return;
      gridFrame = null;
      if (atlas.width !== f.width || atlas.height !== f.height) {
        atlas.width = f.width;
        atlas.height = f.height;
      }
      actx.putImageData(new ImageData(new Uint8ClampedArray(f.data.buffer, f.data.byteOffset, f.data.byteLength), f.width, f.height), 0, 0);
      (f.scenes || []).forEach((id, i) => {
        const t = tiles.get(id);
        if (!t) return;
        if (t.canvas.width !== f.cellWidth || t.canvas.height !== f.cellHeight) {
          t.canvas.width = f.cellWidth;
          t.canvas.height = f.cellHeight;
        }
        const x = (i % f.cols) * f.cellWidth;
        const y = Math.floor(i / f.cols) * f.cellHeight;
        t.ctx.drawImage(atlas, x, y, f.cellWidth, f.cellHeight, 0, 0, f.cellWidth, f.cellHeight);
      });
    }
    let running = true;
    function loop() {
      if (!running) return;
      paintBig(program);
      if (state.studio) paintBig(preview);
      paintGrid();
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    return {
      el: box,
      setState,
      frame,
      destroy() {
        running = false;
        box.remove();
      },
    };
  }

  /** Cell width the engine should draw scenes at, for this many scenes. */
  function cellWidthFor(n) {
    return n <= 4 ? 480 : n <= 12 ? 384 : 320;
  }

  root.MetrrMultiview = { createMultiview, cellWidthFor };
})(this);
