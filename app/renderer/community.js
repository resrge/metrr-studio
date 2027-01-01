'use strict';
/* global state, els, $, changed, selectedItem, showMessage, cleanError, baseName, openSettings, selectTab, COMMUNITY_KINDS */
// Metrr 0.17 community UI: the Chat / Events side panel, Settings → Alerts, and the Properties of
// the Chat box, Alerts, Goal bar and Subathon timer sources. Data comes from main (community.js).

(() => {
  const S = window.studio.community;
  const C = window.MetrrChat;
  const R = window.MetrrChatRender;
  const com = {
    status: {},
    emotes: {},
    badges: { global: {}, channel: {} },
    users: {},
    pronouns: {},
    events: [],
    showing: null,
  };

  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else if (k === 'checked') e.checked = Boolean(v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };

  // ===========================================================================
  // Side panel
  // ===========================================================================
  const toggle = h('button', { class: 'chat-chip', id: 'chatToggle', title: 'Chat and events (Ctrl+Shift+C)' }, h('span', { class: 'chat-dot' }), 'Chat');
  $('engineTag').before(toggle);

  const side = h('aside', { class: 'side', id: 'sidePanel', hidden: true });
  const tabChat = h('button', { class: 'on', text: 'Chat' });
  const tabEvents = h('button', { text: 'Events' });
  const sideState = h('span', { class: 'side-state' });
  const head = h('div', { class: 'side-head' }, tabChat, tabEvents, sideState, h('button', { class: 'icon-btn tiny', title: 'Close', onclick: () => showSide(false) }, '×'));
  const banner = h('div', { class: 'side-banner', hidden: true });
  const popBtn = h('button', { class: 'icon-btn tiny', title: 'Pop out chat into its own window', text: '⧉', onclick: () => S.popOut().catch((err) => showMessage(cleanError(err), 'error')) });
  const view = window.MetrrChatView.createChatView({ S, notify: (t, kind) => showMessage(t, kind), storeKey: 'metrr:panel', multi: false, extraTools: [popBtn] });
  const chatBody = h('div', { class: 'side-body' }, banner, view.el);
  const evTools = h('div', { class: 'ev-tools' });
  const evList = h('div', { class: 'ev-list' });
  const eventsBody = h('div', { class: 'side-body', hidden: true }, evTools, evList);
  side.append(head, chatBody, eventsBody);
  $('stageWrap').appendChild(side);

  function showSide(on) {
    side.hidden = !on;
    toggle.classList.toggle('on', on);
    try { localStorage.setItem('metrr:side', on ? '1' : '0'); } catch { /* fine */ }
    if (on) view.scrollToEnd();
    window.dispatchEvent(new Event('resize')); // the preview re-fits around the panel
  }
  toggle.addEventListener('click', () => showSide(side.hidden));
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      showSide(side.hidden);
    }
  });
  function showTab(which) {
    tabChat.classList.toggle('on', which === 'chat');
    tabEvents.classList.toggle('on', which === 'events');
    chatBody.hidden = which !== 'chat';
    eventsBody.hidden = which !== 'events';
    if (which === 'chat') view.scrollToEnd();
  }
  tabChat.addEventListener('click', () => showTab('chat'));
  tabEvents.addEventListener('click', () => showTab('events'));
  try { if (localStorage.getItem('metrr:side') === '1') showSide(true); } catch { /* fine */ }

  // --- the banner: what's missing --------------------------------------------
  function renderBanner() {
    const st = com.status;
    const k = st.kick || {};
    banner.innerHTML = '';
    const parts = [];
    if (!st.signedIn && !k.signedIn) {
      const ch = h('input', { type: 'text', placeholder: 'twitch_channel', value: (st.config && st.config.channel) || '', spellcheck: 'false' });
      parts.push(
        h('p', {}, h('b', { text: 'Sign in with Twitch or Kick' }), ' (Settings → Channel) to chat from here and get alerts, events and goals.'),
        h('div', { class: 'row' }, h('span', { text: 'Or just read Twitch:' }), ch, h('button', { class: 'btn small', text: 'Read', onclick: () => S.config({ ...st.config, channel: ch.value }) })),
        h('button', { class: 'btn small primary', text: 'Sign in…', onclick: () => openSettings('info') }),
      );
    } else if (st.signedIn && (!st.canChat || !st.canAlerts)) {
      parts.push(
        h('p', {}, h('b', { text: 'One more sign-in' }), ' turns on chatting, alerts, events and goals. Twitch asks you to approve the new permissions once.'),
        h('button', { class: 'btn small primary', text: 'Sign in again', onclick: () => openSettings('info') }),
      );
    } else if (k.signedIn && k.channel && k.state === 'joined' && !k.canChat) {
      parts.push(
        h('p', {}, h('b', { text: 'Sign in with Kick again' }), ' to chat and moderate from Metrr. Kick asks you to approve the new permissions once.'),
        h('button', { class: 'btn small primary', text: 'Sign in again', onclick: () => openSettings('info') }),
      );
    } else if (st.eventsub === 'not-your-channel') {
      parts.push(h('p', { text: 'Alerts and goals only work for your own channel.' }));
    }
    // Kick alerts (0.24): an old sign-in without the alerts permission, or the server not answering.
    if (k.signedIn && k.alerts === 'error' && k.alertsMessage) {
      parts.push(
        h('p', {}, h('b', { text: 'Kick alerts: ' }), k.alertsMessage.replace(/^Kick alerts: /, '')),
        /again/i.test(k.alertsMessage) && /Sign in/.test(k.alertsMessage) ? h('button', { class: 'btn small primary', text: 'Sign in again', onclick: () => openSettings('info') }) : h('span'),
      );
    }
    if (k.state === 'error') {
      parts.push(h('p', {}, h('b', { text: 'Kick chat: ' }), k.error || 'couldn’t connect.', ' ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSettings('alerts'); } }, 'Kick chat settings')));
    }
    banner.append(...parts);
    banner.hidden = !parts.length;
    const states = [st.chat, k.channel ? k.state : null].filter(Boolean);
    const dot = states.includes('joined') ? (states.every((x) => x === 'joined') ? 'ok' : 'wait') : states.includes('connecting') ? 'wait' : states.includes('offline') || states.includes('error') ? 'bad' : '';
    toggle.querySelector('.chat-dot').className = `chat-dot ${dot}`;
    sideState.textContent = '';
    sideState.title = `Twitch chat: ${st.chat || 'off'} · Kick chat: ${k.channel ? k.state : 'off'} · Alerts: ${st.eventsub || 'off'}`;
    renderEventTools();
  }

  // ===========================================================================
  // Events tab
  // ===========================================================================
  const EVENT_WORDS = {
    follow: (e) => `${e.name} followed`,
    sub: (e) => `${e.name} subscribed${e.tier > 1 ? ` (Tier ${e.tier})` : ''}`,
    resub: (e) => `${e.name} resubscribed · ${e.months} months`,
    gift: (e) => `${e.name} gifted ${e.amount} sub${e.amount === 1 ? '' : 's'}`,
    bits: (e) => `${e.name} cheered ${Number(e.amount).toLocaleString()} bits`,
    raid: (e) => `${e.name} raided with ${Number(e.amount).toLocaleString()} viewers`,
    kicks: (e) => `${e.name} sent ${Number(e.amount).toLocaleString()} Kicks${e.gift ? ` (${e.gift})` : ''}`,
  };
  const EVENT_ICON = { follow: '♥', sub: '★', resub: '★', gift: '🎁', bits: '◆', raid: '⚑', kicks: 'K' };
  function ago(t) {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return new Date(t).toLocaleDateString();
  }
  function renderEventTools() {
    evTools.innerHTML = '';
    evTools.append(
      h('div', { class: 'ev-row' }, h('span', { class: 'muted', text: 'Test an alert:' }), ...Object.keys(EVENT_WORDS).map((t) => h('button', { class: 'btn tiny', text: t[0].toUpperCase() + t.slice(1), onclick: () => S.test(t) }))),
      h('div', { class: 'ev-row' }, h('button', { class: 'btn tiny', text: 'Skip current alert', onclick: () => S.skip() }), h('button', { class: 'btn tiny', text: 'Alert settings…', onclick: () => openSettings('alerts') }), h('button', { class: 'btn tiny', text: 'Clear list', onclick: async () => { com.events = await S.clearEvents(); renderEvents(); } })),
    );
    const st = com.status;
    if (st.signedIn && st.canAlerts && st.eventsub !== 'on') evTools.append(h('p', { class: 'muted small', text: st.eventsub === 'connecting' || st.eventsub === 'waiting' ? 'Connecting to Twitch events…' : `Twitch events: ${st.eventsub}` }));
  }
  function renderEvents() {
    evList.innerHTML = '';
    const evs = com.events.slice().reverse();
    if (!evs.length) evList.append(h('p', { class: 'muted ev-empty', text: 'Follows, subs, gifts, bits and raids show up here. Use the buttons above to try your alerts.' }));
    for (const e of evs) {
      evList.append(
        h('div', { class: `ev ev-${e.type}` },
          h('span', { class: 'ev-icon', text: EVENT_ICON[e.type] || '•' }),
          h('div', { class: 'ev-text' }, h('div', { text: EVENT_WORDS[e.type] ? EVENT_WORDS[e.type](e) : e.type }), e.message ? h('div', { class: 'muted small', text: e.message }) : null),
          h('span', { class: 'muted small ev-time', text: ago(e.at), title: new Date(e.at).toLocaleString() }),
          h('button', { class: 'icon-btn tiny', title: 'Play this alert again', text: '↻', onclick: () => S.replay(e.id) }),
        ),
      );
    }
  }
  setInterval(() => { if (!eventsBody.hidden) renderEvents(); }, 30000);

  // ===========================================================================
  // Feed from main
  // ===========================================================================
  S.on((ch, d) => {
    switch (ch) {
      case 'community:status':
        com.status = d;
        view.feed(ch, d);
        renderBanner();
        refreshProps();
        break;
      case 'community:message':
      case 'community:clear':
      case 'community:emotes':
      case 'community:look':
      case 'community:pronoun':
        view.feed(ch, d);
        break;
      case 'community:event':
        if (!d.test) com.events.push(d);
        if (com.events.length > 200) com.events.shift();
        renderEvents();
        if (!d.test && side.hidden) toggle.classList.add('ping');
        break;
      case 'community:subathon':
        com.status.subathon = d;
        refreshProps();
        break;
      case 'community:counts':
        com.status.counts = d;
        refreshProps();
        break;
      default:
        break;
    }
  });
  toggle.addEventListener('click', () => toggle.classList.remove('ping'));

  S.snapshot().then((snap) => {
    com.status = snap.status;
    com.events = snap.events;
    view.load(snap);
    renderBanner();
    renderEvents();
  });

  // ===========================================================================
  // Settings → Alerts
  // ===========================================================================
  const TYPES = [
    ['follow', 'Follow', '{name}'],
    ['sub', 'New sub', '{name} {tier}'],
    ['resub', 'Resub', '{name} {months} {tier}'],
    ['gift', 'Gift subs', '{name} {amount} {tier}'],
    ['bits', 'Bits', '{name} {amount}'],
    ['raid', 'Raid', '{name} {amount}'],
    ['kicks', 'Kicks (Kick)', '{name} {amount}'],
  ];
  const tabBtn = h('button', { 'data-tab': 'alerts', text: 'Chat & alerts' });
  document.querySelector('#settingsTabs [data-tab="info"]').after(tabBtn);
  const panel = h('div', { class: 'modal-body alerts-panel', 'data-panel': 'alerts', hidden: true });
  document.querySelector('[data-panel="remote"]').before(panel);

  let cfg = null;
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => { cfg = await S.config(cfg); }, 300);
  }
  window.renderAlertsPanel = renderAlertsPanel;
  async function renderAlertsPanel() {
    cfg = await S.config();
    panel.innerHTML = '';
    const kickIn = h('input', { type: 'text', value: cfg.kickChannel || '', placeholder: 'Your Kick channel (leave empty when signed in with Kick)', spellcheck: 'false', onchange: (e) => { cfg.kickChannel = e.target.value; save(); } });
    const roomIn = h('input', { type: 'number', min: 0, value: cfg.kickChatroomId || '', placeholder: 'Only if Metrr can’t find it', onchange: (e) => { cfg.kickChatroomId = Number(e.target.value) || 0; save(); } });
    panel.append(
      h('div', { class: 'alert-card' },
        h('b', { text: 'Kick chat' }),
        h('p', { class: 'field-hint', text: 'Kick chat shows in the chat panel next to Twitch, with a K or T on each message. Signed in with Kick, it uses your channel; signed in with Twitch, type your Kick channel here to read both. Sending to Kick needs the Kick sign-in. Signed in with Kick, your follows, subs, gifted subs and Kicks show as alerts too.' }),
        h('div', { class: 'field-row' },
          h('label', { class: 'field' }, h('span', { text: 'Kick channel' }), kickIn),
          h('label', { class: 'field' }, h('span', { text: 'Chatroom ID (advanced)' }), roomIn))),
    );
    panel.append(h('p', { class: 'field-hint', text: 'Alerts show on every Alerts source (Add → Community) and play their sound through Metrr, one after another. Words in {braces} fill in: {name}, {amount}, {months}, {tier}.' }));
    for (const [type, label, tokens] of TYPES) {
      const a = cfg.alerts[type];
      const num = (key, min, max, step = 1) => h('input', { type: 'number', min, max, step, value: a[key], oninput: (e) => { a[key] = Number(e.target.value); save(); } });
      const fileRow = (key, kind, placeholder) => {
        const name = h('span', { class: 'file-name', text: a[key] ? baseName(a[key]) : placeholder, title: a[key] || '' });
        return h('div', { class: 'file-row' },
          name,
          h('button', { class: 'btn tiny', text: 'Choose…', onclick: async () => { const [f] = (await window.studio.pickFiles(kind, false)) || []; if (f) { a[key] = f; name.textContent = baseName(f); name.title = f; save(); } } }),
          h('button', { class: 'btn tiny', text: 'None', onclick: () => { a[key] = ''; name.textContent = placeholder; name.title = ''; save(); } }));
      };
      panel.append(
        h('div', { class: 'alert-card' },
          h('div', { class: 'alert-head' },
            h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: a.on, onchange: (e) => { a.on = e.target.checked; save(); } }), h('b', { text: label })),
            h('button', { class: 'btn tiny', text: 'Test', onclick: async () => { await S.config(cfg); S.test(type); } })),
          h('label', { class: 'field full' }, h('span', { text: `Words (${tokens})` }), h('input', { type: 'text', value: a.text, spellcheck: 'false', oninput: (e) => { a.text = e.target.value; save(); } })),
          h('div', { class: 'field-row three' },
            h('label', { class: 'field' }, h('span', { text: 'Seconds on screen' }), num('duration', 2, 30)),
            ['gift', 'bits', 'raid', 'kicks'].includes(type) ? h('label', { class: 'field' }, h('span', { text: { bits: 'Only from (bits)', gift: 'Only from (subs)', kicks: 'Only from (Kicks)' }[type] || 'Only from (viewers)' }), num('min', 0, 100000)) : h('span'),
            h('label', { class: 'field' }, h('span', { text: 'Sound volume %' }), h('input', { type: 'number', min: 0, max: 100, value: Math.round(a.volume * 100), oninput: (e) => { a.volume = Math.max(0, Math.min(100, Number(e.target.value) || 0)) / 100; save(); } }))),
          h('div', { class: 'field full' }, h('span', { text: 'Sound' }), fileRow('sound', 'sound', 'No sound')),
          h('div', { class: 'field full' }, h('span', { text: 'Image, GIF or video' }), fileRow('image', 'alertImage', 'Words only')),
        ),
      );
    }
    panel.append(
      h('div', { class: 'alert-card' },
        h('b', { text: 'Between alerts' }),
        h('label', { class: 'field' }, h('span', { text: 'Pause (seconds)' }), h('input', { type: 'number', min: 0, max: 10, step: 0.5, value: cfg.gapSeconds, oninput: (e) => { cfg.gapSeconds = Number(e.target.value); save(); } }))),
      h('div', { class: 'alert-card' },
        h('b', { text: 'Subathon: time each event adds' }),
        h('div', { class: 'field-row three' },
          ...[['sub', 'Sub (per tier, s)'], ['gift', 'Gift sub (each, s)'], ['bits100', 'Per 100 bits or Kicks (s)'], ['follow', 'Follow (s)'], ['raid', 'Raid (s)'], ['capHours', 'Stop at (hours, 0 = no cap)']].map(([k, label]) =>
            h('label', { class: 'field' }, h('span', { text: label }), h('input', { type: 'number', min: 0, max: 36000, value: cfg.subathon[k], oninput: (e) => { cfg.subathon[k] = Number(e.target.value); save(); } })))),
      ),
    );
  }

  // ===========================================================================
  // Properties of the four sources
  // ===========================================================================
  let builtFor = '';
  function patch(p) {
    const item = selectedItem();
    if (!item || item.source.type !== 'widget') return;
    item.source = { ...item.source, ...p };
    changed({ lists: false, props: false });
  }
  const field = (label, control, cls = '') => h('label', { class: `field ${cls}` }, h('span', { text: label }), control);
  const check = (label, key, src, cls = 'wide') =>
    h('label', { class: `field check ${cls}` }, h('span', {}, ' '), h('span', { class: 'check-row' }, h('input', { type: 'checkbox', checked: src[key] !== false && Boolean(src[key] ?? true), 'data-k': key, onchange: (e) => patch({ [key]: e.target.checked }) }), label));
  const select = (key, src, options) => h('select', { 'data-k': key, onchange: (e) => patch({ [key]: e.target.value }) }, ...options.map(([v, label]) => h('option', { value: v, text: label, selected: src[key] === v ? true : null })));
  const number = (key, src, min, max) => h('input', { type: 'number', min, max, value: src[key], 'data-k': key, oninput: (e) => patch({ [key]: Number(e.target.value) || 0 }) });

  function goalNow(src) {
    const c = com.status.counts || {};
    return { followers: c.followers ?? c.follows, subs: c.subs ?? c.newSubs, bits: c.bits, follows: c.follows, newSubs: c.newSubs }[src.goalType] ?? 0;
  }
  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  window.renderCommunityProps = (item) => {
    const src = item.source;
    const box = $('pCommunity');
    const key = `${src.id}:${src.widget}`;
    // Glow is the accent colour for these
    const glowLabel = $('pWGlowOn')?.closest('.field')?.querySelector('span');
    if (glowLabel) glowLabel.textContent = 'Accent';
    if (builtFor !== key) {
      builtFor = key;
      box.innerHTML = '';
      const grid = h('div', { class: 'prop-grid' });
      box.append(grid);
      if (src.widget === 'chatbox') {
        grid.append(
          field('Show chat from', select('platform', src, [['all', 'Twitch and Kick'], ['twitch', 'Twitch only'], ['kick', 'Kick only']])),
          field('Effect', select('effect', src, [['none', 'Classic'], ['crawl', 'Star Wars crawl'], ['fadeTop', 'Fade at the top'], ['slide', 'Slide in'], ['pop', 'Pop'], ['typewriter', 'Typewriter'], ['glow', 'Glow in'], ['float', 'Float up (bubbles)']])),
          field('Crawl tilt (°)', number('crawlTilt', src, 5, 70)),
          field('Fade starts at (%)', number('fadeDepth', src, 0, 90)),
          field('Float time (s)', number('floatSeconds', src, 3, 30)),
          check('Smooth scrolling', 'smooth', src),
          field('New messages', select('from', src, [['bottom', 'At the bottom'], ['top', 'At the top']])),
          field('Keep up to', number('maxMessages', src, 1, 200)),
          field('Hide after (s, 0 = never)', number('fadeAfter', src, 0, 600), 'wide'),
          check('Bubbles behind messages', 'bubbles', src),
          check('Badges', 'showBadges', src),
          check('7TV paints + badges', 'cosmetics', src),
          check('Pronouns', 'pronouns', src),
          check('Animated emotes', 'animated', src),
          check('7TV emotes', 'use7tv', src),
          check('BTTV emotes', 'useBttv', src),
          check('FFZ emotes', 'useFfz', src),
          check('Subs and raids in chat', 'showEvents', src),
          check('Hide !commands', 'hideCommands', src),
          check('Hide bots', 'hideBots', src),
          check('T / K mark when both chats show', 'platformMarks', src),
          field('Bot names', h('input', { type: 'text', value: src.bots, 'data-k': 'bots', spellcheck: 'false', oninput: (e) => patch({ bots: e.target.value }) }), 'full'),
        );
      } else if (src.widget === 'alerts') {
        grid.append(
          field('Animation', select('animation', src, [['pop', 'Pop'], ['slide', 'Slide up'], ['fade', 'Fade']]), 'wide'),
          check('Show their message (resubs, bits)', 'showMessage', src),
          h('div', { class: 'field full' }, h('span', { text: ' ' }), h('div', { class: 'btn-row' },
            h('button', { class: 'btn small', text: 'Words, sounds and images…', onclick: () => openSettings('alerts') }),
            h('button', { class: 'btn small', text: 'Test follow', onclick: () => S.test('follow') }),
            h('button', { class: 'btn small', text: 'Test sub', onclick: () => S.test('sub') }))),
        );
      } else if (src.widget === 'goal') {
        grid.append(
          field('Counts', select('goalType', src, [['followers', 'Followers (total)'], ['subs', 'Subscribers (total)'], ['follows', 'New follows this stream'], ['newSubs', 'New subs this stream'], ['bits', 'Bits this stream']]), 'wide'),
          field('Goal', number('target', src, 1, 10000000)),
          h('div', { class: 'field prop-note', 'data-live': 'goal' }),
        );
      } else if (src.widget === 'subathon' || src.widget === 'strata-subathon') {
        if (src.widget === 'strata-subathon') {
          grid.append(
            h('p', { class: 'field full prop-note', text: 'Designed in Strata — change the goals, layout or style there (File → Subathon Graphic) and it updates here.' }),
            field('Count', select('countFrom', src, [['newSubs', 'New subs this stream'], ['subs', 'Subscribers (total)'], ['bits', 'Bits this stream'], ['follows', 'New follows this stream'], ['followers', 'Followers (total)'], ['strata', 'The number set in Strata']]), 'wide'),
            field('Add to the count', number('countStart', src, 0, 10000000)),
          );
        }
        const hours = h('input', { type: 'number', min: 0, max: 72, step: 0.25, value: 4 });
        const addMin = h('input', { type: 'number', min: -600, max: 600, step: 1, value: 10 });
        grid.append(
          h('div', { class: 'field full prop-note', 'data-live': 'subathon' }),
          field('Start with (hours)', hours),
          h('div', { class: 'field wide' }, h('span', { text: ' ' }), h('div', { class: 'btn-row' },
            h('button', { class: 'btn small primary', text: 'Start', onclick: () => S.subathon('start', Math.round((Number(hours.value) || 1) * 3600)) }),
            h('button', { class: 'btn small', 'data-live': 'pause', text: 'Pause', onclick: () => S.subathon(com.status.subathon?.running ? 'pause' : 'resume') }),
            h('button', { class: 'btn small', text: 'Reset', onclick: () => S.subathon('reset') }))),
          field('Add minutes', addMin),
          h('div', { class: 'field' }, h('span', { text: ' ' }), h('button', { class: 'btn small', text: 'Add', onclick: () => S.subathon('add', (Number(addMin.value) || 0) * 60) })),
          field('When it ends, show', h('input', { type: 'text', value: src.doneText || '', 'data-k': 'doneText', oninput: (e) => patch({ doneText: e.target.value }) }), 'full'),
          h('p', { class: 'field full prop-note', text: 'How much time subs, gifts, bits, follows and raids add: Settings → Alerts.' }),
        );
      }
    }
    // keep the values in step (without touching what you're typing in)
    for (const el of box.querySelectorAll('[data-k]')) {
      if (document.activeElement === el) continue;
      const v = src[el.dataset.k];
      if (el.type === 'checkbox') el.checked = v !== false && Boolean(v ?? true);
      else el.value = v ?? '';
    }
    refreshProps();
  };

  function refreshProps() {
    const box = $('pCommunity');
    const item = selectedItem && selectedItem();
    if (!box || !item || item.source.type !== 'widget' || !COMMUNITY_KINDS.has(item.source.widget)) return;
    const src = item.source;
    const goal = box.querySelector('[data-live="goal"]');
    if (goal) {
      const v = goalNow(src);
      goal.textContent = com.status.signedIn ? `Now: ${Number(v || 0).toLocaleString()} of ${Number(src.target).toLocaleString()}` : 'Sign in with Twitch to fill it.';
    }
    const sub = box.querySelector('[data-live="subathon"]');
    if (sub) {
      const st = com.status.subathon || {};
      const left = st.running && st.endsAt ? (st.endsAt - Date.now()) / 1000 : st.remaining || 0;
      sub.textContent = !st.started ? 'Not started.' : st.running ? `Running: ${fmt(left)} left` : `Paused at ${fmt(left)}`;
      const pause = box.querySelector('[data-live="pause"]');
      if (pause) {
        pause.textContent = st.running ? 'Pause' : 'Resume';
        pause.disabled = !st.started;
      }
    }
  }
  setInterval(refreshProps, 1000);
})();
