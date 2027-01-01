// Stream info: see and change your stream title and category, and see viewers and uptime, for
// Twitch and Kick. Runs in the main process; the UI talks to it over IPC.
//
// Sign-in (streamers just press a button; they never register anything):
//   Twitch: device code flow with Metrr's own public app (no secret needed): Metrr shows a code,
//           you approve it on twitch.tv/activate. Scope: channel:manage:broadcast.
//   Kick:   OAuth 2.1 with PKCE through your browser. Kick needs the app's Client Secret, which
//           can't ship in the app, so the two steps that need it go through Metrr's small sign-in
//           helper on metrrstudio.com (server/metrr-auth). It stores nothing.
//           Scopes: user:read channel:read channel:write.
//
// DEFAULT_APPS is filled in once by whoever publishes Metrr builds (see docs/effects.md). People
// building Metrr themselves can instead use their own app IDs (Settings → Channel → Advanced).

const http = require('http');
const crypto = require('crypto');

const DEFAULT_APPS = {
  // Twitch → dev.twitch.tv/console: a Public app with Device Code Grant Flow on.
  twitchClientId: 'n2y0fppqjj96xcy7v8tl06yxhycrhe',
  // Kick → kick.com/settings/developer: the app whose secret lives in server/metrr-auth/config.php.
  kickClientId: '',
  // Where server/metrr-auth is hosted (no trailing slash).
  kickHelperUrl: 'https://metrrstudio.com/auth',
};

// Chat, alerts and goals (0.17, community.js) ride on the same sign-in.
// clips:edit: Save Clip's "Also make a Twitch clip" (0.23).
const TWITCH_SCOPES = ['channel:manage:broadcast', 'clips:edit', ...require('./community').SCOPES].join(' ');
// chat:write + moderation (0.20): chatting and moderating Kick chat from Metrr.
// events:subscribe (0.24): Kick alerts (follows, subs, gifts, Kicks) sent to Metrr's server for you.
const KICK_SCOPES = 'user:read channel:read channel:write chat:write moderation:ban moderation:chat_message:manage events:subscribe';
const KICK_PORT = 47821;
const KICK_REDIRECT = `http://localhost:${KICK_PORT}/callback`;

class StreamInfoError extends Error {}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class StreamInfo {
  /**
   * @param {object} o
   * @param {() => object} o.getConfig   { platform, twitchClientId, kickClientId, kickClientSecret }
   * @param {() => object|null} o.loadToken
   * @param {(tok: object|null) => void} o.saveToken
   * @param {(url: string) => void} o.openUrl
   * @param {typeof fetch} [o.fetch]
   */
  constructor({ getConfig, loadToken, saveToken, openUrl, fetch: f, defaults }) {
    this.defaults = defaults; // tests
    this.getConfig = getConfig;
    this.loadToken = loadToken;
    this.saveToken = saveToken;
    this.openUrl = openUrl;
    this.fetch = f || globalThis.fetch;
    this.pending = null; // sign-in in progress
  }

  /**
   * Which apps sign-in uses. Your own Kick app (ID + secret in Settings) talks to Kick directly;
   * otherwise Metrr's app goes through the sign-in helper.
   */
  apps() {
    const c = this.getConfig();
    const d = { ...DEFAULT_APPS, ...(this.defaults || {}) };
    const ownKick = Boolean((c.kickClientId || '').trim() && (c.kickClientSecret || '').trim());
    return {
      twitchClientId: (c.twitchClientId || d.twitchClientId || '').trim(),
      kickClientId: ownKick ? c.kickClientId.trim() : (d.kickClientId || '').trim(),
      kickClientSecret: ownKick ? c.kickClientSecret.trim() : '',
      kickHelper: ownKick ? '' : (d.kickHelperUrl || '').replace(/\/+$/, ''),
    };
  }

  /** Can this platform sign in without the streamer setting anything up? */
  ready(platform) {
    const a = this.apps();
    if (platform === 'twitch') return Boolean(a.twitchClientId);
    return Boolean(a.kickClientId && (a.kickClientSecret || a.kickHelper));
  }

  /** What the UI shows: who's signed in where, and whether an app ID is still needed. */
  status() {
    const tok = this.loadToken();
    const apps = this.apps();
    return {
      platform: tok?.platform || '',
      login: tok?.login || '',
      twitchReady: this.ready('twitch'),
      kickReady: this.ready('kick'),
      kickRedirect: KICK_REDIRECT,
      signingIn: this.pending ? { platform: this.pending.platform, userCode: this.pending.userCode || '', url: this.pending.url || '' } : null,
    };
  }

  signOut() {
    this.cancel();
    this.saveToken(null);
  }

  cancel() {
    if (this.pending) {
      this.pending.cancelled = true;
      this.pending.server?.close();
      this.pending = null;
    }
  }

  // --- Twitch -------------------------------------------------------------------------------------

  /** Starts device sign-in; resolves with the code to show. Completion arrives via `onDone`. */
  async signInTwitch(onDone) {
    this.cancel();
    const clientId = this.apps().twitchClientId;
    if (!clientId) throw new StreamInfoError('Twitch sign-in isn’t set up in this build of Metrr.');
    const res = await this.form('https://id.twitch.tv/oauth2/device', { client_id: clientId, scopes: TWITCH_SCOPES });
    const pending = { platform: 'twitch', userCode: res.user_code, url: res.verification_uri, cancelled: false };
    this.pending = pending;
    this.openUrl(res.verification_uri);
    const interval = Math.max(2, res.interval || 5) * 1000;
    const deadline = Date.now() + (res.expires_in || 1800) * 1000;
    (async () => {
      while (!pending.cancelled && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, interval));
        if (pending.cancelled) return;
        let tok;
        try {
          tok = await this.form('https://id.twitch.tv/oauth2/token', {
            client_id: clientId,
            scopes: TWITCH_SCOPES,
            device_code: res.device_code,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }, { token: true });
        } catch (e) {
          if (/authorization_pending|slow_down/i.test(e.message)) continue;
          this.pending = null;
          onDone?.(e);
          return;
        }
        const token = { platform: 'twitch', access: tok.access_token, refresh: tok.refresh_token, expiresAt: Date.now() + (tok.expires_in || 3600) * 1000, scopes: Array.isArray(tok.scope) ? tok.scope : TWITCH_SCOPES.split(' ') };
        try {
          const me = await this.twitchApi(token, 'GET', '/users');
          token.userId = me.data[0].id;
          token.login = me.data[0].display_name || me.data[0].login;
          this.saveToken(token);
          this.pending = null;
          onDone?.(null);
        } catch (e) {
          this.pending = null;
          onDone?.(e);
        }
        return;
      }
      if (this.pending === pending) {
        this.pending = null;
        onDone?.(new StreamInfoError('The Twitch sign-in code expired. Try again.'));
      }
    })();
    return { userCode: res.user_code, url: res.verification_uri };
  }

  async twitchApi(token, method, path, body) {
    const res = await this.fetch(`https://api.twitch.tv/helix${path}`, {
      method,
      headers: { Authorization: `Bearer ${token.access}`, 'Client-Id': this.apps().twitchClientId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw Object.assign(new StreamInfoError('expired'), { expired: true });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new StreamInfoError(json.message || `Twitch said ${res.status}`);
    return json;
  }

  // --- Kick ---------------------------------------------------------------------------------------

  async signInKick(onDone) {
    this.cancel();
    const { kickClientId, kickClientSecret, kickHelper } = this.apps();
    if (!this.ready('kick')) throw new StreamInfoError('Kick sign-in isn’t set up in this build of Metrr.');
    // Through the helper, Kick returns to the helper's page, which hands the code to us here.
    const redirectUri = kickHelper ? `${kickHelper}/kick-callback.php` : KICK_REDIRECT;
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const url = `https://id.kick.com/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: kickClientId,
      redirect_uri: redirectUri,
      scope: KICK_SCOPES,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    })}`;
    const pending = { platform: 'kick', url, cancelled: false, server: null };
    this.pending = pending;
    const finish = (err) => {
      pending.server?.close();
      if (this.pending === pending) this.pending = null;
      onDone?.(err);
    };
    pending.server = http.createServer(async (req, res) => {
      const u = new URL(req.url, KICK_REDIRECT);
      if (u.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const page = (msg) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><meta charset="utf-8"><title>Metrr Studio</title><body style="font:16px system-ui;background:#0d0f13;color:#e6e9ef;display:grid;place-items:center;height:90vh"><div>${msg}</div></body>`);
      if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) {
        page('Sign-in didn’t work. You can close this tab and try again in Metrr Studio.');
        finish(new StreamInfoError(u.searchParams.get('error_description') || 'Kick sign-in was cancelled.'));
        return;
      }
      try {
        const code = u.searchParams.get('code');
        const tok = kickHelper
          ? await this.form(`${kickHelper}/kick.php?action=token`, { code, code_verifier: verifier }, { token: true })
          : await this.form('https://id.kick.com/oauth/token', {
            grant_type: 'authorization_code',
            code,
            client_id: kickClientId,
            client_secret: kickClientSecret,
            redirect_uri: KICK_REDIRECT,
            code_verifier: verifier,
          }, { token: true });
        const token = { platform: 'kick', access: tok.access_token, refresh: tok.refresh_token, expiresAt: Date.now() + (tok.expires_in || 3600) * 1000, scopes: String(tok.scope || KICK_SCOPES).split(/[\s,]+/).filter(Boolean) };
        const me = await this.kickApi(token, 'GET', '/users');
        token.userId = me.data?.[0]?.user_id;
        token.login = me.data?.[0]?.name || '';
        this.saveToken(token);
        page('Signed in to Kick. You can close this tab and go back to Metrr Studio.');
        finish(null);
      } catch (e) {
        page('Sign-in didn’t work. You can close this tab and try again in Metrr Studio.');
        finish(e);
      }
    });
    await new Promise((resolve, reject) => {
      pending.server.once('error', (e) => reject(new StreamInfoError(e.code === 'EADDRINUSE' ? `Port ${KICK_PORT} is busy. Close whatever uses it and try again.` : e.message)));
      pending.server.listen(KICK_PORT, '127.0.0.1', resolve);
    });
    // Give up after 10 minutes.
    setTimeout(() => pending.server.listening && finish(new StreamInfoError('Kick sign-in timed out.')), 10 * 60 * 1000).unref?.();
    this.openUrl(url);
    return { url };
  }

  async kickApi(token, method, path, body) {
    const res = await this.fetch(`https://api.kick.com/public${path.startsWith('/v') ? '' : '/v1'}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token.access}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw Object.assign(new StreamInfoError('expired'), { expired: true });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new StreamInfoError(json.message || `Kick said ${res.status}`);
    return json;
  }

  // --- Both ----------------------------------------------------------------------------------------

  /** POST a form. `token`: the answer must carry an access token (sign-in and refresh). */
  async form(url, params, { token = false } = {}) {
    const res = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new StreamInfoError(json?.message || json?.error_description || json?.error || `Sign-in failed (${res.status})`);
    // A reply that isn't JSON (a PHP warning printed in front of it, a proxy's error page…), or a
    // sign-in / refresh reply without a token, is a failure, not an empty sign-in.
    if (!json || (token && (typeof json.access_token !== 'string' || !json.access_token))) {
      throw new StreamInfoError(token ? 'Sign-in failed: the answer had no token. Try again in a minute.' : 'Sign-in failed: unexpected answer. Try again in a minute.');
    }
    return json;
  }

  /** A fresh token (refreshed when it's about to run out). */
  async token(force = false) {
    const tok = this.loadToken();
    if (!tok) throw new StreamInfoError('Not signed in.');
    if (!force && tok.expiresAt - Date.now() > 60_000) return tok;
    if (!tok.refresh) throw new StreamInfoError('Sign in again.');
    const apps = this.apps();
    let url;
    let params;
    if (tok.platform === 'twitch') {
      url = 'https://id.twitch.tv/oauth2/token';
      params = { grant_type: 'refresh_token', refresh_token: tok.refresh, client_id: apps.twitchClientId };
    } else if (apps.kickHelper) {
      url = `${apps.kickHelper}/kick.php?action=refresh`;
      params = { refresh_token: tok.refresh };
    } else {
      url = 'https://id.kick.com/oauth/token';
      params = { grant_type: 'refresh_token', refresh_token: tok.refresh, client_id: apps.kickClientId, client_secret: apps.kickClientSecret };
    }
    let r;
    try {
      r = await this.form(url, params, { token: true });
    } catch {
      this.saveToken(null);
      throw new StreamInfoError('Your sign-in ran out. Sign in again in Settings → Channel.');
    }
    const next = { ...tok, access: r.access_token, refresh: r.refresh_token || tok.refresh, expiresAt: Date.now() + (r.expires_in || 3600) * 1000, ...(Array.isArray(r.scope) ? { scopes: r.scope } : typeof r.scope === 'string' && r.scope ? { scopes: r.scope.split(/[\s,]+/) } : {}) };
    this.saveToken(next);
    return next;
  }

  /** Call the platform, refreshing the sign-in once if it has expired. */
  async call(fn) {
    let tok = await this.token();
    try {
      return await fn(tok);
    } catch (e) {
      if (!e.expired) throw e;
      tok = await this.token(true);
      return fn(tok);
    }
  }

  /** Title, category, live or not, viewers, when it went live. */
  async get() {
    return this.call(async (tok) => {
      if (tok.platform === 'twitch') {
        const [ch, st] = await Promise.all([
          this.twitchApi(tok, 'GET', `/channels?broadcaster_id=${encodeURIComponent(tok.userId)}`),
          this.twitchApi(tok, 'GET', `/streams?user_id=${encodeURIComponent(tok.userId)}`),
        ]);
        const c = ch.data?.[0] || {};
        const s = st.data?.[0];
        return { platform: 'twitch', login: tok.login, title: c.title || '', category: c.game_id ? { id: c.game_id, name: c.game_name } : null, live: Boolean(s), viewers: s?.viewer_count ?? null, startedAt: s?.started_at || null };
      }
      const ch = await this.kickApi(tok, 'GET', '/channels');
      const c = ch.data?.[0] || {};
      const s = c.stream || {};
      return { platform: 'kick', login: tok.login || c.slug, title: c.stream_title || '', category: c.category?.id ? { id: c.category.id, name: c.category.name } : null, live: Boolean(s.is_live), viewers: s.is_live ? s.viewer_count ?? null : null, startedAt: s.is_live ? s.start_time || null : null };
    });
  }

  /** Change the title and/or category ({ title, categoryId }). */
  async update({ title, categoryId }) {
    const t = typeof title === 'string' ? title.trim().slice(0, 140) : undefined;
    return this.call(async (tok) => {
      if (tok.platform === 'twitch') {
        const body = {};
        if (t !== undefined) body.title = t;
        if (categoryId !== undefined && categoryId !== null) body.game_id = String(categoryId);
        if (!Object.keys(body).length) return;
        await this.twitchApi(tok, 'PATCH', `/channels?broadcaster_id=${encodeURIComponent(tok.userId)}`, body);
        return;
      }
      const body = {};
      if (t) body.stream_title = t;
      if (categoryId) body.category_id = Number(categoryId);
      if (!Object.keys(body).length) return;
      await this.kickApi(tok, 'PATCH', '/channels', body);
    });
  }

  /** Categories (games) whose name matches. */
  async searchCategories(query) {
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    return this.call(async (tok) => {
      if (tok.platform === 'twitch') {
        const r = await this.twitchApi(tok, 'GET', `/search/categories?first=10&query=${encodeURIComponent(q)}`);
        return (r.data || []).map((x) => ({ id: x.id, name: x.name, art: (x.box_art_url || '').replace('{width}', '52').replace('{height}', '72') }));
      }
      if (q.length < 3) return [];
      const r = await this.kickApi(tok, 'GET', `/v2/categories?limit=10&name=${encodeURIComponent(q)}`);
      return (r.data || []).map((x) => ({ id: x.id, name: x.name, art: x.thumbnail || '' }));
    });
  }
}

module.exports = { StreamInfo, StreamInfoError, DEFAULT_APPS, KICK_REDIRECT, TWITCH_SCOPES, KICK_SCOPES };
