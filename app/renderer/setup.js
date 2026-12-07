'use strict';
/* global state, els, $, showMessage, cleanError, adoptSettings, openSettings, studioOn */
// Metrr 0.19: the setup wizard (with Twitch's upload test), profiles in the top bar, and
// projectors (program / Studio preview / vertical canvas on any monitor, or in a window).

(() => {
  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };
  const apply = (res) => adoptSettings(res, state.settings.canvasWidth, state.settings.canvasHeight);

  // A small popup menu under a button (closes on any outside click or Escape).
  function popup(anchor, build) {
    document.querySelector('.pop-menu')?.remove();
    const menu = h('div', { class: 'pop-menu' });
    build(menu, () => menu.remove());
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth))}px`;
    menu.style.top = `${r.bottom + 6}px`;
    const off = (e) => {
      if (e.type === 'keydown' && e.key !== 'Escape') return;
      if (e.type === 'mousedown' && menu.contains(e.target)) return;
      menu.remove();
      document.removeEventListener('mousedown', off, true);
      document.removeEventListener('keydown', off, true);
    };
    setTimeout(() => {
      document.addEventListener('mousedown', off, true);
      document.addEventListener('keydown', off, true);
    });
    return menu;
  }

  // ===========================================================================
  // Profiles
  // ===========================================================================
  const chip = h('button', { class: 'profile-chip', id: 'profileChip', title: 'Profile: stream and output settings. Switch, or save the current ones as a new profile.' });
  $('chatToggle').before(chip);
  function drawChip() {
    const s = state.settings || {};
    const p = (s.profiles || []).find((x) => x.id === s.activeProfile);
    chip.textContent = '';
    chip.append(h('span', { class: 'muted', text: 'Profile' }), h('b', { text: p ? p.name : 'Default' }), h('span', { class: 'caret', text: '▾' }));
  }
  async function run(fn, ok) {
    try {
      apply(await fn());
      drawChip();
      if (ok) showMessage(ok);
    } catch (err) {
      showMessage(cleanError(err), 'error');
    }
  }
  chip.addEventListener('click', () =>
    popup(chip, (menu, close) => {
      const s = state.settings;
      const live = state.streaming || state.recording;
      for (const p of s.profiles || []) {
        menu.append(h('button', { class: p.id === s.activeProfile ? 'on' : '', disabled: live && p.id !== s.activeProfile ? true : null, title: live ? 'Stop streaming and recording to switch' : '', text: `${p.id === s.activeProfile ? '✓ ' : ''}${p.name}`, onclick: () => { close(); run(() => window.studio.profileSwitch(p.id), `Profile: ${p.name}`); } }));
      }
      menu.append(h('div', { class: 'pop-sep' }));
      const name = h('input', { type: 'text', placeholder: 'New profile name', maxlength: '40' });
      const save = () => { if (name.value.trim()) { close(); run(() => window.studio.profileCreate(name.value), `Saved profile ${name.value.trim()}`); } };
      name.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') save(); });
      menu.append(h('div', { class: 'pop-row' }, name, h('button', { class: 'btn tiny', text: 'Save as new', onclick: save })));
      const active = (s.profiles || []).find((p) => p.id === s.activeProfile);
      const rename = h('input', { type: 'text', value: active?.name || '', maxlength: '40' });
      rename.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { close(); run(() => window.studio.profileRename(s.activeProfile, rename.value)); } });
      menu.append(h('div', { class: 'pop-row' }, rename, h('button', { class: 'btn tiny', text: 'Rename', onclick: () => { close(); run(() => window.studio.profileRename(s.activeProfile, rename.value)); } })));
      if ((s.profiles || []).length > 1) {
        menu.append(h('button', { class: 'danger', disabled: live ? true : null, text: `Delete “${active?.name}”`, onclick: (e) => { const b = e.currentTarget; if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Click again to delete'; return; } close(); run(() => window.studio.profileDelete(s.activeProfile), 'Profile deleted'); } }));
      }
      menu.append(h('p', { class: 'pop-note', text: 'A profile keeps the Stream, Multistream, Output and Video settings (canvas size and fps). Changes save into the profile you’re on.' }));
    }),
  );
  setInterval(drawChip, 1500);

  // ===========================================================================
  // Projectors
  // ===========================================================================
  const projBtn = h('button', { class: 'stage-proj', title: 'Projector: show the program on another monitor (or in a window)', text: '⛶' });
  $('lockPreview').before(projBtn);
  projBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const displays = await window.studio.projectorDisplays();
    popup(projBtn, (menu, close) => {
      const kinds = [['program', 'Program (what viewers see)']];
      if (studioOn && studioOn()) kinds.push(['studio', 'Preview (Studio Mode)']);
      if (state.collection?.vertical?.enabled) kinds.push(['vertical', 'Vertical canvas']);
      kinds.push(['multiview', 'Multiview (every scene)']);
      for (const [kind, label] of kinds) {
        menu.append(h('div', { class: 'pop-head', text: label }));
        for (const d of displays) menu.append(h('button', { text: `Full screen on ${d.label} · ${d.width}×${d.height}`, onclick: () => { close(); window.studio.openProjector(kind, d.id); } }));
        menu.append(h('button', { text: 'In a window', onclick: () => { close(); window.studio.openProjector(kind, null); } }));
      }
      menu.append(h('p', { class: 'pop-note', text: 'Esc or right-click closes a projector; double-click switches full screen. It shows the preview’s resolution (Settings → Video → Preview quality).' }));
    });
  });

  // ===========================================================================
  // Setup wizard
  // ===========================================================================
  const KEY_HELP = {
    twitch: 'Twitch: dashboard.twitch.tv → Settings → Stream → Primary Stream key → Copy.',
    youtube: 'YouTube: studio.youtube.com → Create → Go live → Stream → Stream key → Copy.',
    kick: 'Kick: kick.com/dashboard → Settings → Stream URL & Key. Copy both.',
    custom: 'Your service’s stream server (rtmp:// or rtmps://) and key.',
  };
  const answers = { stream: true, record: true, service: 'twitch', key: '', server: '', uploadKbps: null, tested: false };

  window.openSetupWizard = function openSetupWizard() {
    document.querySelector('.wizard-backdrop')?.remove();
    answers.service = state.settings?.stream?.service || 'twitch';
    const back = h('div', { class: 'wizard-backdrop modal-backdrop' });
    const box = h('div', { class: 'wizard' });
    back.append(box);
    document.body.appendChild(back);
    const close = (done) => {
      back.remove();
      if (done !== false && !state.settings.setupDone) window.studio.updateSettings({ setupDone: true }).then((r) => { state.settings = r.settings; });
    };
    back.addEventListener('keydown', (e) => e.stopPropagation());
    step1();
    // The recommendation needs to know which encoders work here (probed once, can take a moment).
    if (!state.encoders?.length) window.studio.listEncoders().then((list) => { state.encoders = list; }).catch(() => {});

    function frame(title, sub, body, buttons) {
      box.innerHTML = '';
      box.append(h('div', { class: 'wiz-head' }, h('h2', { text: title }), h('button', { class: 'icon-btn tiny', title: 'Close', text: '×', onclick: () => close() })), sub ? h('p', { class: 'wiz-sub', text: sub }) : null, h('div', { class: 'wiz-body' }, body), h('div', { class: 'wiz-foot' }, buttons));
    }
    function choice(label, desc, on, onclick) {
      return h('button', { class: `wiz-choice${on ? ' on' : ''}`, onclick }, h('b', { text: label }), h('span', { text: desc }));
    }

    function step1() {
      const svc = h('select', { class: 'wiz-select', onchange: (e) => { answers.service = e.target.value; } }, ...[['twitch', 'Twitch'], ['youtube', 'YouTube'], ['kick', 'Kick'], ['custom', 'Something else (RTMP)']].map(([v, l]) => h('option', { value: v, text: l, selected: answers.service === v ? true : null })));
      const pick = (s, r) => { answers.stream = s; answers.record = r; step1(); };
      frame('Welcome to Metrr Studio', 'A few questions, a quick upload test, and Metrr picks settings that work on this PC. You can change any of it later.', [
        h('div', { class: 'wiz-choices' },
          choice('Stream and record', 'Go live, and keep a copy', answers.stream && answers.record, () => pick(true, true)),
          choice('Just stream', 'Go live', answers.stream && !answers.record, () => pick(true, false)),
          choice('Just record', 'Videos for editing or uploading', !answers.stream && answers.record, () => pick(false, true))),
        answers.stream ? h('label', { class: 'field' }, h('span', { text: 'Where do you stream?' }), svc) : null,
      ], [h('button', { class: 'btn', text: 'Skip', onclick: () => close() }), h('button', { class: 'btn primary', text: 'Next', onclick: () => (answers.stream ? step2() : step3()) })]);
    }

    function step2() {
      const key = h('input', { type: 'password', class: 'wiz-input', placeholder: state.settings?.stream?.service === answers.service ? 'Leave empty to keep the saved key' : 'Paste your stream key', value: answers.key, oninput: (e) => { answers.key = e.target.value; } });
      const server = h('input', { type: 'text', class: 'wiz-input', placeholder: 'rtmps://…', value: answers.server, oninput: (e) => { answers.server = e.target.value; } });
      const result = h('div', { class: 'wiz-result' });
      const upload = h('input', { type: 'number', class: 'wiz-input small', min: '1', max: '1000', step: '0.5', placeholder: 'Mbps', value: answers.uploadKbps && !answers.tested ? answers.uploadKbps / 1000 : '', oninput: (e) => { answers.uploadKbps = Number(e.target.value) > 0 ? Number(e.target.value) * 1000 : null; answers.tested = false; } });
      const testBtn = h('button', { class: 'btn', text: 'Test my upload (15 s)' });
      if (answers.tested && answers.uploadKbps) result.textContent = `Measured: ${(answers.uploadKbps / 1000).toFixed(1)} Mbps or more.`;
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        result.className = 'wiz-result busy';
        result.textContent = 'Sending a test stream to Twitch (nobody can see it)…';
        try {
          const r = await window.studio.bandwidthTest(answers.key);
          answers.uploadKbps = r.kbps;
          answers.tested = true;
          result.className = 'wiz-result ok';
          result.textContent = r.limited ? `Your upload managed about ${(r.kbps / 1000).toFixed(1)} Mbps.` : `At least ${(r.kbps / 1000).toFixed(1)} Mbps up: plenty for streaming.`;
        } catch (err) {
          result.className = 'wiz-result bad';
          result.textContent = cleanError(err);
        } finally {
          testBtn.disabled = false;
        }
      });
      const isTwitch = answers.service === 'twitch';
      frame('Your stream key', KEY_HELP[answers.service], [
        h('label', { class: 'field' }, h('span', { text: 'Stream key (kept encrypted on this PC)' }), key),
        answers.service === 'kick' || answers.service === 'custom' ? h('label', { class: 'field' }, h('span', { text: 'Stream URL / server' }), server) : null,
        h('div', { class: 'wiz-upload' },
          h('b', { text: 'Upload speed' }),
          isTwitch ? h('div', { class: 'row' }, testBtn, h('span', { class: 'muted', text: 'or type it:' }), upload) : h('div', { class: 'row' }, h('span', { class: 'muted', text: 'From a speed test (e.g. speedtest.net), your upload in Mbps:' }), upload),
          result),
      ], [h('button', { class: 'btn', text: 'Back', onclick: step1 }), h('button', { class: 'btn primary', text: 'Next', onclick: step3 })]);
    }

    function step3() {
      const rec = window.MetrrSetup.recommend({ stream: answers.stream, record: answers.record, service: answers.service, uploadKbps: answers.uploadKbps, encoders: state.encoders || [] });
      const p = rec.patch;
      const rows = [
        ['Encoder', rec.encoderName],
        ['Canvas', `${p.canvasWidth}×${p.canvasHeight} at ${p.fps} fps`],
        answers.stream ? ['Stream', `${p.streamBitrateKbps.toLocaleString()} kbps to ${{ twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' }[answers.service] || 'your server'}`] : null,
        answers.record ? ['Recordings', `${p.recordCodec === 'hevc' ? 'HEVC' : 'H.264'} · ${(p.bitrateKbps / 1000).toFixed(0)} Mbps · MKV`] : null,
      ].filter(Boolean);
      frame('Your settings', 'Here’s what fits this PC and your connection.', [
        h('div', { class: 'wiz-table' }, ...rows.map(([k, v]) => h('div', { class: 'wiz-row' }, h('span', { text: k }), h('b', { text: v })))),
        h('ul', { class: 'wiz-why' }, ...rec.why.map((w) => h('li', { text: w }))),
        h('p', { class: 'muted small', text: 'Changing the canvas size keeps your scenes looking the same: everything is scaled to fit.' }),
      ], [h('button', { class: 'btn', text: 'Back', onclick: () => (answers.stream ? step2() : step1()) }), h('button', { class: 'btn primary', text: 'Use these settings', onclick: async (e) => {
        e.currentTarget.disabled = true;
        const patch = { ...p };
        if (answers.stream) patch.stream = { service: answers.service, server: answers.server.trim() || (state.settings.stream?.server || ''), key: answers.key };
        try {
          const oldW = state.settings.canvasWidth;
          const oldH = state.settings.canvasHeight;
          const res = await window.studio.updateSettings(patch);
          adoptSettings(res, oldW, oldH);
          close(false);
          showMessage('Settings saved. You’re ready to go.');
        } catch (err) {
          showMessage(cleanError(err), 'error');
          e.currentTarget.disabled = false;
        }
      } })]);
    }
  };

  // A way back in: Settings → Stream, and Help.
  const streamPanel = document.querySelector('[data-panel="stream"]');
  if (streamPanel) streamPanel.prepend(h('div', { class: 'wiz-link' }, h('span', { class: 'muted', text: 'Not sure what to pick?' }), h('button', { class: 'btn small', text: 'Run the setup wizard', onclick: () => { els.settingsModal.hidden = true; window.openSetupWizard(); } })));
  // First start: once the engine has said what encoders this PC has.
  const first = setInterval(() => {
    if (!state.settings || !state.ready) return;
    clearInterval(first);
    drawChip();
    if (!state.settings.setupDone) window.openSetupWizard();
  }, 500);
})();
