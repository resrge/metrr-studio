// Reads a Twitch channel's chat without logging in (Twitch allows anonymous, read-only chat
// connections), for widgets like the giveaway. Lives in the main process; messages go to the UI.

const ANON_NICK = () => `justinfan${10000 + Math.floor(Math.random() * 80000)}`;
const URL = 'wss://irc-ws.chat.twitch.tv:443';

/** Parse one IRC line with IRCv3 tags into { tags, command, channel, user, text }. */
function parseLine(line) {
  let rest = line;
  const tags = {};
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    for (const kv of rest.slice(1, sp).split(';')) {
      const eq = kv.indexOf('=');
      const key = eq < 0 ? kv : kv.slice(0, eq);
      const value = eq < 0 ? '' : kv.slice(eq + 1).replace(/\\s/g, ' ').replace(/\\:/g, ';').replace(/\\\\/g, '\\');
      tags[key] = value;
    }
    rest = rest.slice(sp + 1);
  }
  let prefix = '';
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const textAt = rest.indexOf(' :');
  const text = textAt >= 0 ? rest.slice(textAt + 2) : '';
  const parts = (textAt >= 0 ? rest.slice(0, textAt) : rest).split(' ');
  const command = parts[0];
  const channel = (parts[1] || '').replace(/^#/, '');
  const user = prefix.split('!')[0];
  return { tags, command, channel, user, text };
}

/** A chat message as the UI wants it, or null for anything that isn't one. */
function toMessage(p) {
  if (p.command !== 'PRIVMSG') return null;
  const badges = p.tags.badges || '';
  return {
    channel: p.channel.toLowerCase(),
    user: p.user.toLowerCase(),
    name: p.tags['display-name'] || p.user,
    text: p.text,
    subscriber: p.tags.subscriber === '1' || /(^|,)(subscriber|founder)\//.test(badges),
    mod: p.tags.mod === '1' || /(^|,)moderator\//.test(badges),
    broadcaster: /(^|,)broadcaster\//.test(badges),
    vip: /(^|,)vip\//.test(badges),
  };
}

class TwitchChat {
  /** @param {(msg: object) => void} onMessage  @param {(status: object) => void} onStatus */
  constructor(onMessage, onStatus) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.channel = '';
    this.ws = null;
    this.retry = 0;
    this.timer = null;
  }

  /** Join a channel ('' leaves). */
  join(channel) {
    const next = String(channel || '').trim().replace(/^#/, '').toLowerCase();
    if (next === this.channel && (this.ws || !next)) return;
    this.channel = next;
    this.close();
    if (next) this.connect();
    else this.onStatus({ state: 'off', channel: '' });
  }

  close() {
    clearTimeout(this.timer);
    if (this.ws) {
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* already closed */
      }
    }
    this.ws = null;
  }

  connect() {
    const channel = this.channel;
    this.onStatus({ state: 'connecting', channel });
    let ws;
    try {
      ws = new WebSocket(URL);
    } catch (e) {
      this.onStatus({ state: 'error', channel, error: String(e.message || e) });
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK ${ANON_NICK()}`);
      ws.send(`JOIN #${channel}`);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) {
          ws.send(line.replace('PING', 'PONG'));
          continue;
        }
        const p = parseLine(line);
        if (p.command === 'JOIN' || p.command === 'ROOMSTATE') {
          this.retry = 0;
          this.onStatus({ state: 'connected', channel });
        }
        const msg = toMessage(p);
        if (msg) this.onMessage(msg);
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onStatus({ state: 'reconnecting', channel });
      this.scheduleRetry();
    };
  }

  scheduleRetry() {
    const wait = Math.min(30000, 1000 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.channel && this.connect(), wait);
  }
}

module.exports = { TwitchChat, parseLine, toMessage };
