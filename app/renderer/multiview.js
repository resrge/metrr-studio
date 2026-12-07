'use strict';
/* global state, $, studioOn, currentScene, programScene, goToScene, switchScene, sendToProgram, pushScene */
// Metrr 0.20 Multiview: every scene at once in the main window (click to switch), and the
// Multiview projector. The engine draws the scenes small only while one of these is showing.
(() => {
  const MV = window.MetrrMultiview;
  const btn = $('multiviewBtn');
  const wrap = $('stageWrap');
  let view = null;
  let projectors = 0;
  let fps = 10;
  try { fps = Number(localStorage.getItem('metrr:mvfps')) || 10; } catch { /* fine */ }

  const shownScenes = () => (state.collection ? state.collection.scenes.slice(0, 24).map((s) => ({ id: s.id, name: s.name })) : []);
  function mvState() {
    if (!state.collection) return { scenes: [], program: '', preview: '', studio: false };
    return { scenes: shownScenes(), program: programScene().id, preview: currentScene().id, studio: studioOn() };
  }

  /** What renderer.js sends the engine. */
  window.multiviewForEngine = () => ({
    enabled: Boolean(view) || projectors > 0,
    cellWidth: MV.cellWidthFor(Math.min(24, state.collection ? state.collection.scenes.length : 1)),
    fps,
  });

  /** After every change: names, which scene is live, Studio Mode. */
  let lastSent = '';
  window.syncMultiview = () => {
    const s = mvState();
    if (view) view.setState(s);
    const key = JSON.stringify(s);
    if (projectors > 0 && key !== lastSent) {
      lastSent = key;
      window.studio.multiviewState(s);
    }
  };

  function pick(id) {
    if (studioOn()) switchScene(id);
    else goToScene(id);
  }
  function take(id) {
    if (!studioOn()) return; // a click already switched
    switchScene(id);
    requestAnimationFrame(() => sendToProgram(false));
  }

  function setOn(on) {
    if (Boolean(view) === on) return;
    if (on) {
      const host = document.createElement('div');
      host.className = 'mv-host';
      wrap.prepend(host);
      view = MV.createMultiview(host, { interactive: true, onPick: pick, onTake: take });
      const bar = document.createElement('div');
      bar.className = 'mv-bar';
      const rate = document.createElement('select');
      rate.title = 'How often the scene pictures update';
      for (const v of [5, 10, 15, 30]) {
        const op = document.createElement('option');
        op.value = String(v);
        op.textContent = `Scenes: ${v} fps`;
        op.selected = v === fps;
        rate.append(op);
      }
      rate.addEventListener('change', () => {
        fps = Number(rate.value) || 10;
        try { localStorage.setItem('metrr:mvfps', String(fps)); } catch { /* fine */ }
        pushScene();
      });
      const close = document.createElement('button');
      close.className = 'btn small';
      close.textContent = 'Back to the editor';
      close.addEventListener('click', () => setOn(false));
      bar.append(rate, close);
      view.el.prepend(bar);
      view.host = host;
      wrap.classList.add('mv-on');
      view.setState(mvState());
    } else {
      view.destroy();
      view.host.remove();
      view = null;
      wrap.classList.remove('mv-on');
    }
    btn.classList.toggle('on', on);
    try { localStorage.setItem('metrr:mv', on ? '1' : '0'); } catch { /* fine */ }
    pushScene();
    window.dispatchEvent(new Event('resize'));
  }
  window.setMultiview = setOn;
  btn.addEventListener('click', () => setOn(!view));

  window.studio.onPreviewFrame((f) => {
    if (view) view.frame(f);
  });
  window.studio.onMultiviewProjectors((n) => {
    projectors = n;
    lastSent = '';
    window.syncMultiview();
    pushScene();
  });

  window.addEventListener('keydown', (e) => {
    const typing = e.target.closest && e.target.closest('input, textarea, select, [contenteditable]');
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm' && !typing) {
      e.preventDefault();
      setOn(!view);
      return;
    }
    if (!view || typing || e.ctrlKey || e.altKey || e.metaKey) return;
    if (/^[1-9]$/.test(e.key)) {
      const sc = shownScenes()[Number(e.key) - 1];
      if (sc) {
        e.preventDefault();
        e.stopPropagation();
        pick(sc.id);
      }
    } else if (e.key === 'Escape') {
      setOn(false);
    }
  }, true);

  try { if (localStorage.getItem('metrr:mv') === '1') setTimeout(() => setOn(true), 0); } catch { /* fine */ }
})();
