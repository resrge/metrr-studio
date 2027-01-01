// Kick alerts (0.24): follows, subs, gifted subs and Kicks, for the channel you're signed in to Kick as.
//
// Kick only sends these to a public web address, so they go to Metrr's server (server/metrr-auth/
// kick-webhook.php), and Metrr collects its own channel's every few seconds (kick-events.php). Metrr
// asks Kick to send them (an event subscription, with your sign-in) when alerts start.

const KICK_EVENTS = ['channel.followed', 'channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts', 'kicks.gifted'];
const POLL_MS = 3000;

/** A Kick webhook event → a Metrr event (community.js's shape), or null. */
function fromKickEvent(type, d, id, at) {
  if (!d) return null;
  const base = { id: `kick-${id}`, at: at ? at * 1000 : Date.now(), platform: 'kick' };
  const who = (u) => (u && !u.is_anonymous && u.username) || 'Anonymous';
  const login = (u) => String((u && !u.is_anonymous && (u.channel_slug || u.username)) || '').toLowerCase();
  switch (type) {
    case 'channel.followed':
      return { ...base, type: 'follow', name: who(d.follower), login: login(d.follower) };
    case 'channel.subscription.new':
      return { ...base, type: 'sub', name: who(d.subscriber), login: login(d.subscriber), tier: 1, amount: 1, months: d.duration || 1 };
    case 'channel.subscription.renewal':
      return { ...base, type: 'resub', name: who(d.subscriber), login: login(d.subscriber), tier: 1, amount: 1, months: d.duration || 1 };
    case 'channel.subscription.gifts':
      return { ...base, type: 'gift', name: who(d.gifter), login: login(d.gifter), tier: 1, amount: Array.isArray(d.giftees) ? d.giftees.length || 1 : 1 };
    case 'kicks.gifted':
      return { ...base, type: 'kicks', name: who(d.sender), login: login(d.sender), amount: Number(d.gift && d.gift.amount) || 0, message: (d.gift && d.gift.message) || '', gift: (d.gift && d.gift.name) || '' };
    default:
      return null;
  }
}

class KickAlerts {
  /**
   * @param o.helper()        Metrr's server ("https://metrrstudio.com/auth"), '' when using your own Kick app
   * @param o.call(fn)        runs fn(token) with a fresh Kick token (refreshing once if it expired)
   * @param o.kickApi(tok, method, path, body)
   * @param o.fetch
   * @param o.onEvent(e)      a Metrr event
   * @param o.onState(state, message)   'off' | 'starting' | 'on' | 'error'
   */
  constructor(o) {
    this.o = o;
    this.state = 'off';
    this.message = '';
    this.cursor = null;
    this.timer = null;
    this.run = null;
    this.seen = new Set();
  }

  setState(state, message = '') {
    if (state === this.state && message === this.message) return;
    this.state = state;
    this.message = message;
    this.o.onState?.(state, message);
  }

  /** Ask Kick to send the events Metrr shows (the ones not already asked for). */
  async subscribe() {
    return this.o.call(async (tok) => {
      // Signed in before 0.24: the sign-in doesn't allow event subscriptions yet.
      if (Array.isArray(tok.scopes) && tok.scopes.length && !tok.scopes.includes('events:subscribe')) throw new Error('missing scope events:subscribe');
      const have = await this.o.kickApi(tok, 'GET', '/events/subscriptions');
      const got = new Set(((have && have.data) || []).filter((s) => s.method === 'webhook' || !s.method).map((s) => s.event));
      const missing = KICK_EVENTS.filter((e) => !got.has(e));
      if (!missing.length) return [];
      const r = await this.o.kickApi(tok, 'POST', '/events/subscriptions', { events: missing.map((name) => ({ name, version: 1 })), method: 'webhook' });
      const failed = ((r && r.data) || []).filter((x) => x.error).map((x) => `${x.name}: ${x.error}`);
      if (failed.length) throw new Error(`Kick wouldn't send some alerts (${failed.join('; ')})`);
      return missing;
    });
  }

  start() {
    if (this.run) return;
    const helper = this.o.helper();
    if (!helper) return this.setState('error', 'Kick alerts come through Metrr’s Kick app. With your own Kick app set in Settings, they’re not available.');
    const run = (this.run = Symbol('kick-alerts'));
    this.cursor = null;
    this.setState('starting');
    this.subscribe()
      .then(() => {
        if (this.run !== run) return;
        this.poll(run);
      })
      .catch((err) => {
        if (this.run !== run) return;
        const msg = String((err && err.message) || err);
        this.setState('error', /scope|403|forbidden|unauthori/i.test(msg) ? 'Sign in with Kick again (Settings → Channel) so Metrr can receive your alerts.' : `Kick alerts: ${msg}`);
        this.run = null;
        // Try again in a minute: Kick may just be having a moment.
        this.timer = setTimeout(() => this.start(), 60_000);
      });
  }

  stop() {
    this.run = null;
    clearTimeout(this.timer);
    this.setState('off');
  }

  async poll(run) {
    if (this.run !== run) return;
    let wait = POLL_MS;
    try {
      const j = await this.o.call(async (tok) => {
        const since = this.cursor === null ? '' : `?since=${this.cursor}`;
        const r = await this.o.fetch(`${this.o.helper()}/kick-events.php${since}`, { headers: { Authorization: `Bearer ${tok.access}`, Accept: 'application/json' } });
        if (r.status === 401) {
          const e = new Error('Kick sign-in expired');
          e.expired = true;
          throw e;
        }
        if (!r.ok) throw new Error(`Metrr's server answered ${r.status}`);
        return r.json();
      });
      if (this.run !== run) return;
      this.setState('on');
      this.cursor = Number(j.cursor) || 0;
      for (const ev of j.events || []) {
        if (this.seen.has(ev.id)) continue;
        this.seen.add(ev.id);
        if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-250));
        const e = fromKickEvent(ev.type, ev.data, ev.id, ev.at);
        if (e) this.o.onEvent(e);
      }
    } catch (err) {
      if (this.run !== run) return;
      this.setState('error', `Kick alerts: ${String((err && err.message) || err)} (trying again)`);
      wait = 15_000;
    }
    this.timer = setTimeout(() => this.poll(run), wait);
  }
}

module.exports = { KickAlerts, fromKickEvent, KICK_EVENTS };
