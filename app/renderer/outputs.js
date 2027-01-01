'use strict';
/* global state, $, showMessage, cleanError, baseName, accelFromEvent, keyLabel, renderControls, syncHotkeys */
// Metrr 0.18: the replay buffer (Replay / Save buttons, Settings → Output) and multistream
// (Settings → Multistream: more places to go live at the same time as the main stream).

(() => {
  // ===========================================================================
  // Replay buffer
  // ===========================================================================
  const toggle = $('replayToggle');
  const saveBtn = $('replaySave');
  let replayState = 'off'; // off | starting | on
  let saving = false;

  function draw() {
    toggle.classList.toggle('active', replayState === 'on');
    toggle.disabled = !state.ready || replayState === 'starting';
    toggle.textContent = replayState === 'on' ? 'Replay on' : 'Replay';
    toggle.title = replayState === 'on' ? `Keeping the last ${state.settings?.replay?.seconds || 120} s. Click to stop.` : 'Keep the last minutes on disk, ready to save as a clip';
    saveBtn.hidden = replayState !== 'on';
    saveBtn.disabled = saving;
  }

  toggle.addEventListener('click', async () => {
    try {
      if (replayState === 'on') {
        replayState = 'off';
        await window.studio.replayStop();
      } else {
        replayState = 'starting';
        draw();
        await window.studio.replayStart();
        replayState = 'on';
      }
    } catch (err) {
      replayState = 'off';
      showMessage(`Replay buffer: ${cleanError(err)}`, 'error');
    }
    draw();
  });

  // The stream comes first (0.24): main stopped the buffer's separate sources, or the buffer, because
  // the stream's encoder was flat out.
  window.studio.onEncoderGuard?.((g) => {
    if (g.action === 'stop-replay') {
      replayState = 'off';
      draw();
    }
    showMessage(g.message, 'error');
  });

  /** Save Clip (button, hotkey, Stream Deck, remote API): the last seconds as an editable clip
   *  folder that Metrr Cut picks up. Resolves with the clip's video file. */
  window.saveReplay = async (source = 'app') => {
    if (saving) return null;
    if (replayState !== 'on') {
      showMessage('Replay buffer is off. Turn it on with the Replay button (or Settings → Output → Replay buffer).', 'error');
      throw new Error('Replay buffer is off');
    }
    saving = true;
    draw();
    try {
      const { file, folder, cutline, twitch, notes } = await window.studio.replaySave(source);
      state.lastFile = file;
      renderControls();
      const extra = [];
      if (twitch?.markerId) extra.push('Twitch marker added');
      if (twitch?.clipUrl) extra.push('Twitch clip made');
      if (cutline === 'opened') extra.push('opening in Metrr Cut');
      showMessage(`Clip saved: ${baseName(folder)}${extra.length ? ` (${extra.join(', ')})` : ''}`, 'ok');
      // Twitch said no (offline, not signed in…): the clip itself is saved; say why once.
      const why = [twitch?.markerError && `Twitch marker: ${twitch.markerError}`, twitch?.clipError && `Twitch clip: ${twitch.clipError}`, cutline && cutline !== 'opened' && cutline, ...(notes || [])].filter(Boolean);
      if (why.length) showMessage(why.join(' · '));
      return file;
    } catch (err) {
      showMessage(`Couldn't save the clip: ${cleanError(err)}`, 'error');
      throw err;
    } finally {
      saving = false;
      draw();
    }
  };
  // Clips saved from a Stream Deck or the remote API: say so here too.
  window.studio.onClipSaved?.((clip) => {
    if (!saving && (clip.source === 'deck' || clip.source === 'api')) showMessage(`Clip saved: ${baseName(clip.folder)}`, 'ok');
  });
  saveBtn.addEventListener('click', () => window.saveReplay().catch(() => {}));

  // the engine's view (it may have stopped on its own, or been started by Go Live)
  // --- Virtual camera ---------------------------------------------------------
  const vcamBtn = $('vcamToggle');
  let vcamState = 'off'; // off | starting | on
  let vcamError = '';
  function drawVcam() {
    vcamBtn.classList.toggle('on', vcamState === 'on');
    vcamBtn.disabled = vcamState === 'starting' || !state.ready;
    vcamBtn.textContent = vcamState === 'starting' ? 'Starting…' : 'VirtualCam';
  }
  async function offerInstall(msg) {
    if (!confirm(`${msg}\n\nRegister the virtual camera now? Windows will ask for permission.`)) return;
    try {
      const r = await window.studio.virtualCamInstall();
      showMessage(r.userFolder ? 'Registered. Note: Windows’ camera service can’t read files in your user folder, so a build run from there may not show the camera. The installed Metrr works.' : 'Virtual camera installed. Turn it on again.', r.userFolder ? 'error' : 'ok');
    } catch (err) {
      showMessage(cleanError(err), 'error');
    }
  }
  vcamBtn.addEventListener('click', async () => {
    try {
      if (vcamState === 'on') {
        await window.studio.virtualCamStop();
        vcamState = 'off';
        showMessage('Virtual camera off');
      } else {
        vcamState = 'starting';
        vcamError = '';
        drawVcam();
        await window.studio.virtualCamStart();
      }
    } catch (err) {
      vcamState = 'off';
      showMessage(cleanError(err), 'error');
    }
    drawVcam();
  });
  setInterval(drawVcam, 2000);

  window.onOutputsStatus = (s) => {
    const vc = (s.outputs || []).find((o) => o.id === 'virtualcam');
    const vnow = vc && !['stopped', 'error'].includes(vc.state) ? (vc.state === 'starting' ? 'starting' : 'on') : vcamState === 'starting' && !vc ? 'starting' : 'off';
    if (vc?.state === 'error' && vc.error && vc.error !== vcamError) {
      vcamError = vc.error;
      if (/isn.t installed/i.test(vc.error)) offerInstall(vc.error);
      else showMessage(`Virtual camera: ${vc.error}`, 'error');
    }
    if (vnow !== vcamState) {
      if (vnow === 'on' && vcamState === 'starting') showMessage('Virtual camera on: pick “Metrr Virtual Camera” in your video app');
      vcamState = vnow;
      drawVcam();
    }
    const r = (s.outputs || []).find((o) => o.id === 'replay');
    const now = r && !['stopped', 'error'].includes(r.state) ? 'on' : replayState === 'starting' ? 'starting' : 'off';
    if (r?.state === 'error' && replayState === 'on') showMessage(`Replay buffer stopped: ${r.error || 'encoder error'}`, 'error');
    if (now !== replayState) {
      replayState = now;
      draw();
    }
    renderDestStatus(s);
  };
  draw();
  setInterval(draw, 2000); // picks up state.ready

  // --- Settings → Output ------------------------------------------------------
  let replayKey = '';
  let cutlinePath = '';
  window.fillReplaySettings = (s) => {
    const r = s.replay || {};
    $('sReplaySeconds').value = String(r.seconds || 120);
    if (!$('sReplaySeconds').value) $('sReplaySeconds').value = '120';
    $('sReplayQuality').value = r.quality === 'stream' ? 'stream' : 'high';
    $('sClipSeconds').value = String(r.clipSeconds || 30);
    if (!$('sClipSeconds').value) $('sClipSeconds').value = '30';
    $('sClipAfter').value = String(r.clipAfter || 0);
    if (!$('sClipAfter').value) $('sClipAfter').value = '0';
    $('sClipMarker').checked = r.twitchMarker !== false;
    $('sClipTwitch').checked = Boolean(r.twitchClip);
    $('sReplayIsosRec').checked = Boolean(r.isosOnlyWhileRecording);
    const cap = s.captions || {};
    $('sCapOn').checked = Boolean(cap.enabled);
    $('sCapStream').checked = cap.toStream !== false;
    $('sCapSrt').checked = cap.srt !== false;
    $('sCapHidden').value = cap.hidden || '';
    const strips = (state.collection?.audio || []).filter((a) => a.kind === 'input');
    $('sCapStrip').innerHTML = '<option value="">The first microphone</option>' + strips.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name || a.device || 'Input')}</option>`).join('');
    $('sCapStrip').value = strips.some((a) => a.id === cap.strip) ? cap.strip : '';
    captionsStatus();
    window.studio.clipFolder().then((f) => {
      $('sClipsFolder').textContent = f;
      $('sClipsFolder').title = f;
    });
    $('sReplayAuto').checked = Boolean(r.autoStart);
    $('sReplayCutline').checked = Boolean(r.openInCutline);
    replayKey = r.hotkey || '';
    $('sReplayKey').value = replayKey ? keyLabel(replayKey) : '';
    cutlinePath = r.cutlinePath || '';
    $('sCutlinePath').textContent = cutlinePath ? baseName(cutlinePath) : 'Found automatically';
    $('sCutlinePath').title = cutlinePath;
    renderDestinations(s.destinations || []);
  };
  window.replaySettingsPatch = () => ({
    replay: {
      seconds: Number($('sReplaySeconds').value) || 120,
      quality: $('sReplayQuality').value,
      clipSeconds: Number($('sClipSeconds').value) || 30,
      clipAfter: Number($('sClipAfter').value) || 0,
      twitchMarker: $('sClipMarker').checked,
      twitchClip: $('sClipTwitch').checked,
      isosOnlyWhileRecording: $('sReplayIsosRec').checked,
      autoStart: $('sReplayAuto').checked,
      openInCutline: $('sReplayCutline').checked,
      hotkey: replayKey,
      cutlinePath,
    },
    destinations: destinationsPatch(),
    captions: { enabled: $('sCapOn').checked, strip: $('sCapStrip').value, toStream: $('sCapStream').checked, srt: $('sCapSrt').checked, hidden: $('sCapHidden').value },
  });

  // --- Live captions: the speech model is downloaded the first time they're turned on -------------
  async function captionsStatus() {
    const st = await window.studio.captionsStatus();
    $('sCapStatus').textContent = st.ready ? 'Speech model ready.' : st.downloading ? 'Downloading the speech model…' : 'The speech model downloads when you turn captions on (about 120 MB to download, 45 MB kept).';
  }
  $('sCapOn').addEventListener('change', async () => {
    if (!$('sCapOn').checked) return;
    const st = await window.studio.captionsStatus();
    if (st.ready) return;
    $('sCapStatus').textContent = 'Downloading the speech model…';
    try {
      await window.studio.captionsDownload();
      showMessage('Live captions are ready. Add Sources → + → Live captions to show them.', 'ok');
    } catch (err) {
      $('sCapOn').checked = false;
      showMessage(`Couldn't get the captions model: ${cleanError(err)}`, 'error');
    }
    captionsStatus();
  });
  window.studio.onCaptionsProgress((st) => {
    if (st.state === 'downloading') $('sCapStatus').textContent = `Downloading the speech model… ${st.percent != null ? `${st.percent}%` : `${st.mb} MB`}`;
    else if (st.state === 'unpacking') $('sCapStatus').textContent = 'Unpacking the speech model…';
    else if (st.state === 'ready') $('sCapStatus').textContent = 'Speech model ready.';
    else if (st.state === 'error') $('sCapStatus').textContent = st.error;
  });
  window.studio.onCaptionsError((err) => showMessage(err, 'error'));
  $('sReplayKey').addEventListener('keydown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'Delete') {
      replayKey = '';
      $('sReplayKey').value = '';
      return;
    }
    const accel = accelFromEvent(e);
    if (!accel || /^(Shift|Control|Alt|Meta|Ctrl|Super)$/.test(accel.split('+').pop())) return;
    replayKey = accel;
    $('sReplayKey').value = keyLabel(accel);
  });
  $('sClipsChange').addEventListener('click', async () => {
    const f = await window.studio.chooseClipFolder();
    if (f) {
      $('sClipsFolder').textContent = f;
      $('sClipsFolder').title = f;
    }
  });
  $('sClipsShow').addEventListener('click', () => window.studio.showClipFolder());
  $('sCutlineChange').addEventListener('click', async () => {
    const [f] = (await window.studio.pickFiles('cutline', false)) || [];
    if (f) {
      cutlinePath = f;
      $('sCutlinePath').textContent = baseName(f);
      $('sCutlinePath').title = f;
    }
  });
  // re-register the hotkey after Settings are applied
  $('sApply').addEventListener('click', () => setTimeout(() => syncHotkeys(), 600));

  // ===========================================================================
  // Multistream
  // ===========================================================================
  const SERVICES = [
    ['twitch', 'Twitch'],
    ['youtube', 'YouTube'],
    ['kick', 'Kick'],
    ['custom', 'Other (RTMP)'],
  ];
  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else if (k === 'checked') e.checked = Boolean(v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };

  const tab = h('button', { 'data-tab': 'multistream', text: 'Multistream' });
  document.querySelector('#settingsTabs [data-tab="stream"]').after(tab);
  const panel = h('div', { class: 'modal-body', 'data-panel': 'multistream', hidden: true });
  document.querySelector('[data-panel="stream"]').after(panel);
  const list = h('div', { class: 'dest-list' });
  panel.append(
    h('p', { class: 'field-hint', text: 'Go live in more places at once. Every destination that is switched on starts and stops with Go Live, each with its own bitrate. Pick "Vertical canvas" to send the upright canvas (Shorts, TikTok) instead of the main one. Each one is a separate upload, so add up the bitrates and check your upload speed.' }),
    list,
    h('button', { class: 'btn small', text: 'Add a destination', onclick: () => { rows.push(newRow()); drawList(); } }),
  );

  let rows = [];
  const newRow = () => ({ id: Math.random().toString(36).slice(2, 10), name: `Destination ${rows.length + 1}`, service: 'youtube', server: '', key: '', hasKey: false, bitrateKbps: 6000, vertical: false, enabled: true });

  function renderDestinations(dests) {
    rows = dests.map((d) => ({ ...d, key: '' }));
    drawList();
  }

  function drawList() {
    list.innerHTML = '';
    if (!rows.length) list.append(h('p', { class: 'muted', text: 'No extra destinations yet.' }));
    rows.forEach((d, i) => {
      const needsServer = d.service === 'kick' || d.service === 'custom';
      list.append(
        h('div', { class: 'dest' },
          h('div', { class: 'dest-head' },
            h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: d.enabled, onchange: (e) => { d.enabled = e.target.checked; } }), h('input', { type: 'text', class: 'dest-name', value: d.name, oninput: (e) => { d.name = e.target.value; } })),
            h('span', { class: 'dest-state', 'data-dest': d.id }),
            h('button', { class: 'icon-btn tiny', title: 'Remove', text: '×', onclick: () => { rows.splice(i, 1); drawList(); } })),
          h('div', { class: 'field-row' },
            h('label', { class: 'field' }, h('span', { text: 'Service' }), h('select', { onchange: (e) => { d.service = e.target.value; drawList(); } }, ...SERVICES.map(([v, l]) => h('option', { value: v, text: l, selected: d.service === v ? true : null })))),
            h('label', { class: 'field' }, h('span', { text: 'Canvas' }), h('select', { onchange: (e) => { d.vertical = e.target.value === 'v'; } }, h('option', { value: 'm', text: 'Main canvas', selected: !d.vertical ? true : null }), h('option', { value: 'v', text: 'Vertical canvas', selected: d.vertical ? true : null })))),
          needsServer ? h('label', { class: 'field full' }, h('span', { text: d.service === 'kick' ? 'Stream URL (Kick dashboard → Settings → Stream URL & Key)' : 'Server (rtmp:// or rtmps://)' }), h('input', { type: 'text', value: d.server, spellcheck: 'false', placeholder: 'rtmps://…', oninput: (e) => { d.server = e.target.value; } })) : null,
          h('div', { class: 'field-row' },
            h('label', { class: 'field' }, h('span', { text: d.hasKey ? 'Stream key (saved; type to replace)' : 'Stream key' }), h('input', { type: 'password', value: d.key || '', placeholder: d.hasKey ? '••••••••' : 'Paste your stream key', oninput: (e) => { d.key = e.target.value; } })),
            h('label', { class: 'field' }, h('span', { text: 'Bitrate (kbps)' }), h('input', { type: 'number', min: 500, max: 50000, step: 500, value: d.bitrateKbps, oninput: (e) => { d.bitrateKbps = Number(e.target.value) || 6000; } }))),
        ),
      );
    });
  }

  function destinationsPatch() {
    return rows.map((d) => ({ id: d.id, name: d.name, service: d.service, server: d.server, key: d.key || '', bitrateKbps: d.bitrateKbps, vertical: d.vertical, enabled: d.enabled }));
  }

  function renderDestStatus(s) {
    for (const el of panel.querySelectorAll('[data-dest]')) {
      const o = (s.outputs || []).find((x) => x.id === `stream-${el.dataset.dest}`);
      el.textContent = !o || o.state === 'stopped' ? '' : o.state === 'error' || o.error ? `${o.state}: ${o.error || ''}` : o.state;
      el.className = `dest-state ${o ? o.state : ''}`;
    }
  }
})();
