// Metrr chat view (0.20): Twitch + Kick chat in one place, used by the side panel and the pop-out
// chat window. Columns, click-to-pause, quick messages, an emote picker and per-platform mod tools.
// Needs chat-core.js (MetrrChat) and chat-render.js (MetrrChatRender) loaded first.
(function (root) {
  'use strict';

  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };

  const FILTERS = { all: 'All', twitch: 'Twitch', kick: 'Kick', mentions: 'Mentions' };
  const MAX = 300;

  /**
   * @param o.S          window.studio.community (or the pop-out's copy)
   * @param o.notify     (text, kind) → shows a short message
   * @param o.storeKey   where this view keeps its layout (localStorage)
   * @param o.multi      allow more than one column (pop-out window)
   * @param o.extraTools [elements] for the toolbar (e.g. a pop-out button)
   */
  function createChatView(o) {
    const S = o.S;
    const C = root.MetrrChat;
    const R = root.MetrrChatRender;
    const notify = o.notify || (() => {});
    const clean = (err) => String((err && err.message) || err || 'Something went wrong').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    const com = { status: {}, emotes: {}, kickEmotes: {}, badges: { global: {}, channel: {} }, users: {}, pronouns: {}, kickSeen: {} };
    const store = {
      get(k, d) {
        try {
          const v = JSON.parse(localStorage.getItem(`${o.storeKey}:${k}`));
          return v === null ? d : v;
        } catch {
          return d;
        }
      },
      set(k, v) {
        try { localStorage.setItem(`${o.storeKey}:${k}`, JSON.stringify(v)); } catch { /* fine */ }
      },
    };

    // --- layout ---------------------------------------------------------------------------------
    const el = h('div', { class: 'cv' });
    const bar = h('div', { class: 'cv-bar' });
    const colsEl = h('div', { class: 'cv-cols' });
    const pausedBar = h('button', { class: 'cv-paused', hidden: true, onclick: () => setPaused(false) });
    const replyBar = h('div', { class: 'chat-replying', hidden: true });
    const quick = h('div', { class: 'cv-quick' });
    const input = h('input', { class: 'chat-input', type: 'text', maxlength: '500', placeholder: 'Send a message', spellcheck: 'false' });
    const target = h('div', { class: 'cv-target', hidden: true });
    const emoteBtn = h('button', { class: 'icon-btn', title: 'Emotes', text: '☺' });
    const sendBtn = h('button', { class: 'btn small primary', text: 'Chat' });
    const compose = h('div', { class: 'chat-compose' }, target, input, emoteBtn, sendBtn);
    const pop = h('div', { class: 'emote-pop', hidden: true });
    el.append(bar, h('div', { class: 'cv-main' }, colsEl, pausedBar), replyBar, quick, compose, pop);

    let filters = store.get('cols', ['all']);
    if (!Array.isArray(filters) || !filters.length || !o.multi) filters = [Array.isArray(filters) && FILTERS[filters[0]] ? filters[0] : 'all'];
    filters = filters.filter((f) => FILTERS[f]).slice(0, 3);
    if (!filters.length) filters = ['all'];
    let size = Number(store.get('size', 14)) || 14;
    let sendTo = store.get('sendTo', '');
    let paused = false;
    let held = [];
    let replyTo = null;
    const all = []; // every message we've got (newest last), so columns can be rebuilt
    let columns = [];

    const kickOn = () => Boolean(com.status.kick && com.status.kick.channel);
    const twitchOn = () => Boolean(com.status.channel);
    const matches = (f, m) => f === 'all' || (f === 'mentions' ? m.mentionsBroadcaster || m.kind === 'event' : (m.platform || 'twitch') === f);

    function buildColumns() {
      colsEl.innerHTML = '';
      el.style.setProperty('--cv-size', `${size}px`);
      columns = filters.map((f, i) => {
        const list = h('div', { class: 'chat-list' });
        const below = h('button', { class: 'chat-below', hidden: true, text: 'More messages below', onclick: () => { list.scrollTop = list.scrollHeight; below.hidden = true; } });
        const head = filters.length > 1 || o.multi
          ? h('div', { class: 'cv-col-head' }, h('select', {
            title: 'What this column shows',
            onchange: (e) => { filters[i] = e.target.value; saveCols(); buildColumns(); },
          }, ...Object.entries(FILTERS).map(([k, label]) => { const op = h('option', { value: k, text: label }); op.selected = k === f; return op; })),
          filters.length > 1 ? h('button', { class: 'icon-btn tiny', title: 'Remove this column', text: '×', onclick: () => { filters.splice(i, 1); saveCols(); buildColumns(); } }) : null)
          : null;
        const col = { f, list, below, rows: [] };
        list.addEventListener('scroll', () => { if (atBottom(list)) below.hidden = true; });
        // Click on the chat (not on a button, emote or link) to pause it; click again to go on.
        list.addEventListener('click', (e) => {
          if (e.target.closest('button, a, input, select, .mc-tools')) return;
          if (window.getSelection && String(window.getSelection())) return; // selecting text
          setPaused(!paused);
        });
        colsEl.append(h('div', { class: 'cv-col' }, head, h('div', { class: 'chat-wrap' }, list, below)));
        for (const m of all) if (matches(f, m)) addTo(col, m, false);
        list.scrollTop = list.scrollHeight;
        return col;
      });
      renderBar();
    }
    function saveCols() {
      store.set('cols', filters);
    }

    let lastBar = '';
    let lastCompose = '';
    function renderBar() {
      lastBar = `${filters.join()}|${kickOn() && twitchOn()}|${where()}`;
      bar.innerHTML = '';
      const both = kickOn() && twitchOn();
      if (!o.multi && both) {
        const seg = h('div', { class: 'cv-seg' }, ...['all', 'twitch', 'kick'].map((k) => h('button', {
          class: filters[0] === k ? 'on' : '',
          text: FILTERS[k],
          onclick: () => { filters = [k]; saveCols(); buildColumns(); },
        })));
        bar.append(seg);
      }
      if (o.multi) {
        bar.append(
          h('button', { class: 'btn tiny', title: 'Add a column', text: '+ Column', disabled: filters.length >= 3 ? true : undefined, onclick: () => { filters.push(both ? (filters.includes('kick') ? 'twitch' : 'kick') : 'mentions'); saveCols(); buildColumns(); } }),
          h('button', { class: 'btn tiny', title: 'Smaller text', text: 'A−', onclick: () => setSize(size - 1) }),
          h('button', { class: 'btn tiny', title: 'Bigger text', text: 'A+', onclick: () => setSize(size + 1) }),
        );
      }
      bar.append(h('span', { class: 'cv-where', text: where(), title: 'Click the chat to pause it' }));
      for (const t of o.extraTools || []) bar.append(t);
      bar.hidden = !bar.childNodes.length;
    }
    function where() {
      const p = [];
      if (twitchOn()) p.push(`#${com.status.channel}`);
      if (kickOn()) p.push(`kick/${com.status.kick.channel}${com.status.kick.state === 'joined' ? '' : ` (${com.status.kick.state === 'error' ? 'not found' : com.status.kick.state})`}`);
      return p.join(' · ');
    }
    function setSize(n) {
      size = Math.max(10, Math.min(28, n));
      store.set('size', size);
      el.style.setProperty('--cv-size', `${size}px`);
    }

    // --- messages -------------------------------------------------------------------------------
    const kickMaps = () => [com.kickEmotes.ch7tv, com.emotes.gl7tv].filter(Boolean);
    const maps = () => {
      const e = com.emotes;
      return [e.ch7tv, e.chBttv, e.chFfz, e.gl7tv, e.glBttv, e.glFfz].filter(Boolean);
    };
    function modsFor(m) {
      const st = com.status;
      if (m.platform === 'kick') {
        const k = st.kick || {};
        return { reply: k.canChat, del: k.canDelete, ban: k.canMod, self: m.userId === String(k.userId) };
      }
      const mod = Boolean(st.isBroadcaster && st.canChat);
      return { reply: st.canChat, del: mod, ban: mod, self: m.userId === st.roomId };
    }
    function messageNode(m) {
      const node = R.renderMessage(m, {
        core: C,
        maps: maps(),
        kickMaps: kickMaps(),
        badges: com.badges,
        look: { paint: (uid) => com.users[uid] && com.users[uid].paint, badge: (uid) => com.users[uid] && com.users[uid].badge, pronoun: (login) => com.pronouns[login] || '' },
        opts: { times: true, background: '#16181f', platforms: kickOn() && twitchOn() },
      });
      if (m.kind !== 'chat') return node;
      const can = modsFor(m);
      if (!can.reply && !can.ban && !can.del) return node;
      const p = m.platform || 'twitch';
      const tools = h('div', { class: 'mc-tools' });
      if (can.reply) tools.append(h('button', { title: 'Reply', text: '↩', onclick: () => setReply(m) }));
      if (!can.self && can.del) tools.append(h('button', { title: 'Delete message', text: '🗑', onclick: () => act(() => S.deleteMessage(m.id, p), 'Deleted') }));
      if (!can.self && can.ban) {
        tools.append(
          h('button', { title: 'Timeout 10 minutes', text: '10m', onclick: () => act(() => S.ban(m.userId, 600, '', p), `Timed out ${m.name}`) }),
          h('button', {
            title: 'Ban',
            text: 'Ban',
            class: 'danger',
            onclick: (e) => {
              const b = e.currentTarget;
              if (b.dataset.armed) return act(() => S.ban(m.userId, 0, '', p), `Banned ${m.name}`);
              b.dataset.armed = '1';
              b.textContent = 'Sure?';
              setTimeout(() => { b.textContent = 'Ban'; delete b.dataset.armed; }, 3000);
            },
          }),
        );
      }
      node.appendChild(tools);
      return node;
    }
    async function act(fn, ok) {
      try {
        await fn();
        notify(ok);
      } catch (err) {
        notify(clean(err), 'error');
      }
    }
    function atBottom(list) {
      return list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    }
    function addTo(col, m, scroll = true) {
      const stick = atBottom(col.list);
      const node = messageNode(m);
      col.rows.push({ m, node });
      col.list.appendChild(node);
      while (col.rows.length > MAX) col.rows.shift().node.remove();
      if (!scroll) return;
      if (stick) col.list.scrollTop = col.list.scrollHeight;
      else col.below.hidden = false;
    }
    function add(m) {
      if (m.platform === 'kick') for (const e of Object.values(m.localEmotes || {})) com.kickSeen[e.name] = e;
      all.push(m);
      if (all.length > MAX) all.shift();
      if (paused) {
        held.push(m);
        if (held.length > MAX) held.shift();
        pausedBar.textContent = `Paused · ${held.length} new message${held.length === 1 ? '' : 's'} · click to go on`;
        return;
      }
      for (const col of columns) if (matches(col.f, m)) addTo(col, m);
    }
    function setPaused(on) {
      paused = on;
      el.classList.toggle('cv-is-paused', on);
      pausedBar.hidden = !on;
      pausedBar.textContent = 'Paused · click to go on';
      if (!on) {
        const flush = held;
        held = [];
        for (const m of flush) for (const col of columns) if (matches(col.f, m)) addTo(col, m, false);
        for (const col of columns) { col.list.scrollTop = col.list.scrollHeight; col.below.hidden = true; }
      }
    }
    function rerender(test) {
      for (const col of columns) {
        for (const r of col.rows) {
          if (!test(r.m)) continue;
          const fresh = messageNode(r.m);
          r.node.replaceWith(fresh);
          r.node = fresh;
        }
      }
    }
    function clear(t) {
      const hit = (m) => (!t.platform || (m.platform || 'twitch') === t.platform) && (t.all || (t.id && m.id === t.id) || (t.login && m.login === t.login) || (t.userId && m.userId === t.userId));
      held = held.filter((m) => !hit(m));
      for (const col of columns) {
        for (const r of col.rows) {
          if (!hit(r.m)) continue;
          r.node.classList.add('mc-deleted');
          r.node.title = 'Deleted by a moderator';
        }
      }
    }

    // --- sending --------------------------------------------------------------------------------
    function canSend(p) {
      return p === 'kick' ? Boolean(com.status.kick && com.status.kick.canChat) : Boolean(com.status.canChat);
    }
    function targetNow() {
      if (replyTo) return replyTo.platform || 'twitch';
      if (sendTo && canSend(sendTo)) return sendTo;
      return canSend('twitch') ? 'twitch' : canSend('kick') ? 'kick' : '';
    }
    function renderCompose() {
      lastCompose = `${canSend('twitch')}|${canSend('kick')}|${JSON.stringify((com.status.config || {}).quickMessages || [])}`;
      const tw = canSend('twitch');
      const kk = canSend('kick');
      compose.hidden = !tw && !kk;
      target.hidden = !(tw && kk);
      target.innerHTML = '';
      const t = targetNow();
      if (tw && kk) {
        for (const p of ['twitch', 'kick']) {
          target.append(h('button', { class: `cv-to cv-to-${p}${t === p ? ' on' : ''}`, title: `Send to ${p === 'kick' ? 'Kick' : 'Twitch'}`, text: p === 'kick' ? 'K' : 'T', onclick: () => { sendTo = p; store.set('sendTo', p); if (replyTo && (replyTo.platform || 'twitch') !== p) setReply(null); renderCompose(); input.focus(); } }));
        }
      }
      input.placeholder = t ? `Send to ${t === 'kick' ? 'Kick' : 'Twitch'}` : 'Send a message';
      renderQuick();
    }
    function setReply(m) {
      replyTo = m;
      replyBar.hidden = !m;
      replyBar.innerHTML = '';
      if (m) {
        replyBar.append(h('span', { text: `Replying to @${m.name}: ` }), h('span', { class: 'muted', text: m.text }), h('button', { class: 'icon-btn tiny', text: '×', onclick: () => setReply(null) }));
        input.focus();
      }
      renderCompose();
    }
    async function sendText(text, clearInput) {
      text = String(text || '').trim();
      const p = targetNow();
      if (!text || !p) return;
      sendBtn.disabled = true;
      try {
        await S.send(text, replyTo && replyTo.id, p);
        if (clearInput) input.value = '';
        setReply(null);
      } catch (err) {
        notify(clean(err), 'error');
      } finally {
        sendBtn.disabled = false;
        if (clearInput) input.focus();
      }
    }
    sendBtn.addEventListener('click', () => sendText(input.value, true));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keep Metrr's own shortcuts out of the chat box
      if (e.key === 'Enter') {
        e.preventDefault();
        sendText(input.value, true);
      } else if (e.key === 'Escape') {
        setReply(null);
        pop.hidden = true;
      }
    });

    // --- quick messages -------------------------------------------------------------------------
    let editingQuick = false;
    function renderQuick() {
      quick.innerHTML = '';
      const cfg = com.status.config || {};
      const list = cfg.quickMessages || [];
      quick.hidden = compose.hidden;
      if (editingQuick) {
        const area = h('textarea', { class: 'cv-quick-edit', rows: '4', placeholder: 'One message per line (up to 12)', spellcheck: 'false' });
        area.value = list.join('\n');
        area.addEventListener('keydown', (e) => e.stopPropagation());
        quick.append(area, h('div', { class: 'cv-quick-row' },
          h('button', { class: 'btn tiny primary', text: 'Save', onclick: async () => {
            const next = area.value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 12);
            try {
              await S.config({ ...cfg, quickMessages: next });
              com.status.config = { ...cfg, quickMessages: next };
              editingQuick = false;
              renderQuick();
            } catch (err) {
              notify(clean(err), 'error');
            }
          } }),
          h('button', { class: 'btn tiny', text: 'Cancel', onclick: () => { editingQuick = false; renderQuick(); } })));
        return;
      }
      for (const q of list) quick.append(h('button', { class: 'cv-q', title: `Send “${q}”`, text: q, onclick: () => sendText(q, false) }));
      quick.append(h('button', { class: 'cv-q cv-q-edit', title: 'Edit quick messages', text: list.length ? '✎' : '+ Quick messages', onclick: () => { editingQuick = true; renderQuick(); } }));
    }

    // --- emote picker ---------------------------------------------------------------------------
    let popTab = 'twitch';
    function renderPop() {
      pop.innerHTML = '';
      const e = com.emotes;
      const toKick = targetNow() === 'kick';
      const groups = toKick
        ? { kick: ['Kick', [com.kickSeen]], '7tv': ['7TV', [com.kickEmotes.ch7tv, e.gl7tv]] }
        : { twitch: ['Twitch', [e.twitchUser]], '7tv': ['7TV', [e.ch7tv, e.gl7tv]], bttv: ['BTTV', [e.chBttv, e.glBttv]], ffz: ['FFZ', [e.chFfz, e.glFfz]] };
      if (!groups[popTab]) popTab = Object.keys(groups)[0];
      const search = h('input', { type: 'text', placeholder: 'Search emotes', class: 'emote-search' });
      const tabs = h('div', { class: 'emote-tabs' }, ...Object.entries(groups).map(([k, [label]]) => h('button', { class: popTab === k ? 'on' : '', text: label, onclick: () => { popTab = k; renderPop(); } })));
      const grid = h('div', { class: 'emote-grid' });
      const fill = () => {
        grid.innerHTML = '';
        const q = search.value.trim().toLowerCase();
        const pool = q ? Object.values(groups).flatMap(([, ms]) => ms) : groups[popTab][1];
        const shown = pool.flatMap((m) => Object.values(m || {})).filter((x) => !q || x.name.toLowerCase().includes(q)).slice(0, 400);
        if (!shown.length) grid.append(h('p', { class: 'muted', text: q ? 'No emotes found.' : popTab === 'twitch' ? 'Your Twitch emotes show up after the new sign-in.' : popTab === 'kick' ? 'Kick emotes show up here once someone uses them in chat.' : 'No emotes here yet.' }));
        for (const em of shown) {
          // Kick's own emotes are sent as [emote:ID:NAME]; everything else by name.
          const code = em.provider === 'Kick' && em.kickId ? `[emote:${em.kickId}:${em.name}]` : em.name;
          grid.append(h('button', { title: em.name, onclick: () => { input.setRangeText(`${code} `, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end'); input.focus(); } }, h('img', { src: em.url, alt: em.name, loading: 'lazy' })));
        }
      };
      search.addEventListener('input', fill);
      search.addEventListener('keydown', (ev) => ev.stopPropagation());
      pop.append(search, tabs, grid);
      fill();
    }
    emoteBtn.addEventListener('click', () => {
      pop.hidden = !pop.hidden;
      if (!pop.hidden) renderPop();
    });

    // --- feed -----------------------------------------------------------------------------------
    function setStatus(st) {
      const before = `${kickOn()}|${twitchOn()}|${com.status.isBroadcaster}|${com.status.canChat}|${JSON.stringify(com.status.kick || {})}`;
      com.status = st || {};
      const after = `${kickOn()}|${twitchOn()}|${com.status.isBroadcaster}|${com.status.canChat}|${JSON.stringify(com.status.kick || {})}`;
      if (before !== after) {
        if (!(kickOn() && twitchOn()) && !o.multi && filters[0] !== 'all' && filters[0] !== 'mentions') filters = ['all'];
        rerender(() => true);
      }
      // Rebuild the bar and the send row only when what they show changes (a rebuild under the
      // pointer would swallow a click).
      const barKey = `${filters.join()}|${kickOn() && twitchOn()}|${where()}`;
      if (barKey !== lastBar) renderBar();
      const composeKey = `${canSend('twitch')}|${canSend('kick')}|${JSON.stringify((com.status.config || {}).quickMessages || [])}`;
      if (composeKey !== lastCompose && !editingQuick) renderCompose();
    }
    function feed(ch, d) {
      switch (ch) {
        case 'community:status':
          setStatus(d);
          break;
        case 'community:message':
          add(d);
          break;
        case 'community:clear':
          clear(d);
          break;
        case 'community:emotes':
          com.emotes = d.emotes || com.emotes;
          com.kickEmotes = d.kickEmotes || com.kickEmotes;
          com.badges = d.badges || com.badges;
          rerender(() => true);
          break;
        case 'community:look':
          com.users[d.uid] = { paint: d.paint, badge: d.badge };
          rerender((m) => m.userId === d.uid && m.platform !== 'kick');
          break;
        case 'community:pronoun':
          com.pronouns[d.login] = d.pronoun;
          rerender((m) => m.login === d.login && m.platform !== 'kick');
          break;
        default:
          break;
      }
    }
    function load(snap) {
      com.status = snap.status || {};
      com.emotes = snap.emotes || {};
      com.kickEmotes = snap.kickEmotes || {};
      com.badges = snap.badges || com.badges;
      com.users = (snap.looks && snap.looks.users) || {};
      com.pronouns = (snap.looks && snap.looks.pronouns) || {};
      all.length = 0;
      for (const m of snap.recent || []) {
        if (m.platform === 'kick') for (const e of Object.values(m.localEmotes || {})) com.kickSeen[e.name] = e;
        all.push(m);
      }
      buildColumns();
      renderCompose();
    }

    buildColumns();
    return {
      el,
      feed,
      load,
      status: () => com.status,
      scrollToEnd: () => columns.forEach((c) => { c.list.scrollTop = c.list.scrollHeight; }),
      setPaused,
      get paused() { return paused; },
      get filters() { return filters.slice(); },
    };
  }

  root.MetrrChatView = { createChatView };
})(this);
