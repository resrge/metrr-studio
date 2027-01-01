// Community: everything your chat and viewers do, in one place (main process).
//
//   Chat     read anonymously from Twitch IRC (works signed out too); sending, replies and mod
//            actions go through the Twitch API as the signed-in account.
//   Look     Twitch / 7TV / BetterTTV / FrankerFaceZ emotes, Twitch badges (api.ivr.fi), 7TV
//            badges + name paints and pronouns (shared/chat-cosmetics.js).
//   Events   follows, subs, resubs, gift subs, bits and raids from Twitch EventSub (WebSocket
//            transport, so no server). Kept in a list you can replay from.
//   Alerts   one queue: each alert plays its sound through the engine and shows on every Alerts
//            source at the same moment, one after another.
//   Goals    follower / sub totals from Twitch plus this stream's bits; the subathon timer.
//
// The UI and the overlay pages get updates through the `emit(channel, data)` callback.

const fs = require('node:fs');
const path = require('node:path');
const C = require('./shared/chat-core');
const { KickChat } = require('./kick-chat');
const { KickAlerts } = require('./kick-alerts');
const { Cosmetics } = require('./shared/chat-cosmetics');

const CHAT_SCOPES = ['user:write:chat', 'user:read:emotes', 'moderator:manage:chat_messages', 'moderator:manage:banned_users'];
const EVENT_SCOPES = ['moderator:read:followers', 'channel:read:subscriptions', 'bits:read'];
const SCOPES = [...CHAT_SCOPES, ...EVENT_SCOPES];

const EVENT_TYPES = ['follow', 'sub', 'resub', 'gift', 'bits', 'raid', 'kicks'];

const DEFAULT_CONFIG = {
  channel: '', // used when you're not signed in with Twitch
  kickChannel: '', // Kick chat to show alongside (your own when you're signed in with Kick)
  kickChatroomId: 0, // only when Kick won't say where the chat is
  quickMessages: ['!discord', '!socials', 'Thanks for the follow! 💜'],
  alerts: {
    follow: { on: true, text: '{name} just followed!', sound: '', volume: 0.8, image: '', duration: 5, min: 0 },
    sub: { on: true, text: '{name} just subscribed!', sound: '', volume: 0.8, image: '', duration: 7, min: 0 },
    resub: { on: true, text: '{name} resubscribed for {months} months!', sound: '', volume: 0.8, image: '', duration: 7, min: 0 },
    gift: { on: true, text: '{name} gifted {amount} subs!', sound: '', volume: 0.8, image: '', duration: 7, min: 1 },
    bits: { on: true, text: '{name} cheered {amount} bits!', sound: '', volume: 0.8, image: '', duration: 6, min: 1 },
    raid: { on: true, text: '{name} is raiding with {amount} viewers!', sound: '', volume: 0.8, image: '', duration: 8, min: 1 },
    kicks: { on: true, text: '{name} sent {amount} Kicks!', sound: '', volume: 0.8, image: '', duration: 6, min: 1 },
  },
  gapSeconds: 1,
  subathon: { follow: 0, sub: 300, gift: 300, bits100: 60, raid: 0, capHours: 0 },
};

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

/** Fill in missing fields (new settings in later versions) and clamp the rest. */
function cleanConfig(raw) {
  const c = clone(DEFAULT_CONFIG);
  const r = raw && typeof raw === 'object' ? raw : {};
  c.channel = String(r.channel || '').trim().replace(/^.*twitch\.tv\//i, '').replace(/^[@#]/, '').toLowerCase().slice(0, 40);
  for (const t of EVENT_TYPES) {
    const a = (r.alerts && r.alerts[t]) || {};
    const d = c.alerts[t];
    c.alerts[t] = {
      on: a.on === undefined ? d.on : Boolean(a.on),
      text: typeof a.text === 'string' ? a.text.slice(0, 200) : d.text,
      sound: typeof a.sound === 'string' ? a.sound : '',
      volume: Math.max(0, Math.min(1, Number(a.volume ?? d.volume) || 0)),
      image: typeof a.image === 'string' ? a.image : '',
      duration: Math.max(2, Math.min(30, Number(a.duration) || d.duration)),
      min: Math.max(0, Math.floor(Number(a.min ?? d.min) || 0)),
    };
  }
  c.kickChannel = String(r.kickChannel || '').trim().replace(/^.*kick\.com\//i, '').replace(/^[@#]/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  c.kickChatroomId = Math.max(0, Math.floor(Number(r.kickChatroomId) || 0));
  if (Array.isArray(r.quickMessages)) c.quickMessages = r.quickMessages.map((q) => String(q || '').trim().slice(0, 500)).filter(Boolean).slice(0, 12);
  c.gapSeconds = Math.max(0, Math.min(10, Number(r.gapSeconds ?? c.gapSeconds) || 0));
  const s = r.subathon || {};
  for (const k of Object.keys(c.subathon)) c.subathon[k] = Math.max(0, Math.min(36000, Number(s[k] ?? c.subathon[k]) || 0));
  return c;
}

/** The alert's words: {name}, {amount}, {months}, {tier}. */
function alertText(template, ev) {
  return String(template || '')
    .replace(/\{name\}/g, ev.name || 'Someone')
    .replace(/\{amount\}/g, String(ev.amount ?? ''))
    .replace(/\{months\}/g, String(ev.months ?? ''))
    .replace(/\{tier\}/g, String(ev.tier ?? ''));
}

/** EventSub notification → a Metrr event (null for ones we don't show). */
function fromEventSub(type, e, id) {
  const base = { id: id || `${type}-${Date.now()}-${Math.random()}`, at: Date.now() };
  const tier = (t) => (t === '3000' ? 3 : t === '2000' ? 2 : 1);
  switch (type) {
    case 'channel.follow':
      return { ...base, type: 'follow', name: e.user_name || e.user_login, login: e.user_login };
    case 'channel.subscribe':
      if (e.is_gift) return null; // the gifter's alert covers these
      return { ...base, type: 'sub', name: e.user_name || e.user_login, login: e.user_login, tier: tier(e.tier), amount: 1 };
    case 'channel.subscription.message':
      return { ...base, type: 'resub', name: e.user_name || e.user_login, login: e.user_login, tier: tier(e.tier), months: e.cumulative_months || 1, amount: 1, message: (e.message && e.message.text) || '' };
    case 'channel.subscription.gift':
      return { ...base, type: 'gift', name: e.is_anonymous ? 'Anonymous' : e.user_name || e.user_login, login: e.user_login || '', tier: tier(e.tier), amount: e.total || 1 };
    case 'channel.cheer':
      return { ...base, type: 'bits', name: e.is_anonymous ? 'Anonymous' : e.user_name || e.user_login, login: e.user_login || '', amount: e.bits || 0, message: e.message || '' };
    case 'channel.raid':
      return { ...base, type: 'raid', name: e.from_broadcaster_user_name || e.from_broadcaster_user_login, login: e.from_broadcaster_user_login, amount: e.viewers || 0 };
    default:
      return null;
  }
}

/** Seconds a subathon gains from one event. */
function subathonSeconds(rules, ev) {
  switch (ev.type) {
    case 'follow':
      return rules.follow;
    case 'sub':
    case 'resub':
      return rules.sub * (ev.tier || 1);
    case 'gift':
      return rules.gift * (ev.amount || 1) * (ev.tier || 1);
    case 'bits':
    case 'kicks': // Kick's own currency, worth the same as bits (100 = a dollar)
      return Math.floor(((ev.amount || 0) / 100) * rules.bits100);
    case 'raid':
      return rules.raid;
    default:
      return 0;
  }
}

class Community {
  /**
   * @param {object} o
   * @param {string} o.dir                     where community.json and events.json live
   * @param {() => object|null} o.twitchToken  { access, userId, login, scopes } or null
   * @param {() => Promise<object>} o.freshToken
   * @param {string} o.clientId
   * @param {(channel: string, data: any) => void} o.emit
   * @param {(file: string, volume: number) => void} o.playSound
   * @param {typeof fetch} [o.fetch]
   * @param {typeof WebSocket} [o.WebSocket]
   */
  constructor(o) {
    this.o = o;
    this.fetch = o.fetch || globalThis.fetch;
    this.WS = o.WebSocket || globalThis.WebSocket;
    this.config = cleanConfig(null);
    this.events = [];
    this.subathon = { endsAt: null, remaining: 0, running: false, startedAt: null };
    this.loaded = false;
    this.channel = '';
    this.roomId = '';
    this.chat = null;
    this.emotes = { ch7tv: {}, chBttv: {}, chFfz: {}, gl7tv: {}, glBttv: {}, glFfz: {}, twitchUser: {} };
    this.badges = { global: {}, channel: {} };
    this.recent = []; // last chat messages, for pages that load later
    this.counts = { followers: null, subs: null, bits: 0, follows: 0, newSubs: 0 };
    this.queue = [];
    this.showing = null;
    this.eventsub = null;
    this.eventsubState = 'off';
    this.seen = new Set();
    this.cosmetics = new Cosmetics((uid) => this.emit('community:look', { uid, paint: this.cosmetics.paintFor(uid), badge: this.cosmetics.badgeFor(uid) }));
    this.cosmetics.WebSocket = this.WS;
    this.cosmetics.fetch = this.fetch;
    this.kickEmotes = { ch7tv: {} };
    this.kickSlug = '';
    this.kick = new KickChat({
      fetch: o.kickFetch || this.fetch,
      WebSocket: this.WS,
      onMessage: (m) => this.onKickMessage(m),
      onClear: (t) => {
        this.recent = this.recent.filter((m) => m.platform !== 'kick' || !(t.all || m.id === t.id || m.login === t.login));
        this.emit('community:clear', t);
      },
      onState: (state, info) => {
        if (state === 'joined' && this.kick.info) this.kickJoined();
        this.emit('community:status', this.status());
      },
    });
    // Kick alerts (0.24): your own channel's, when you're signed in with Kick.
    this.kickAlerts = new KickAlerts({
      helper: () => (o.kickHelper ? o.kickHelper() : ''),
      call: (fn) => (o.kickWith ? o.kickWith(fn) : Promise.reject(new Error('Not signed in with Kick'))),
      kickApi: (tok, method, p, body) => o.kickApi(tok, method, p, body),
      fetch: (url, opts) => this.fetch(url, opts),
      onEvent: (e) => this.addEvent(e),
      onState: () => this.emit('community:status', this.status()),
    });
  }

  // --- storage ------------------------------------------------------------------------------------
  /** Read the saved settings, events and subathon (once, after the app is ready). */
  load() {
    if (this.loaded) return;
    this.loaded = true;
    this.config = cleanConfig(this.read('community.json'));
    this.events = (this.read('events.json') || []).slice(-200);
    const st = this.read('subathon.json') || {};
    this.subathon = { endsAt: st.endsAt || null, remaining: st.remaining || 0, running: Boolean(st.running && st.endsAt), startedAt: st.startedAt || null };
  }
  dir() {
    return typeof this.o.dir === 'function' ? this.o.dir() : this.o.dir;
  }
  read(name) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir(), name), 'utf8'));
    } catch {
      return null;
    }
  }
  write(name, data) {
    try {
      fs.mkdirSync(this.dir(), { recursive: true });
      fs.writeFileSync(path.join(this.dir(), name), JSON.stringify(data));
    } catch {
      /* disk full or read-only: not worth crashing over */
    }
  }
  emit(ch, data) {
    try {
      this.o.emit(ch, data);
    } catch {
      /* window closing */
    }
  }

  // --- status -------------------------------------------------------------------------------------
  /** Which Twitch permissions the sign-in is missing for chatting and alerts. */
  missingScopes() {
    const tok = this.o.twitchToken();
    if (!tok) return SCOPES;
    const have = new Set(tok.scopes || []);
    return SCOPES.filter((s) => !have.has(s));
  }

  status() {
    this.load();
    const tok = this.o.twitchToken();
    return {
      channel: this.channel,
      roomId: this.roomId,
      signedIn: Boolean(tok),
      login: tok?.login || '',
      canChat: Boolean(tok) && CHAT_SCOPES.every((s) => (tok.scopes || []).includes(s)),
      canAlerts: Boolean(tok) && EVENT_SCOPES.every((s) => (tok.scopes || []).includes(s)),
      isBroadcaster: Boolean(tok && this.roomId && tok.userId === this.roomId),
      eventsub: this.eventsubState,
      chat: this.chatState || 'off',
      config: this.config,
      counts: this.counts,
      subathon: this.subathonState(),
      kick: this.kickStatus(),
    };
  }

  /** Kick chat: which channel, connected or not, and what the Kick sign-in allows. */
  kickStatus() {
    const tok = this.o.kickToken ? this.o.kickToken() : null;
    const scopes = (tok && tok.scopes) || [];
    const mine = Boolean(tok && this.kick.info && String(tok.userId) === String(this.kick.info.userId));
    return {
      channel: this.kick.slug,
      state: this.kick.state,
      error: this.kick.error,
      signedIn: Boolean(tok),
      login: (tok && tok.login) || '',
      canChat: Boolean(tok && this.kick.info && scopes.includes('chat:write')),
      canMod: mine && scopes.includes('moderation:ban'),
      canDelete: mine && scopes.includes('moderation:chat_message:manage'),
      isBroadcaster: mine,
      userId: (this.kick.info && this.kick.info.userId) || '',
      alerts: this.kickAlerts ? this.kickAlerts.state : 'off',
      alertsMessage: this.kickAlerts ? this.kickAlerts.message : '',
    };
  }

  snapshot() {
    return { status: this.status(), emotes: this.emotes, kickEmotes: this.kickEmotes, badges: this.badges, recent: this.recent.slice(-60), events: this.events.slice(-60), showing: this.showing, looks: this.looks() };
  }

  looks() {
    const out = {};
    const ids = new Set([...Object.keys(this.cosmetics.paintOf), ...Object.keys(this.cosmetics.badgeOf)]);
    for (const uid of ids) out[uid] = { paint: this.cosmetics.paintFor(uid), badge: this.cosmetics.badgeFor(uid) };
    return { users: out, pronouns: { ...this.cosmetics.pronouns.of } };
  }

  setConfig(raw) {
    this.load();
    const before = [this.config.channel, this.config.kickChannel, this.config.kickChatroomId].join('|');
    this.config = cleanConfig(raw);
    this.write('community.json', this.config);
    if (before !== [this.config.channel, this.config.kickChannel, this.config.kickChatroomId].join('|')) {
      if (raw && raw.kickChannel !== undefined) this.kickSlug = '';
      this.start();
    }
    this.emit('community:status', this.status());
    return this.config;
  }

  // --- start / stop -------------------------------------------------------------------------------
  /** (Re)connect to the channel you're signed in as, or the one set in Settings. */
  start() {
    this.load();
    const tok = this.o.twitchToken();
    const channel = (tok?.login || this.config.channel || '').toLowerCase();
    if (channel !== this.channel) {
      this.channel = channel;
      this.roomId = '';
      this.recent = [];
      this.badges.channel = {};
      Object.assign(this.emotes, { ch7tv: {}, chBttv: {}, chFfz: {}, twitchUser: {} });
      this.connectChat();
    }
    if (!this.globalsLoaded) {
      this.globalsLoaded = true;
      this.loadGlobals();
    }
    this.connectEventSub();
    this.startKick();
    this.emit('community:status', this.status());
  }

  /** Kick chat: the channel set in Settings, or your own when you're signed in with Kick. */
  async startKick() {
    if (this.o.kickToken && this.o.kickToken() && this.o.kickApi) this.kickAlerts.start();
    else this.kickAlerts.stop();
    let slug = this.config.kickChannel;
    if (!slug && this.o.kickToken && this.o.kickToken() && this.o.kickCall) {
      if (!this.kickSlug) {
        try {
          const j = await this.o.kickCall('GET', '/channels');
          this.kickSlug = String((j && j.data && j.data[0] && j.data[0].slug) || '').toLowerCase();
        } catch {
          this.kickSlug = '';
        }
      }
      slug = this.kickSlug;
    }
    if (!slug) {
      if (this.kick.slug) {
        this.kick.stop();
        this.kick.slug = '';
        this.kick.setState('off');
        this.dropKick();
      }
      return;
    }
    if (slug === this.kick.slug && this.kick.state !== 'error' && this.kick.state !== 'off') return;
    this.dropKick();
    this.kick.connect(slug, this.config.kickChatroomId || 0);
  }

  dropKick() {
    this.recent = this.recent.filter((m) => m.platform !== 'kick');
    this.kickEmotes = { ch7tv: {} };
  }

  onKickMessage(m) {
    this.recent.push(m);
    if (this.recent.length > 200) this.recent.shift();
    this.emit('community:message', m);
  }

  async kickJoined() {
    const info = this.kick.info;
    // Typed-in chatroom: ask Kick's official API who the channel belongs to (for 7TV and sending).
    if (!info.userId && this.o.kickToken && this.o.kickToken() && this.o.kickCall) {
      try {
        const j = await this.o.kickCall('GET', `/channels?slug=${encodeURIComponent(this.kick.slug)}`);
        info.userId = String((j && j.data && j.data[0] && j.data[0].broadcaster_user_id) || '');
      } catch {
        /* reading still works */
      }
      this.emit('community:status', this.status());
    }
    this.loadKickEmotes(info.userId);
  }

  /** 7TV emotes the channel set up for Kick. */
  async loadKickEmotes(kickUserId) {
    if (!kickUserId) return;
    try {
      const j = await this.getJson(`https://7tv.io/v3/users/kick/${encodeURIComponent(kickUserId)}`);
      this.kickEmotes = { ch7tv: C.from7tv((j && j.emote_set && j.emote_set.emotes) || []) };
    } catch {
      this.kickEmotes = { ch7tv: {} };
    }
    this.emit('community:emotes', { emotes: this.emotes, kickEmotes: this.kickEmotes, badges: this.badges });
  }

  stop() {
    this.chatStop = true;
    if (this.chat) try { this.chat.close(); } catch { /* closed */ }
    this.chat = null;
    this.kick.stop();
    this.kickAlerts.stop();
    this.stopEventSub();
    this.cosmetics.stop();
    clearTimeout(this.alertTimer);
    clearInterval(this.refreshTimer);
  }

  // --- chat ---------------------------------------------------------------------------------------
  connectChat() {
    clearTimeout(this.chatRetry);
    if (this.chat) {
      const old = this.chat;
      this.chat = null;
      try { old.close(); } catch { /* closed */ }
    }
    const channel = this.channel;
    if (!channel) {
      this.chatState = 'off';
      return;
    }
    this.chatStop = false;
    this.chatState = 'connecting';
    let ws;
    try {
      ws = new this.WS('wss://irc-ws.chat.twitch.tv:443');
    } catch {
      return this.retryChat();
    }
    this.chat = ws;
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
      ws.send(`JOIN #${channel}`);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split('\r\n')) if (line) this.onIrc(C.parseIrc(line), ws);
    };
    ws.onclose = () => {
      if (this.chat === ws && !this.chatStop) this.retryChat();
    };
    ws.onerror = () => {};
  }

  retryChat() {
    this.chatState = 'offline';
    this.emit('community:status', this.status());
    this.chatTries = Math.min((this.chatTries || 0) + 1, 6);
    this.chatRetry = setTimeout(() => this.connectChat(), Math.min(30000, 1000 * 2 ** (this.chatTries - 1)));
  }

  onIrc(p, ws) {
    switch (p.command) {
      case 'PING':
        ws.send(`PONG :${p.text || 'tmi.twitch.tv'}`);
        break;
      case 'RECONNECT':
        ws.close();
        break;
      case 'JOIN':
        this.chatTries = 0;
        this.chatState = 'joined';
        this.emit('community:status', this.status());
        break;
      case 'ROOMSTATE': {
        const id = p.tags['room-id'];
        if (id && id !== this.roomId) {
          this.roomId = id;
          this.loadChannel();
          this.cosmetics.listen(id);
          this.connectEventSub();
          clearInterval(this.refreshTimer);
          this.refreshTimer = setInterval(() => this.loadChannel(), 10 * 60 * 1000);
          this.emit('community:status', this.status());
        }
        break;
      }
      case 'PRIVMSG':
      case 'USERNOTICE': {
        const m = C.toMessage(p, this.channel);
        if (!m) return;
        m.platform = 'twitch';
        if (m.kind === 'chat') {
          this.cosmetics.lookup(m.login);
          this.cosmetics.pronounLookup(m.login, (login) => this.emit('community:pronoun', { login, pronoun: this.cosmetics.pronouns.of[login] }));
        }
        this.recent.push(m);
        if (this.recent.length > 200) this.recent.shift();
        this.emit('community:message', m);
        break;
      }
      case 'CLEARCHAT': {
        const target = p.text ? { login: p.text.toLowerCase(), userId: p.tags['target-user-id'] || '', platform: 'twitch' } : { all: true, platform: 'twitch' };
        this.recent = this.recent.filter((m) => m.platform === 'kick' || (!target.all && m.login !== target.login && m.userId !== target.userId));
        this.emit('community:clear', target);
        break;
      }
      case 'CLEARMSG': {
        const id = p.tags['target-msg-id'];
        this.recent = this.recent.filter((m) => m.id !== id);
        this.emit('community:clear', { id, platform: 'twitch' });
        break;
      }
      default:
        break;
    }
  }

  // --- emotes and badges --------------------------------------------------------------------------
  async getJson(url) {
    try {
      const r = await this.fetch(url);
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  }

  async loadGlobals() {
    const [s, b, f, badges] = await Promise.all([
      this.getJson('https://7tv.io/v3/emote-sets/global'),
      this.getJson('https://api.betterttv.net/3/cached/emotes/global'),
      this.getJson('https://api.frankerfacez.com/v1/set/global'),
      this.getJson('https://api.ivr.fi/v2/twitch/badges/global'),
    ]);
    this.emotes.gl7tv = C.from7tv(s && s.emotes);
    this.emotes.glBttv = C.fromBttv(b);
    const sets = {};
    for (const id of (f && f.default_sets) || []) if (f.sets[id]) sets[id] = f.sets[id];
    this.emotes.glFfz = C.fromFfz(sets);
    this.badges.global = badgeMap(badges);
    this.emit('community:emotes', { emotes: this.emotes, kickEmotes: this.kickEmotes, badges: this.badges });
  }

  async loadChannel() {
    const id = this.roomId;
    if (!id) return;
    const [s, b, f, badges] = await Promise.all([
      this.getJson(`https://7tv.io/v3/users/twitch/${id}`),
      this.getJson(`https://api.betterttv.net/3/cached/users/twitch/${id}`),
      this.getJson(`https://api.frankerfacez.com/v1/room/id/${id}`),
      this.getJson(`https://api.ivr.fi/v2/twitch/badges/channel?login=${encodeURIComponent(this.channel)}`),
    ]);
    if (id !== this.roomId) return;
    this.emotes.ch7tv = C.from7tv(s && s.emote_set && s.emote_set.emotes);
    this.emotes.chBttv = C.fromBttv([...((b && b.channelEmotes) || []), ...((b && b.sharedEmotes) || [])]);
    this.emotes.chFfz = C.fromFfz(f && f.sets);
    this.badges.channel = badgeMap(badges);
    await this.loadUserEmotes();
    await this.refreshTotals();
    this.emit('community:emotes', { emotes: this.emotes, kickEmotes: this.kickEmotes, badges: this.badges });
  }

  async loadUserEmotes() {
    const tok = this.o.twitchToken();
    if (!tok || !(tok.scopes || []).includes('user:read:emotes')) return;
    const all = {};
    let after = '';
    try {
      for (let page = 0; page < 15; page++) {
        const j = await this.api('GET', `/chat/emotes/user?user_id=${tok.userId}&broadcaster_id=${this.roomId}${after ? `&after=${encodeURIComponent(after)}` : ''}`);
        for (const e of j.data || []) {
          const animated = (e.format || []).includes('animated');
          all[e.name] = { name: e.name, url: C.twitchEmoteUrl(e.id, animated), staticUrl: C.twitchEmoteUrl(e.id, false), provider: 'Twitch', zeroWidth: false };
        }
        after = j.pagination && j.pagination.cursor;
        if (!after) break;
      }
      this.emotes.twitchUser = all;
    } catch {
      /* picker just won't show Twitch emotes */
    }
  }

  // --- Twitch API as the signed-in user -----------------------------------------------------------
  async api(method, pathname, body) {
    const call = async (tok) => {
      const r = await this.fetch(`https://api.twitch.tv/helix${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${tok.access}`, 'Client-Id': typeof this.o.clientId === 'function' ? this.o.clientId() : this.o.clientId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 401) throw Object.assign(new Error('expired'), { expired: true });
      if (r.status === 204) return {};
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message || `Twitch said ${r.status}`);
      return j;
    };
    let tok = await this.o.freshToken();
    try {
      return await call(tok);
    } catch (e) {
      if (!e.expired) throw e;
      tok = await this.o.freshToken(true);
      return call(tok);
    }
  }

  /** platform: 'twitch' | 'kick' — where to send (defaults to the one you're signed in with). */
  async send(text, replyTo, platform) {
    const kickTok = this.o.kickToken ? this.o.kickToken() : null;
    if (platform === 'kick' || (!platform && kickTok && !this.o.twitchToken())) return this.sendKick(text, replyTo);
    const tok = this.o.twitchToken();
    if (!tok) throw new Error('Sign in with Twitch first (Settings → Channel).');
    if (!this.roomId) throw new Error('Not connected to your chat yet.');
    const msg = String(text || '').trim().slice(0, 500);
    if (!msg) return null;
    const body = { broadcaster_id: this.roomId, sender_id: tok.userId, message: msg };
    if (replyTo) body.reply_parent_message_id = String(replyTo);
    const j = await this.api('POST', '/chat/messages', body);
    const d = (j.data || [])[0] || {};
    if (d.is_sent === false) throw new Error((d.drop_reason && d.drop_reason.message) || 'Twitch didn’t send that message.');
    return d;
  }

  async sendKick(text, replyTo) {
    const ks = this.kickStatus();
    if (!ks.signedIn) throw new Error('Sign in with Kick first (Settings → Channel).');
    if (!ks.canChat) throw new Error(this.kick.info ? 'Sign in with Kick again to allow chatting from Metrr.' : 'Not connected to Kick chat yet.');
    const msg = String(text || '').trim().slice(0, 500);
    if (!msg) return null;
    const body = { broadcaster_user_id: Number(this.kick.info.userId), content: msg, type: 'user' };
    if (replyTo) body.reply_to_message_id = String(replyTo);
    const j = await this.o.kickCall('POST', '/chat', body);
    const d = (j && j.data) || {};
    if (d.is_sent === false) throw new Error('Kick didn’t send that message.');
    return d;
  }

  async deleteMessage(id, platform) {
    if (platform === 'kick') return this.o.kickCall('DELETE', `/chat/${encodeURIComponent(id)}`);
    const tok = this.o.twitchToken();
    return this.api('DELETE', `/moderation/chat?broadcaster_id=${this.roomId}&moderator_id=${tok.userId}&message_id=${encodeURIComponent(id)}`);
  }

  /** seconds: a timeout; 0 / empty: a ban. */
  async ban(userId, seconds, reason, platform) {
    if (platform === 'kick') {
      const body = { broadcaster_user_id: Number(this.kick.info && this.kick.info.userId), user_id: Number(userId) };
      if (seconds) body.duration = Math.max(1, Math.min(10080, Math.round(seconds / 60)));
      if (reason) body.reason = String(reason).slice(0, 100);
      return this.o.kickCall('POST', '/moderation/bans', body);
    }
    const tok = this.o.twitchToken();
    const data = { user_id: String(userId) };
    if (seconds) data.duration = Math.max(1, Math.min(1209600, Math.round(seconds)));
    if (reason) data.reason = String(reason).slice(0, 500);
    return this.api('POST', `/moderation/bans?broadcaster_id=${this.roomId}&moderator_id=${tok.userId}`, { data });
  }

  async refreshTotals() {
    const tok = this.o.twitchToken();
    if (!tok || !this.roomId || tok.userId !== this.roomId) return;
    const scopes = tok.scopes || [];
    try {
      if (scopes.includes('moderator:read:followers')) this.counts.followers = (await this.api('GET', `/channels/followers?broadcaster_id=${this.roomId}&first=1`)).total ?? this.counts.followers;
      if (scopes.includes('channel:read:subscriptions')) this.counts.subs = (await this.api('GET', `/subscriptions?broadcaster_id=${this.roomId}&first=1`)).total ?? this.counts.subs;
    } catch {
      /* keep what we had */
    }
    this.emit('community:counts', this.counts);
  }

  // --- EventSub -----------------------------------------------------------------------------------
  connectEventSub(url) {
    const tok = this.o.twitchToken();
    const ok = tok && this.roomId && tok.userId === this.roomId && EVENT_SCOPES.every((s) => (tok.scopes || []).includes(s));
    if (!ok) {
      if (!url) this.stopEventSub();
      this.eventsubState = !tok ? 'signed-out' : !this.roomId ? 'waiting' : tok.userId !== this.roomId ? 'not-your-channel' : 'needs-permission';
      return;
    }
    if (this.eventsub && !url) return; // already connected
    const old = this.eventsub;
    let ws;
    try {
      ws = new this.WS(url || 'wss://eventsub.wss.twitch.tv/ws');
    } catch {
      return this.retryEventSub();
    }
    this.eventsub = ws;
    this.eventsubState = 'connecting';
    let keepalive = 30;
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ws.close(), (keepalive + 10) * 1000);
    };
    ws.onmessage = async (ev) => {
      arm();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const meta = msg.metadata || {};
      const payload = msg.payload || {};
      if (meta.message_type === 'session_welcome') {
        keepalive = payload.session?.keepalive_timeout_seconds || 30;
        arm();
        if (old) {
          // reconnect: the subscriptions moved over with the session
          old.onclose = null;
          try { old.close(); } catch { /* closed */ }
        } else {
          await this.subscribeAll(payload.session.id).catch((e) => {
            this.eventsubState = `error: ${e.message}`;
          });
        }
        if (!String(this.eventsubState).startsWith('error')) this.eventsubState = 'on';
        this.eventsubTries = 0;
        this.emit('community:status', this.status());
      } else if (meta.message_type === 'session_reconnect') {
        this.connectEventSub(payload.session?.reconnect_url);
      } else if (meta.message_type === 'notification') {
        if (this.seen.has(meta.message_id)) return;
        this.seen.add(meta.message_id);
        if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-250));
        const e = fromEventSub(payload.subscription?.type || meta.subscription_type, payload.event || {}, meta.message_id);
        if (e) this.addEvent(e);
      } else if (meta.message_type === 'revocation') {
        this.eventsubState = 'needs-permission';
        this.emit('community:status', this.status());
      }
    };
    ws.onclose = () => {
      clearTimeout(timer);
      if (this.eventsub === ws) {
        this.eventsub = null;
        this.retryEventSub();
      }
    };
    ws.onerror = () => {};
  }

  retryEventSub() {
    this.eventsubState = 'offline';
    this.emit('community:status', this.status());
    this.eventsubTries = Math.min((this.eventsubTries || 0) + 1, 6);
    clearTimeout(this.eventsubRetry);
    this.eventsubRetry = setTimeout(() => this.connectEventSub(), Math.min(60000, 2000 * 2 ** (this.eventsubTries - 1)));
  }

  stopEventSub() {
    clearTimeout(this.eventsubRetry);
    const ws = this.eventsub;
    this.eventsub = null;
    if (ws) try { ws.close(); } catch { /* closed */ }
  }

  async subscribeAll(sessionId) {
    const b = this.roomId;
    const subs = [
      ['channel.follow', '2', { broadcaster_user_id: b, moderator_user_id: b }],
      ['channel.subscribe', '1', { broadcaster_user_id: b }],
      ['channel.subscription.message', '1', { broadcaster_user_id: b }],
      ['channel.subscription.gift', '1', { broadcaster_user_id: b }],
      ['channel.cheer', '1', { broadcaster_user_id: b }],
      ['channel.raid', '1', { to_broadcaster_user_id: b }],
    ];
    for (const [type, version, condition] of subs) {
      await this.api('POST', '/eventsub/subscriptions', { type, version, condition, transport: { method: 'websocket', session_id: sessionId } });
    }
  }

  // --- events, alerts, goals ----------------------------------------------------------------------
  addEvent(e, { alert = true, test = false } = {}) {
    if (!test) {
      this.events.push(e);
      if (this.events.length > 200) this.events.shift();
      this.write('events.json', this.events);
      if (e.type === 'follow') {
        this.counts.follows++;
        if (this.counts.followers !== null) this.counts.followers++;
      }
      if (e.type === 'sub') this.counts.newSubs++;
      if ((e.type === 'sub' || e.type === 'gift') && this.counts.subs !== null) this.counts.subs += e.type === 'gift' ? e.amount || 1 : 1;
      if (e.type === 'bits') this.counts.bits += e.amount || 0;
      this.emit('community:counts', this.counts);
      this.addSubathonTime(subathonSeconds(this.config.subathon, e));
    }
    this.emit('community:event', { ...e, test });
    if (alert) this.queueAlert(e);
  }

  /** Show a pretend alert, to try out the look and sound. */
  test(type) {
    const samples = {
      follow: { name: 'new_viewer' },
      sub: { name: 'loyal_viewer', tier: 1, amount: 1 },
      resub: { name: 'loyal_viewer', tier: 1, months: 12, amount: 1, message: 'A whole year already!' },
      gift: { name: 'generous_viewer', tier: 1, amount: 5 },
      bits: { name: 'cheer_fan', amount: 500, message: 'Cheer500 GG!' },
      raid: { name: 'friendly_streamer', amount: 42 },
      kicks: { name: 'kick_fan', amount: 500, message: 'w', platform: 'kick' },
    };
    if (!samples[type]) return;
    this.addEvent({ id: `test-${Date.now()}`, at: Date.now(), type, ...samples[type] }, { test: true });
  }

  replay(id) {
    const e = this.events.find((x) => x.id === id);
    if (e) this.queueAlert(e, true);
  }

  queueAlert(e, force = false) {
    const cfg = this.config.alerts[e.type];
    if (!cfg || (!cfg.on && !force)) return;
    if (!force && ['gift', 'bits', 'raid', 'kicks'].includes(e.type) && (e.amount || 0) < cfg.min) return;
    this.queue.push(e);
    if (this.queue.length > 50) this.queue.shift();
    if (!this.showing) this.nextAlert();
  }

  nextAlert() {
    const e = this.queue.shift();
    if (!e) {
      this.showing = null;
      this.emit('community:alert', null);
      return;
    }
    const cfg = this.config.alerts[e.type];
    const until = Date.now() + cfg.duration * 1000;
    this.showing = { id: e.id, type: e.type, text: alertText(cfg.text, e), name: e.name, amount: e.amount, message: e.message || '', image: cfg.image, until, duration: cfg.duration * 1000 };
    if (cfg.sound) {
      try {
        this.o.playSound(cfg.sound, cfg.volume);
      } catch {
        /* missing sound: still show it */
      }
    }
    this.emit('community:alert', this.showing);
    clearTimeout(this.alertTimer);
    this.alertTimer = setTimeout(() => {
      this.showing = null;
      this.emit('community:alert', null);
      this.alertTimer = setTimeout(() => this.nextAlert(), this.config.gapSeconds * 1000);
    }, cfg.duration * 1000);
  }

  skipAlert() {
    clearTimeout(this.alertTimer);
    this.nextAlert();
  }

  // --- subathon -----------------------------------------------------------------------------------
  subathonState() {
    const s = this.subathon;
    const left = s.running ? Math.max(0, s.endsAt - Date.now()) : s.remaining;
    return { running: s.running, endsAt: s.running ? s.endsAt : null, remaining: Math.round(left / 1000), started: Boolean(s.startedAt) };
  }

  saveSubathon() {
    this.write('subathon.json', this.subathon);
    this.emit('community:subathon', this.subathonState());
  }

  /** start (with seconds) · pause · resume · add (seconds, may be negative) · reset */
  subathonAction(action, seconds) {
    const s = this.subathon;
    const now = Date.now();
    const left = () => (s.running ? Math.max(0, s.endsAt - now) : s.remaining);
    if (action === 'start') {
      Object.assign(s, { running: true, endsAt: now + Math.max(1, Number(seconds) || 3600) * 1000, remaining: 0, startedAt: now });
    } else if (action === 'pause' && s.running) {
      Object.assign(s, { remaining: left(), running: false, endsAt: null });
    } else if (action === 'resume' && !s.running && s.remaining > 0) {
      Object.assign(s, { running: true, endsAt: now + s.remaining, remaining: 0 });
    } else if (action === 'add') {
      this.addSubathonTime(Number(seconds) || 0, true);
      return this.subathonState();
    } else if (action === 'reset') {
      Object.assign(s, { running: false, endsAt: null, remaining: 0, startedAt: null });
    }
    this.saveSubathon();
    return this.subathonState();
  }

  addSubathonTime(seconds, manual = false) {
    const s = this.subathon;
    if (!seconds || !s.startedAt) return;
    const now = Date.now();
    const cap = this.config.subathon.capHours * 3600 * 1000;
    const left = s.running ? Math.max(0, s.endsAt - now) : s.remaining;
    if (!manual && s.running && left <= 0) return; // ended: events don't bring it back
    let next = Math.max(0, left + seconds * 1000);
    if (cap) next = Math.min(next, Math.max(0, s.startedAt + cap - now));
    if (s.running) s.endsAt = now + next;
    else s.remaining = next;
    this.saveSubathon();
  }
}

function badgeMap(list) {
  const map = {};
  for (const set of Array.isArray(list) ? list : []) {
    for (const v of set.versions || []) map[`${set.set_id}/${v.id}`] = { url: v.image_url_2x || v.image_url_1x, title: v.title || set.set_id };
  }
  return map;
}

module.exports = { Community, SCOPES, CHAT_SCOPES, EVENT_SCOPES, EVENT_TYPES, cleanConfig, alertText, fromEventSub, subathonSeconds, DEFAULT_CONFIG };
