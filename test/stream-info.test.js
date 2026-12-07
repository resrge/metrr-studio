// Stream info client (app/stream-info.js) against fake Twitch / Kick servers.
const assert = require('node:assert');
const { StreamInfo } = require('../app/stream-info.js');

function fakeFetch(routes, calls) {
  return async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body, headers: opts.headers || {} });
    for (const [match, reply] of routes) {
      if (url.includes(match) && (!reply.method || reply.method === (opts.method || 'GET'))) {
        const r = typeof reply.body === 'function' ? reply.body(url, opts) : reply.body;
        return { ok: (reply.status || 200) < 400, status: reply.status || 200, json: async () => r };
      }
    }
    return { ok: false, status: 404, json: async () => ({ message: 'not found' }) };
  };
}

(async () => {
  // --- Twitch ---------------------------------------------------------------------------------
  {
    let token = { platform: 'twitch', access: 'old', refresh: 'r1', expiresAt: Date.now() + 3600e3, userId: '42', login: 'Jeremy' };
    const calls = [];
    let expired = true;
    const si = new StreamInfo({
      getConfig: () => ({ twitchClientId: 'cid' }),
      loadToken: () => token,
      saveToken: (t) => (token = t),
      openUrl: () => {},
      fetch: fakeFetch([
        ['/helix/channels?broadcaster_id=42', { method: 'GET', body: () => (expired ? null : { data: [{ title: 'Hello', game_id: '509658', game_name: 'Just Chatting' }] }), get status() { return expired ? 401 : 200; } }],
        ['/helix/streams', { body: { data: [{ viewer_count: 17, started_at: '2026-11-29T10:00:00Z' }] } }],
        ['/oauth2/token', { method: 'POST', body: () => { expired = false; return { access_token: 'new', refresh_token: 'r2', expires_in: 14000 }; } }],
        ['/helix/channels?broadcaster_id=42', { method: 'PATCH', status: 204, body: null }],
        ['/helix/search/categories', { body: { data: [{ id: '1', name: 'Elden Ring', box_art_url: 'https://x/{width}x{height}.jpg' }] } }],
      ], calls),
    });
    const info = await si.get();
    assert.equal(info.title, 'Hello');
    assert.deepEqual(info.category, { id: '509658', name: 'Just Chatting' });
    assert.equal(info.live, true);
    assert.equal(info.viewers, 17);
    assert.equal(token.access, 'new', 'a 401 refreshes the sign-in once');
    assert.equal(token.refresh, 'r2');
    const refresh = calls.find((c) => c.url.includes('/oauth2/token'));
    assert.ok(!refresh.body.includes('client_secret'), 'Twitch public apps refresh without a secret');
    assert.equal(calls.find((c) => c.url.includes('/helix/')).headers['Client-Id'], 'cid');

    await si.update({ title: '  New title  ', categoryId: '1' });
    const patch = calls.find((c) => c.method === 'PATCH');
    assert.deepEqual(JSON.parse(patch.body), { title: 'New title', game_id: '1' });

    const cats = await si.searchCategories('elden');
    assert.deepEqual(cats, [{ id: '1', name: 'Elden Ring', art: 'https://x/52x72.jpg' }]);
    assert.deepEqual(await si.searchCategories('e'), [], 'too short to search');
  }

  // --- Kick -----------------------------------------------------------------------------------
  {
    let token = { platform: 'kick', access: 'k', refresh: 'kr', expiresAt: Date.now() + 3600e3, userId: 7, login: 'jer' };
    const calls = [];
    const si = new StreamInfo({
      getConfig: () => ({ kickClientId: 'kid', kickClientSecret: 'ksec' }),
      loadToken: () => token,
      saveToken: (t) => (token = t),
      openUrl: () => {},
      fetch: fakeFetch([
        ['/public/v1/channels', { method: 'GET', body: { data: [{ slug: 'jer', stream_title: 'Kick title', category: { id: 15, name: 'Just Chatting' }, stream: { is_live: false, viewer_count: 0 } }] } }],
        ['/public/v1/channels', { method: 'PATCH', status: 204, body: null }],
        ['/public/v2/categories', { body: { data: [{ id: 3, name: 'Fortnite', thumbnail: 't.jpg' }] } }],
        ['id.kick.com/oauth/token', { method: 'POST', body: { access_token: 'k2', refresh_token: 'kr2', expires_in: 3600 } }],
      ], calls),
    });
    const info = await si.get();
    assert.equal(info.title, 'Kick title');
    assert.equal(info.live, false);
    assert.equal(info.viewers, null);
    await si.update({ title: 'Hi', categoryId: '3' });
    assert.deepEqual(JSON.parse(calls.find((c) => c.method === 'PATCH').body), { stream_title: 'Hi', category_id: 3 });
    assert.deepEqual(await si.searchCategories('fort'), [{ id: 3, name: 'Fortnite', art: 't.jpg' }]);
    assert.ok(calls.some((c) => c.url.includes('/v2/categories?limit=10&name=fort')));
    // Near expiry: refreshed first, with the secret (Kick requires it).
    token.expiresAt = Date.now() + 1000;
    await si.get();
    const refresh = calls.find((c) => c.url.includes('id.kick.com/oauth/token'));
    assert.ok(refresh.body.includes('client_secret=ksec') && refresh.body.includes('grant_type=refresh_token'));
    assert.equal(token.access, 'k2');
  }

  // --- Kick through Metrr's sign-in helper (no secret in the app) -----------------------------------
  {
    let token = { platform: 'kick', access: 'k', refresh: 'kr', expiresAt: Date.now() + 1000, userId: 7, login: 'jer' };
    const calls = [];
    const si = new StreamInfo({
      getConfig: () => ({}),
      defaults: { kickClientId: 'metrr-kick', kickHelperUrl: 'https://metrr.test/auth/' },
      loadToken: () => token,
      saveToken: (t) => (token = t),
      openUrl: () => {},
      fetch: fakeFetch([
        ['metrr.test/auth/kick.php?action=refresh', { method: 'POST', body: { access_token: 'h2', refresh_token: 'hr2', expires_in: 3600 } }],
        ['/public/v1/channels', { body: { data: [{ slug: 'jer', stream_title: 'T', stream: { is_live: true, viewer_count: 5, start_time: 'x' } }] } }],
      ], calls),
    });
    assert.ok(si.ready('kick'));
    const info = await si.get();
    assert.equal(info.viewers, 5);
    const refresh = calls.find((c) => c.url.includes('action=refresh'));
    assert.equal(refresh.body, 'refresh_token=kr', 'only the refresh token goes to the helper');
    assert.equal(token.access, 'h2');
  }

  // --- A build without app IDs --------------------------------------------------------------------
  {
    const si = new StreamInfo({ getConfig: () => ({}), defaults: { twitchClientId: '', kickClientId: '' }, loadToken: () => null, saveToken: () => {}, openUrl: () => {}, fetch: async () => ({}) });
    const st = si.status();
    assert.equal(st.platform, '');
    assert.ok(!st.twitchReady && !st.kickReady);
    await assert.rejects(si.signInTwitch(), /isn’t set up/);
    await assert.rejects(si.signInKick(), /isn’t set up/);
    await assert.rejects(si.get(), /Not signed in/);
  }
  // A reply that isn't JSON (e.g. a PHP warning printed before it) or has no token is a failed
  // sign-in, never an empty one. (0.21: PHP 8.5's curl_close() warning did exactly this.)
  {
    const reply = (ok, body) => async () => ({ ok, status: ok ? 200 : 400, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) });
    const make = (fetch) => new StreamInfo({ getConfig: () => ({}), defaults: {}, loadToken: () => null, saveToken: () => {}, fetch });
    await assert.rejects(make(reply(true, '<br />Deprecated: curl_close()…{"access_token":"x"}')).form('https://x/token', {}, { token: true }), /no token/);
    await assert.rejects(make(reply(true, { refresh_token: 'r' })).form('https://x/token', {}, { token: true }), /no token/);
    await assert.rejects(make(reply(true, 'not json')).form('https://x/device', {}), /unexpected answer/);
    assert.deepStrictEqual(await make(reply(true, { device_code: 'd' })).form('https://x/device', {}), { device_code: 'd' }, 'a device-code reply needs no token');
    assert.strictEqual((await make(reply(true, { access_token: 'a' })).form('https://x/token', {}, { token: true })).access_token, 'a');
  }

  console.log('stream info ok');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
