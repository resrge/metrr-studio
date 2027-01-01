// Metrr community overlays: Chat box, Alerts, Goal bar, Subathon timer, Strata Live Subathon. One page per source;
// Metrr hands it the source's settings with window.metrrWidget(src) and live data with
// window.metrrFeed({ channel, data }).
(() => {
  const C = window.MetrrChat;
  const R = window.MetrrChatRender;
  const root = document.getElementById('root');
  const css = document.createElement('style');
  css.textContent = R.CSS;
  document.head.appendChild(css);

  let src = null;
  const data = {
    emotes: {},
    kickEmotes: {},
    both: false, // Twitch and Kick chat both on: mark each message T or K
    badges: { global: {}, channel: {} },
    users: {},
    pronouns: {},
    recent: [],
    counts: {},
    subathon: null,
    showing: null,
    status: {},
  };

  const rgba = (hex, fallback = '#ffffffff') => {
    const h = String(hex || fallback).replace('#', '').padEnd(8, 'f');
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return `rgba(${n(0)}, ${n(2)}, ${n(4)}, ${(n(6) / 255).toFixed(3)})`;
  };

  function applyStyle() {
    const s = src.style || {};
    const r = document.documentElement.style;
    r.setProperty('--size', `${Math.max(8, Number(s.size) || 32)}px`);
    r.setProperty('--fg', rgba(s.color));
    r.setProperty('--accent', rgba(s.glowColor, '#9146ffff'));
    r.setProperty('--accent2', rgba(s.accent2 || s.glowColor, '#9146ffff'));
    r.setProperty('--bg', s.background ? rgba(s.background, '#00000000') : 'transparent');
    r.setProperty('--bubble', rgba(s.bubble, '#00000073'));
    r.setProperty('--track', rgba(s.track, '#ffffff2e'));
    r.setProperty('--radius', `${Math.max(0, Number(s.radius) || 0)}px`);
    r.setProperty('--font', s.font ? `"${s.font.replace(/"/g, '')}", "Segoe UI", system-ui, sans-serif` : '"Segoe UI", system-ui, sans-serif');
    r.setProperty('--shadow', s.shadow ? `0 2px 6px ${rgba(s.shadowColor, '#000000cc')}` : 'none');
    const outline = Math.max(0, Number(s.outline) || 0);
    r.setProperty('--stroke', outline ? `${outline * 2}px ${rgba(s.outlineColor, '#000000ff')}` : '0');
    root.style.fontWeight = s.bold ? '800' : '';
  }

  // ---------------------------------------------------------------------------
  // Chat box
  // ---------------------------------------------------------------------------
  const FX = ['none', 'crawl', 'fadeTop', 'slide', 'pop', 'typewriter', 'float', 'glow'];
  let chat = null; // { list, nodes: [{ m, node, added }] }
  const MAPS = () => {
    const e = data.emotes;
    const o = [];
    if (src.use7tv !== false) o.push(e.ch7tv);
    if (src.useBttv !== false) o.push(e.chBttv);
    if (src.useFfz !== false) o.push(e.chFfz);
    if (src.use7tv !== false) o.push(e.gl7tv);
    if (src.useBttv !== false) o.push(e.glBttv);
    if (src.useFfz !== false) o.push(e.glFfz);
    return o.filter(Boolean);
  };
  const bots = () => String(src.bots || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
  function chatHidden(m) {
    if (src.platform && src.platform !== 'all' && (m.platform || 'twitch') !== src.platform) return true;
    if (m.kind === 'event' && src.showEvents === false) return true;
    if (src.hideBots !== false && bots().includes(m.login)) return true;
    if (src.hideCommands && /^!\w/.test(m.text || '')) return true;
    return false;
  }
  function renderChatMessage(m) {
    const node = R.renderMessage(m, {
      core: C,
      maps: MAPS(),
      kickMaps: [src.use7tv !== false && data.kickEmotes.ch7tv, src.use7tv !== false && data.emotes.gl7tv].filter(Boolean),
      badges: data.badges,
      look: {
        paint: (uid) => data.users[uid] && data.users[uid].paint,
        badge: (uid) => data.users[uid] && data.users[uid].badge,
        pronoun: (login) => data.pronouns[login] || '',
      },
      opts: { animated: src.animated !== false, badges: src.showBadges !== false, cosmetics: src.cosmetics !== false, pronouns: src.pronouns !== false, background: (src.style && src.style.background) || '#101218ff', times: false, platforms: data.both && src.platformMarks !== false && (!src.platform || src.platform === 'all') },
    });
    if (src.bubbles) node.classList.add('bubble');
    return node;
  }
  function buildChat() {
    root.innerHTML = '';
    const box = document.createElement('div');
    const fx = FX.includes(src.effect) ? src.effect : 'none';
    // The crawl and floating bubbles always come up from the bottom.
    const top = src.from === 'top' && !['crawl', 'float'].includes(fx);
    box.className = `chatbox fx-${fx}${top ? ' top' : ''}`;
    box.style.setProperty('--tilt', `${Math.max(5, Math.min(70, Number(src.crawlTilt) || 30))}deg`);
    box.style.setProperty('--fade', `${Math.max(0, Math.min(90, Number(src.fadeDepth ?? 45)))}%`);
    box.style.setProperty('--float', `${Math.max(3, Math.min(30, Number(src.floatSeconds) || 9))}s`);
    const bg = document.createElement('div');
    bg.className = 'bg';
    const lane = document.createElement('div');
    lane.className = 'lane';
    const list = document.createElement('div');
    list.className = 'list';
    lane.append(list);
    box.append(bg, lane);
    root.appendChild(box);
    chat = { box, list, nodes: [], fx, top };
    data.recent.forEach((m) => addChat(m, true));
  }
  function addChat(m, quiet) {
    if (!chat || chatHidden(m)) return;
    const entry = { m, node: renderChatMessage(m), added: quiet ? m.time || Date.now() : Date.now() };
    if (quiet) entry.node.style.animation = 'none';
    const fade = Number(src.fadeAfter) || 0;
    if (fade && Date.now() - entry.added > fade * 1000) return;
    if (chat.fx === 'float') return floatChat(entry, quiet);
    const before = chat.list.offsetHeight;
    if (chat.top) chat.list.prepend(entry.node);
    else chat.list.appendChild(entry.node);
    chat.nodes.push(entry);
    const max = Math.max(1, Number(src.maxMessages) || 30);
    while (chat.nodes.length > max) chat.nodes.shift().node.remove();
    // and whatever no longer fits (the crawl leans back, so more fits before it's out of sight)
    const room = chat.box.clientHeight * (chat.fx === 'crawl' ? 1.8 : 1);
    while (chat.nodes.length > 1 && chat.list.offsetHeight > room) chat.nodes.shift().node.remove();
    // Smooth scroll: the list starts where it was and glides up by the new message's height.
    if (!quiet && !chat.top && (chat.fx === 'crawl' || chat.fx === 'fadeTop' || src.smooth)) {
      const grew = Math.max(0, Math.min(entry.node.offsetHeight + 8, chat.list.offsetHeight - before + 2));
      chat.list.style.transition = 'none';
      chat.list.style.translate = `0 ${grew}px`;
      void chat.list.offsetHeight;
      chat.list.style.transition = '';
      chat.list.style.translate = '0 0';
    }
    if (fade) {
      setTimeout(() => {
        entry.node.classList.add('gone');
        setTimeout(() => {
          entry.node.remove();
          chat.nodes = chat.nodes.filter((x) => x !== entry);
        }, 650);
      }, Math.max(0, fade * 1000 - (Date.now() - entry.added)));
    }
  }
  /** Float: each message rises from the bottom on its own and fades away near the top. Messages
   *  take turns in side-by-side lanes and wait until the one before has moved out of the way. */
  function floatChat(entry, quiet, tries = 0) {
    if (quiet || !chat) return; // old messages don't float up all at once
    const n = entry.node;
    const lanes = chat.box.clientWidth > 900 ? 3 : 2;
    chat.lanes = chat.lanes || [];
    if (!n.classList.contains('floater')) {
      n.classList.add('floater');
      n.style.width = `${96 / lanes - 2}%`;
      n.style.visibility = 'hidden';
      chat.list.appendChild(n); // measured before it starts
    }
    const h = n.offsetHeight;
    const bottom = chat.list.getBoundingClientRect().bottom;
    let best = -1;
    let bestGap = -Infinity;
    for (let i = 0; i < lanes; i++) {
      const last = chat.lanes[i];
      const gap = last && last.isConnected ? bottom - last.getBoundingClientRect().bottom - last.offsetHeight : Infinity;
      if (gap > bestGap) { bestGap = gap; best = i; }
    }
    if (bestGap < 6 && tries < 40) {
      setTimeout(() => floatChat(entry, false, tries + 1), 150); // all lanes busy: wait a moment
      return;
    }
    chat.lanes[best] = n;
    n.style.left = `${2 + best * (96 / lanes)}%`;
    n.style.visibility = '';
    n.style.animation = '';
    void h;
    chat.nodes.push(entry);
    const max = Math.max(1, Number(src.maxMessages) || 30);
    while (chat.nodes.length > max) chat.nodes.shift().node.remove();
    const secs = Math.max(3, Math.min(30, Number(src.floatSeconds) || 9));
    setTimeout(() => {
      n.remove();
      if (chat) chat.nodes = chat.nodes.filter((x) => x !== entry);
    }, secs * 1000 + 100);
  }
  function clearChat(t) {
    if (!chat) return;
    chat.nodes = chat.nodes.filter((e) => {
      const hit = (!t.platform || (e.m.platform || 'twitch') === t.platform) && (t.all || (t.id && e.m.id === t.id) || (t.login && e.m.login === t.login) || (t.userId && e.m.userId === t.userId));
      if (hit) e.node.remove();
      return !hit;
    });
  }
  function relook(test) {
    if (!chat) return;
    chat.nodes.forEach((e) => {
      if (!test(e.m)) return;
      const fresh = renderChatMessage(e.m);
      fresh.style.animation = 'none';
      if (e.node.classList.contains('gone')) fresh.classList.add('gone');
      e.node.replaceWith(fresh);
      e.node = fresh;
    });
  }

  // ---------------------------------------------------------------------------
  // Alerts
  // ---------------------------------------------------------------------------
  let alertShown = null;
  let alertTimer = null;
  const fileUrl = (p) => (/^[a-z]+:/i.test(p) && !/^[a-zA-Z]:[\\/]/.test(p) ? p : `file:///${String(p).replace(/\\/g, '/').replace(/^\/+/, '')}`);
  function esc(t) {
    return String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }
  function showAlert(a) {
    clearTimeout(alertTimer);
    if (!a || a.until < Date.now()) {
      const card = root.querySelector('.alert');
      if (card && !card.classList.contains('out')) {
        card.classList.add('out');
        alertTimer = setTimeout(() => { if (!alertShown) root.innerHTML = ''; }, 460);
      }
      alertShown = null;
      return;
    }
    if (alertShown && alertShown.id === a.id) return;
    alertShown = a;
    root.innerHTML = '';
    const card = document.createElement('div');
    card.className = `alert in-${src.animation || 'pop'}`;
    if (a.image) {
      const isVideo = /\.(webm|mp4|mov)$/i.test(a.image);
      const media = document.createElement(isVideo ? 'video' : 'img');
      media.src = fileUrl(a.image);
      if (isVideo) Object.assign(media, { autoplay: true, muted: true, loop: true, playsInline: true });
      card.appendChild(media);
    }
    const text = document.createElement('div');
    text.className = 'a-text';
    // highlight the name and the amount in the accent colour
    let html = esc(a.text);
    if (a.name) html = html.split(esc(a.name)).join(`<b>${esc(a.name)}</b>`);
    // the amount, as a whole number only (a 1 inside "12 months" stays plain)
    const amount = a.amount != null ? Number(a.amount).toLocaleString() : '';
    if (amount && a.amount > 1) html = html.replace(new RegExp(`(^|[^\\d,])(${String(a.amount)}|${amount.replace(/,/g, ',')})(?![\\d,])`), '$1<b>$2</b>');
    text.innerHTML = html;
    card.appendChild(text);
    if (a.message && src.showMessage !== false) {
      const msg = document.createElement('div');
      msg.className = 'a-msg';
      C.tokenize(a.message, '', MAPS()).forEach((p) => {
        if (p.type === 'emote') {
          const im = document.createElement('img');
          im.src = p.emote.url;
          im.style.height = '1.4em';
          im.style.verticalAlign = 'middle';
          msg.appendChild(im);
        } else msg.appendChild(document.createTextNode(p.text));
      });
      card.appendChild(msg);
    }
    root.appendChild(card);
    alertTimer = setTimeout(() => showAlert(null), Math.max(0, a.until - Date.now()));
  }

  // ---------------------------------------------------------------------------
  // Goal bar
  // ---------------------------------------------------------------------------
  function goalValue(type = src.goalType) {
    const c = data.counts || {};
    switch (type) {
      case 'subs':
        return c.subs ?? c.newSubs ?? 0;
      case 'bits':
        return c.bits || 0;
      case 'follows':
        return c.follows || 0;
      case 'newSubs':
        return c.newSubs || 0;
      default:
        return c.followers ?? c.follows ?? 0;
    }
  }
  function drawGoal() {
    let g = root.querySelector('.goal');
    if (!g) {
      root.innerHTML = '<div class="goal"><div class="g-head"><span class="g-title"></span><span class="g-num"></span></div><div class="g-bar"><div class="g-fill"></div></div></div>';
      g = root.querySelector('.goal');
    }
    const target = Math.max(1, Number(src.target) || 100);
    const v = goalValue();
    g.querySelector('.g-title').textContent = src.text || 'Goal';
    g.querySelector('.g-num').textContent = `${v.toLocaleString()} / ${target.toLocaleString()}`;
    g.querySelector('.g-fill').style.width = `${Math.min(100, (v / target) * 100)}%`;
    g.classList.toggle('done', v >= target);
  }

  // ---------------------------------------------------------------------------
  // Strata Live Subathon (0.23): the graphic designed in Strata, drawn here with the live
  // timer and count (strata-subathon.js is Strata's own generator)
  // ---------------------------------------------------------------------------
  let strataKey = '';
  function hms(sec) {
    const s = Math.max(0, Math.floor(sec)), pad = (n) => String(n).padStart(2, '0');
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  }
  function drawStrataSubathon() {
    const S = window.StrataSubathon;
    if (!S || !src.subathon) return;
    let cv = root.querySelector('canvas.strata-sub');
    if (!cv) {
      root.innerHTML = '<canvas class="strata-sub"></canvas>';
      cv = root.querySelector('canvas.strata-sub');
      cv.style.cssText = 'position:absolute; inset:0; width:100%; height:100%; object-fit:contain;';
      strataKey = '';
    }
    const st = data.subathon || {};
    const left = st.started ? (st.running && st.endsAt ? (st.endsAt - Date.now()) / 1000 : st.remaining || 0) : null;
    const timer = left == null ? src.subathon.timer || '00:00:00' : left <= 0 ? src.doneText || '00:00:00' : hms(left);
    const current = src.countFrom === 'strata' ? Number(src.subathon.current) || 0 : (Number(src.countStart) || 0) + Number(goalValue(src.countFrom || 'newSubs') || 0);
    const key = `${timer}|${current}|${JSON.stringify(src.subathon)}`;
    if (key === strataKey) return;
    strataKey = key;
    S.render(S.subathonTemplate({ ...src.subathon, current, timer }), cv);
  }

  // ---------------------------------------------------------------------------
  // Subathon timer
  // ---------------------------------------------------------------------------
  let tick = null;
  let lastLeft = null;
  let lastStarted = false;
  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  }
  function drawSubathon() {
    let box = root.querySelector('.subathon');
    if (!box) {
      root.innerHTML = '<div class="subathon"><div class="s-time"></div><div class="s-label"></div></div>';
      box = root.querySelector('.subathon');
    }
    const st = data.subathon || { running: false, remaining: 0 };
    const left = st.running && st.endsAt ? (st.endsAt - Date.now()) / 1000 : st.remaining || 0;
    box.querySelector('.s-time').textContent = fmt(left);
    box.querySelector('.s-label').textContent = !st.started ? '' : left <= 0 ? src.doneText || 'Subathon over!' : st.running ? src.text || '' : 'Paused';
    box.classList.toggle('paused', !st.running);
    if (lastLeft !== null && lastStarted && st.started && left - lastLeft > 5) {
      const plus = document.createElement('div');
      plus.className = 's-add';
      plus.textContent = `+${fmt(left - lastLeft)}`;
      box.appendChild(plus);
      setTimeout(() => plus.remove(), 2300);
    }
    lastLeft = left;
    lastStarted = Boolean(st.started);
  }

  // ---------------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------------
  let kind = '';
  function build() {
    clearInterval(tick);
    if (kind === 'chatbox') buildChat();
    else {
      chat = null;
      root.innerHTML = '';
    }
    if (kind === 'alerts') {
      alertShown = null;
      showAlert(data.showing);
    }
    if (kind === 'goal') drawGoal();
    if (kind === 'subathon') {
      lastLeft = null;
      lastStarted = false;
      drawSubathon();
      tick = setInterval(drawSubathon, 250);
    }
    if (kind === 'strata-subathon') {
      strataKey = '';
      drawStrataSubathon();
      tick = setInterval(drawStrataSubathon, 250);
    }
  }

  window.metrrWidget = (next) => {
    const rebuild = !src || next.widget !== kind || JSON.stringify(src) !== JSON.stringify(next);
    src = next;
    kind = next.widget;
    applyStyle();
    if (rebuild) build();
  };

  window.metrrFeed = ({ channel, data: d }) => {
    switch (channel) {
      case 'community:snapshot':
        data.emotes = d.emotes || {};
        data.kickEmotes = d.kickEmotes || {};
        data.both = Boolean(d.status && d.status.channel && d.status.kick && d.status.kick.channel);
        data.badges = d.badges || data.badges;
        data.users = (d.looks && d.looks.users) || {};
        data.pronouns = (d.looks && d.looks.pronouns) || {};
        data.recent = d.recent || [];
        data.counts = (d.status && d.status.counts) || {};
        data.subathon = d.status && d.status.subathon;
        data.showing = d.showing;
        if (src) build();
        break;
      case 'community:emotes':
        data.emotes = d.emotes || data.emotes;
        data.kickEmotes = d.kickEmotes || data.kickEmotes;
        data.badges = d.badges || data.badges;
        if (kind === 'chatbox') relook(() => true);
        break;
      case 'community:message':
        data.recent.push(d);
        if (data.recent.length > 100) data.recent.shift();
        if (kind === 'chatbox') addChat(d);
        break;
      case 'community:clear':
        data.recent = data.recent.filter((m) => (d.platform && (m.platform || 'twitch') !== d.platform) || !(d.all || m.id === d.id || m.login === d.login || (d.userId && m.userId === d.userId)));
        clearChat(d);
        break;
      case 'community:look':
        data.users[d.uid] = { paint: d.paint, badge: d.badge };
        if (kind === 'chatbox') relook((m) => m.userId === d.uid);
        break;
      case 'community:pronoun':
        data.pronouns[d.login] = d.pronoun;
        if (kind === 'chatbox') relook((m) => m.login === d.login);
        break;
      case 'community:alert':
        data.showing = d;
        if (kind === 'alerts') showAlert(d);
        break;
      case 'community:counts':
        data.counts = d;
        if (kind === 'goal') drawGoal();
        if (kind === 'strata-subathon') drawStrataSubathon();
        break;
      case 'community:subathon':
        data.subathon = d;
        if (kind === 'subathon') drawSubathon();
        if (kind === 'strata-subathon') drawStrataSubathon();
        break;
      case 'community:status': {
        const both = Boolean(d.channel && d.kick && d.kick.channel);
        if (both !== data.both) {
          data.both = both;
          if (kind === 'chatbox') relook(() => true);
        }
        data.counts = d.counts || data.counts;
        data.subathon = d.subathon || data.subathon;
        if (kind === 'goal') drawGoal();
        break;
      }
      default:
        break;
    }
  };
})();
