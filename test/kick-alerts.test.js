// Kick alerts (0.24): Kick → server/metrr-auth/kick-webhook.php (signature checked) → kick-events.php
// → Metrr's KickAlerts → community events. PHP's built-in server against a fake Kick API.
// The PHP part is skipped when PHP isn't installed.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { KickAlerts, fromKickEvent, KICK_EVENTS } = require('../app/kick-alerts');

const user = (name, extra = {}) => ({ is_anonymous: false, user_id: 5, username: name, channel_slug: name.toLowerCase(), profile_picture: 'https://x/p.jpg', ...extra });

// --- Kick's payloads → Metrr events ---------------------------------------------------------------
{
  const b = { broadcaster: user('metrr') };
  assert.deepEqual(fromKickEvent('channel.followed', { ...b, follower: user('Viewer_1') }, 'm1', 100), { id: 'kick-m1', at: 100000, platform: 'kick', type: 'follow', name: 'Viewer_1', login: 'viewer_1' });
  assert.equal(fromKickEvent('channel.subscription.new', { ...b, subscriber: user('S'), duration: 1 }, 'm2').type, 'sub');
  const re = fromKickEvent('channel.subscription.renewal', { ...b, subscriber: user('S'), duration: 7 }, 'm3');
  assert.deepEqual([re.type, re.months], ['resub', 7]);
  const g = fromKickEvent('channel.subscription.gifts', { ...b, gifter: { is_anonymous: true, user_id: null, username: null }, giftees: [user('a'), user('b'), user('c')] }, 'm4');
  assert.deepEqual([g.type, g.name, g.amount], ['gift', 'Anonymous', 3]);
  const k = fromKickEvent('kicks.gifted', { ...b, sender: user('Fan'), gift: { amount: 500, name: 'Rage Quit', message: 'w' } }, 'm5');
  assert.deepEqual([k.type, k.name, k.amount, k.gift, k.message], ['kicks', 'Fan', 500, 'Rage Quit', 'w']);
  assert.equal(fromKickEvent('chat.message.sent', {}, 'x'), null);
}

if (spawnSync('php', ['-v']).status !== 0) {
  console.log('kick alerts tests passed (server part skipped: no php)');
  process.exit(0);
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });

  // Fake Kick: the public key, whose token is whose, and event subscriptions.
  const subscribed = [];
  const kick = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status, j) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(j));
      };
      if (req.url === '/public/v1/public-key') return send(200, { data: { public_key: pem }, message: 'OK' });
      const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (req.url === '/public/v1/users') {
        if (tok === 'TOKEN-A') return send(200, { data: [{ user_id: 111, name: 'metrr' }] });
        if (tok === 'TOKEN-B') return send(200, { data: [{ user_id: 222, name: 'other' }] });
        return send(401, { message: 'Unauthorized' });
      }
      if (req.url === '/public/v1/events/subscriptions' && req.method === 'GET') return send(200, { data: [{ event: 'channel.followed', method: 'webhook', version: 1 }] });
      if (req.url === '/public/v1/events/subscriptions' && req.method === 'POST') {
        subscribed.push(JSON.parse(body));
        return send(200, { data: JSON.parse(body).events.map((e) => ({ ...e, subscription_id: 'S' })) });
      }
      send(404, {});
    });
  });
  const kickPort = await listen(kick);
  const kickUrl = `http://127.0.0.1:${kickPort}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-kick-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-kick-data-'));
  for (const f of ['common.php', 'kick-events-common.php', 'kick-webhook.php', 'kick-events.php']) fs.copyFileSync(path.join(__dirname, '../server/metrr-auth', f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'config.php'), `<?php return ['kick_client_id' => 'kid', 'kick_client_secret' => 'S', 'callback_url' => 'x', 'kick_api_url' => '${kickUrl}', 'data_dir' => '${data}'];`);
  const phpPort = 47000 + Math.floor(Math.random() * 900);
  const helper = `http://127.0.0.1:${phpPort}`;
  const php = spawn('php', ['-S', `127.0.0.1:${phpPort}`, '-t', dir], { stdio: 'ignore' });
  await wait(600);

  /** Deliver an event the way Kick does (signed with `key`). */
  let n = 0;
  async function deliver(type, payload, { key = privateKey, ts = new Date().toISOString() } = {}) {
    const id = `01MSG${++n}`;
    const body = JSON.stringify(payload);
    const sig = crypto.sign('sha256', Buffer.from(`${id}.${ts}.${body}`), key).toString('base64');
    const r = await fetch(`${helper}/kick-webhook.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Kick-Event-Message-Id': id, 'Kick-Event-Message-Timestamp': ts, 'Kick-Event-Signature': sig, 'Kick-Event-Type': type, 'Kick-Event-Version': '1' },
      body,
    });
    return { status: r.status, id };
  }

  try {
    assert.equal((await fetch(`${helper}/kick-events-common.php`)).status, 404);
    assert.equal((await fetch(`${helper}/kick-events.php`)).status, 401, 'no token');
    assert.equal((await fetch(`${helper}/kick-events.php`, { headers: { Authorization: 'Bearer NOPE' } })).status, 401, 'a token Kick refuses');

    // Metrr's side, signed in as channel 111.
    const got = [];
    const states = [];
    const tokA = { platform: 'kick', access: 'TOKEN-A', scopes: ['user:read', 'events:subscribe'] };
    const ka = new KickAlerts({
      helper: () => helper,
      call: (fn) => fn(tokA),
      kickApi: async (tok, method, p, body) => {
        const r = await fetch(`${kickUrl}/public/v1${p}`, { method, headers: { Authorization: `Bearer ${tok.access}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return r.json();
      },
      fetch,
      onEvent: (e) => got.push(e),
      onState: (s) => states.push(s),
    });
    // Something delivered before Metrr started isn't played.
    const b = { broadcaster: user('metrr', { user_id: 111 }) };
    assert.equal((await deliver('channel.followed', { ...b, follower: user('early') })).status, 200);
    ka.start();
    await wait(800);
    assert.equal(ka.state, 'on');
    // Only the missing subscriptions were asked for, as webhooks.
    assert.equal(subscribed.length, 1);
    assert.deepEqual(subscribed[0].events.map((e) => e.name), KICK_EVENTS.filter((e) => e !== 'channel.followed'));
    assert.equal(subscribed[0].method, 'webhook');

    const d1 = await deliver('channel.followed', { ...b, follower: user('Viewer_1') });
    assert.equal(d1.status, 200);
    await deliver('kicks.gifted', { ...b, sender: user('Fan'), gift: { amount: 100, name: 'Hype', message: '' } });
    // Another channel's event, a forged one, an old one and a type Metrr doesn't use: none show.
    await deliver('channel.followed', { broadcaster: user('other', { user_id: 222 }), follower: user('not_mine') });
    const forged = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    assert.equal((await deliver('channel.followed', { ...b, follower: user('forged') }, { key: forged })).status, 401);
    await deliver('channel.followed', { ...b, follower: user('stale') }, { ts: new Date(Date.now() - 3600_000).toISOString() });
    await deliver('chat.message.sent', { ...b, sender: user('chatter'), content: 'hi' });
    await wait(3600);
    assert.deepEqual(got.map((e) => `${e.type}:${e.name}`), ['follow:Viewer_1', 'kicks:Fan']);
    assert.ok(got.every((e) => e.platform === 'kick'));

    // The other channel's Metrr gets its own (and saw no picture URLs stored).
    const other = await (await fetch(`${helper}/kick-events.php?since=0`, { headers: { Authorization: 'Bearer TOKEN-B' } })).json();
    assert.deepEqual(other.events.map((e) => e.data.follower.username), ['not_mine']);
    assert.equal(other.events[0].data.follower.profile_picture, null);
    ka.stop();
    assert.equal(ka.state, 'off');

    // An old sign-in (before 0.24) without events:subscribe: says to sign in again, asks Kick nothing.
    const before = subscribed.length;
    const old = new KickAlerts({ helper: () => helper, call: (fn) => fn({ ...tokA, scopes: ['user:read'] }), kickApi: async () => ({ data: [] }), fetch, onEvent: () => {}, onState: () => {} });
    old.start();
    await wait(100);
    assert.equal(old.state, 'error');
    assert.match(old.message, /Sign in with Kick again/);
    assert.equal(subscribed.length, before);
    old.stop();
  } finally {
    php.kill();
    kick.close();
  }
  console.log('kick alerts tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
