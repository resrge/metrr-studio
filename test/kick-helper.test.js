// End to end: Metrr's Kick sign-in through server/metrr-auth (PHP), against a fake Kick.
// Skipped when PHP isn't installed.
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { StreamInfo } = require('../app/stream-info.js');

if (spawnSync('php', ['-v']).status !== 0) {
  console.log('kick helper test skipped (no php)');
  process.exit(0);
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

(async () => {
  // Fake Kick token endpoint: checks the helper added the secret and passed the verifier through.
  const seen = [];
  const kick = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const p = Object.fromEntries(new URLSearchParams(body));
      seen.push(p);
      const ok = p.client_id === 'kid' && p.client_secret === 'SECRET';
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? { access_token: `acc-${p.grant_type}`, refresh_token: 'ref', expires_in: 3600, token_type: 'Bearer', extra: 'dropped' } : { error: 'bad' }));
    });
  });
  const kickPort = await listen(kick);

  // The helper, with a config pointing at the fake Kick.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-auth-'));
  for (const f of ['common.php', 'kick.php', 'kick-callback.php']) fs.copyFileSync(path.join(__dirname, '../server/metrr-auth', f), path.join(dir, f));
  const phpPort = 47000 + Math.floor(Math.random() * 900);
  const helper = `http://127.0.0.1:${phpPort}`;
  fs.writeFileSync(path.join(dir, 'config.php'), `<?php return ['kick_client_id' => 'kid', 'kick_client_secret' => 'SECRET', 'callback_url' => '${helper}/kick-callback.php', 'kick_token_url' => 'http://127.0.0.1:${kickPort}/oauth/token'];`);
  const php = spawn('php', ['-S', `127.0.0.1:${phpPort}`, '-t', dir], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 600));

  try {
    // The common file and config can't be run directly.
    assert.equal((await fetch(`${helper}/common.php`)).status, 404);
    assert.equal((await fetch(`${helper}/kick.php?action=token`)).status, 405, 'GET refused');
    assert.equal((await fetch(`${helper}/kick.php?action=token`, { method: 'POST', body: new URLSearchParams({ code: 'a', code_verifier: 'short' }) })).status, 400);

    let token = null;
    const si = new StreamInfo({
      getConfig: () => ({}),
      defaults: { kickClientId: 'kid', kickHelperUrl: helper },
      loadToken: () => token,
      saveToken: (t) => (token = t),
      // The "browser": Kick would ask the user, then send them to the helper's callback.
      openUrl: async (url) => {
        const u = new URL(url);
        assert.equal(u.searchParams.get('redirect_uri'), `${helper}/kick-callback.php`);
        assert.equal(u.searchParams.get('client_id'), 'kid');
        assert.ok(!url.includes('SECRET'));
        const cb = await fetch(`${helper}/kick-callback.php?code=THECODE&state=${u.searchParams.get('state')}`, { redirect: 'manual' });
        assert.equal(cb.status, 302);
        const to = cb.headers.get('location');
        assert.ok(to.startsWith('http://127.0.0.1:47821/callback?code=THECODE&state='), to);
        await fetch(to); // lands on Metrr's one-off local page
      },
      fetch: (url, opts) => (String(url).includes('api.kick.com')
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [{ user_id: 9, name: 'jer' }] }) })
        : fetch(url, opts)),
    });
    const done = new Promise((resolve) => si.signInKick(resolve).catch(resolve));
    const err = await done;
    assert.equal(err, null, String(err));
    assert.equal(token.access, 'acc-authorization_code');
    assert.equal(token.login, 'jer');
    const exchange = seen.find((p) => p.grant_type === 'authorization_code');
    assert.equal(exchange.code, 'THECODE');
    assert.equal(exchange.redirect_uri, `${helper}/kick-callback.php`);
    assert.ok(exchange.code_verifier.length >= 43, 'PKCE verifier passed through');

    // Refresh through the helper.
    token.expiresAt = 0;
    await si.token();
    assert.equal(token.access, 'acc-refresh_token');
    assert.ok(!('extra' in token));
    console.log('kick helper ok');
  } finally {
    php.kill();
    kick.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
