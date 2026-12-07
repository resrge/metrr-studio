// Kick chat, read live (no sign-in needed): the same public Pusher feed kick.com's own chat uses.
// Messages come out in Metrr's chat shape (shared/chat-core.js), with platform: 'kick'.

const C = require('./shared/chat-core');

const PUSHER = 'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false';

/** "[emote:37226:KEKW]" → its picture on Kick's CDN. */
const KICK_EMOTE = /\[emote:(\d+):([^\]]+)\]/g;
const kickEmoteUrl = (id) => `https://files.kick.com/emotes/${id}/fullsize`;

// Kick's badge types → the badge names Metrr already draws (as coloured letter chips).
const BADGES = { broadcaster: 'broadcaster', moderator: 'moderator', vip: 'vip', og: 'og', founder: 'founder', subscriber: 'subscriber', sub_gifter: 'gifter', verified: 'verified', staff: 'staff' };

/** A Kick ChatMessageEvent → a Metrr chat message. */
function fromKick(d, channelSlug) {
  if (!d || !d.sender) return null;
  const emotes = {};
  const text = String(d.content || '').replace(KICK_EMOTE, (_, id, name) => {
    emotes[name] = { name, kickId: id, url: kickEmoteUrl(id), staticUrl: kickEmoteUrl(id), provider: 'Kick', zeroWidth: false };
    return name;
  });
  const s = d.sender;
  const login = String(s.slug || s.username || '').toLowerCase();
  const reply = d.metadata && d.metadata.original_sender ? { name: d.metadata.original_sender.username || '', body: (d.metadata.original_message && d.metadata.original_message.content) || '' } : null;
  return {
    id: String(d.id || `${Date.now()}${Math.random()}`),
    platform: 'kick',
    kind: 'chat',
    event: '',
    system: '',
    login,
    userId: String(s.id || ''),
    name: s.username || login,
    color: (s.identity && s.identity.color) || C.defaultColor(login),
    badges: ((s.identity && s.identity.badges) || []).map((b) => ({ set: BADGES[b.type] || b.type, version: String(b.count || 1), title: b.text })).filter((b) => b.set),
    text,
    emotes: '',
    localEmotes: emotes,
    action: false,
    reply,
    firstMessage: false,
    highlighted: false,
    bits: 0,
    mentionsBroadcaster: channelSlug ? new RegExp(`(^|\\W)@?${channelSlug.replace(/[^\w]/g, '')}(\\W|$)`, 'i').test(text) : false,
    time: Date.parse(d.created_at) || Date.now(),
  };
}

class KickChat {
  /**
   * @param o.fetch  a fetch that gets past kick.com's bot check (Electron's net.fetch)
   * @param o.WebSocket
   * @param o.onMessage(m) · o.onClear({ id } | { login } | { all }) · o.onState(state, info)
   */
  constructor(o) {
    this.o = o;
    this.slug = '';
    this.ws = null;
    this.state = 'off';
    this.info = null; // { chatroomId, userId, channelId }
  }

  async lookup(slug) {
    const r = await this.o.fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, { headers: { Accept: 'application/json' } });
    if (r.status === 404) throw new Error(`There's no Kick channel called ${slug}.`);
    if (!r.ok) throw new Error(`Kick didn't answer (${r.status}).`);
    const j = await r.json();
    if (!j || !j.chatroom || !j.chatroom.id) throw new Error('Kick didn’t say where that channel’s chat is.');
    return { chatroomId: j.chatroom.id, userId: String(j.user_id || (j.user && j.user.id) || ''), channelId: String(j.id || '') };
  }

  /** chatroomId: only when kick.com won't say where the chat is (set by hand in Settings). */
  async connect(slug, chatroomId) {
    this.stop();
    this.slug = String(slug || '').toLowerCase().replace(/^.*kick\.com\//, '').replace(/[^a-z0-9_-]/g, '');
    this.info = null;
    if (!this.slug) return this.setState('off');
    const mine = (this.token = Symbol('kick'));
    this.setState('connecting');
    try {
      this.info = await this.lookup(this.slug);
    } catch (err) {
      if (this.token !== mine) return;
      if (!chatroomId) return this.setState('error', err.message);
      this.info = { chatroomId: Number(chatroomId), userId: '', channelId: '' };
    }
    if (this.token !== mine) return;
    this.open(mine);
  }

  open(mine) {
    const ws = new this.o.WebSocket(PUSHER);
    this.ws = ws;
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const data = typeof msg.data === 'string' ? safeJson(msg.data) : msg.data;
      switch (msg.event) {
        case 'pusher:connection_established':
          ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: `chatrooms.${this.info.chatroomId}.v2` } }));
          break;
        case 'pusher_internal:subscription_succeeded':
          this.tries = 0;
          this.setState('joined');
          break;
        case 'pusher:ping':
          ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
          break;
        case 'App\\Events\\ChatMessageEvent': {
          const m = fromKick(data, this.slug);
          if (m) this.o.onMessage(m);
          break;
        }
        case 'App\\Events\\MessageDeletedEvent':
          if (data && data.message) this.o.onClear({ id: String(data.message.id), platform: 'kick' });
          break;
        case 'App\\Events\\UserBannedEvent':
          if (data && data.user) this.o.onClear({ login: String(data.user.slug || data.user.username || '').toLowerCase(), platform: 'kick' });
          break;
        case 'App\\Events\\ChatroomClearEvent':
          this.o.onClear({ all: true, platform: 'kick' });
          break;
        default:
          break;
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.token !== mine) return;
      this.ws = null;
      this.setState('offline');
      this.tries = Math.min((this.tries || 0) + 1, 6);
      this.retry = setTimeout(() => this.token === mine && this.open(mine), Math.min(30000, 1000 * 2 ** (this.tries - 1)));
    };
    ws.onerror = () => {};
  }

  stop() {
    this.token = null;
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = null;
    if (ws) try { ws.close(); } catch { /* closed */ }
  }

  setState(state, error) {
    this.state = state;
    this.error = error || null;
    this.o.onState && this.o.onState(state, error);
  }
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

module.exports = { KickChat, fromKick, kickEmoteUrl };
