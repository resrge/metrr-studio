// Kick chat (0.20): reading Kick's live chat, mixing it with Twitch, and sending/moderating via Kick's API.
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { KickChat, fromKick } = require('../app/kick-chat');
const { Community, cleanConfig, SCOPES } = require('../app/community');

const sockets = [];
class FakeWS {
  constructor(url) { this.url = url; this.sent = []; sockets.push(this); setTimeout(() => this.onopen && this.onopen(), 0); }
  send(s) { this.sent.push(s); }
  close() { this.closed = true; this.onclose && this.onclose(); }
  feed(data) { this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}
const pusher = (event, data) => ({ event, data: JSON.stringify(data) });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // --- message conversion ---
  const m = fromKick({ id: 'k1', content: 'gg [emote:37226:KEKW] [emote:1:EZ]', created_at: '2026-12-06T10:00:00Z', sender: { id: 77, username: 'Some_Viewer', slug: 'some-viewer', identity: { color: '#E9113C', badges: [{ type: 'og', text: 'OG' }, { type: 'subscriber', text: 'Subscriber', count: 6 }] } } }, 'metrr');
  assert.equal(m.platform, 'kick');
  assert.equal(m.text, 'gg KEKW EZ');
  assert.equal(m.localEmotes.KEKW.url, 'https://files.kick.com/emotes/37226/fullsize');
  assert.equal(m.login, 'some-viewer');
  assert.equal(m.name, 'Some_Viewer');
  assert.deepEqual(m.badges.map((b) => `${b.set}/${b.version}`), ['og/1', 'subscriber/6']);
  assert.equal(m.mentionsBroadcaster, false);
  assert.equal(fromKick({ content: 'hey @metrr', sender: { username: 'a' } }, 'metrr').mentionsBroadcaster, true);
  assert.equal(fromKick({ content: 'x' }), null);
  const rep = fromKick({ id: 'r', content: 'yes', sender: { username: 'b' }, metadata: { original_sender: { username: 'a' }, original_message: { content: 'hi?' } } });
  assert.deepEqual(rep.reply, { name: 'a', body: 'hi?' });

  // --- the reader on its own ---
  const got = [];
  const cleared = [];
  const states = [];
  const kfetch = async (url) => {
    if (url.endsWith('/missing')) return { ok: false, status: 404, json: async () => ({}) };
    if (url.endsWith('/blocked')) return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 9, user_id: 4242, chatroom: { id: 555 } }) };
  };
  const kc = new KickChat({ fetch: kfetch, WebSocket: FakeWS, onMessage: (x) => got.push(x), onClear: (t) => cleared.push(t), onState: (s) => states.push(s) });
  await kc.connect('https://kick.com/Metrr');
  assert.equal(kc.slug, 'metrr');
  assert.deepEqual(kc.info, { chatroomId: 555, userId: '4242', channelId: '9' });
  const ws = sockets.at(-1);
  assert.ok(ws.url.startsWith('wss://ws-us2.pusher.com/app/'));
  ws.feed(pusher('pusher:connection_established', { socket_id: '1.2' }));
  assert.deepEqual(JSON.parse(ws.sent[0]), { event: 'pusher:subscribe', data: { auth: '', channel: 'chatrooms.555.v2' } });
  ws.feed({ event: 'pusher_internal:subscription_succeeded', channel: 'chatrooms.555.v2', data: '{}' });
  assert.equal(kc.state, 'joined');
  ws.feed({ event: 'pusher:ping', data: {} });
  assert.equal(JSON.parse(ws.sent.at(-1)).event, 'pusher:pong');
  ws.feed(pusher('App\\Events\\ChatMessageEvent', { id: 'a1', content: 'hello', sender: { id: 1, username: 'x', slug: 'x', identity: { color: '#fff', badges: [] } } }));
  assert.equal(got.length, 1);
  ws.feed(pusher('App\\Events\\MessageDeletedEvent', { message: { id: 'a1' } }));
  ws.feed(pusher('App\\Events\\UserBannedEvent', { user: { slug: 'Troll' } }));
  ws.feed(pusher('App\\Events\\ChatroomClearEvent', {}));
  assert.deepEqual(cleared, [{ id: 'a1', platform: 'kick' }, { login: 'troll', platform: 'kick' }, { all: true, platform: 'kick' }]);
  ws.feed('not json');
  // drops reconnect
  const before = sockets.length;
  ws.onclose();
  assert.equal(kc.state, 'offline');
  await tick(1100);
  assert.equal(sockets.length, before + 1, 'reconnects after a drop');
  kc.stop();

  await kc.connect('missing');
  assert.equal(kc.state, 'error');
  assert.match(kc.error, /no Kick channel called missing/);
  // kick.com's bot check: a typed-in chatroom still works
  await kc.connect('blocked', 777);
  assert.equal(kc.info.chatroomId, 777);
  sockets.at(-1).feed(pusher('pusher:connection_established', {}));
  assert.match(sockets.at(-1).sent[0], /chatrooms\.777\.v2/);
  kc.stop();

  // --- config ---
  const c = cleanConfig({ kickChannel: 'https://kick.com/Some_Streamer', kickChatroomId: '123abc', quickMessages: [' !discord ', '', 'hi', ...Array(20).fill('x')] });
  assert.equal(c.kickChannel, 'some_streamer');
  assert.equal(c.kickChatroomId, 0);
  assert.equal(c.quickMessages.length, 12);
  assert.equal(c.quickMessages[0], '!discord');
  assert.ok(cleanConfig(null).quickMessages.length > 0, 'comes with a few quick messages');

  // --- the hub: signed in with Kick ---
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-'));
  const emitted = [];
  const kcalls = [];
  let kickTok = { platform: 'kick', access: 'k', userId: 4242, login: 'Metrr', scopes: ['user:read', 'chat:write', 'moderation:ban', 'moderation:chat_message:manage'] };
  const fetchFake = async (url) => {
    if (url.includes('7tv.io/v3/users/kick/4242')) return { ok: true, status: 200, json: async () => ({ emote_set: { emotes: [{ id: 'e1', name: 'Sadge', data: { host: { url: '//cdn.7tv.app/emote/e1', files: [{ name: '1x.webp', format: 'WEBP' }] } } }] } }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const com = new Community({
    dir, clientId: 'cid', twitchToken: () => null, freshToken: async () => null,
    kickToken: () => kickTok,
    kickCall: async (method, p, body) => {
      kcalls.push({ method, p, body });
      if (p === '/channels') return { data: [{ slug: 'metrr' }] };
      if (p === '/chat') return { data: { is_sent: body.content !== 'nope', message_id: 'z' } };
      return null;
    },
    kickFetch: kfetch,
    emit: (ch, d) => emitted.push([ch, d]), playSound: () => {},
    fetch: fetchFake, WebSocket: FakeWS,
  });
  com.start();
  await tick(10);
  assert.equal(com.kick.slug, 'metrr', 'reads your own Kick chat when signed in with Kick');
  const kws = sockets.at(-1);
  kws.feed(pusher('pusher:connection_established', {}));
  kws.feed({ event: 'pusher_internal:subscription_succeeded', data: '{}' });
  await tick(10);
  const ks = com.status().kick;
  assert.equal(ks.state, 'joined');
  assert.equal(ks.canChat, true);
  assert.equal(ks.isBroadcaster, true);
  assert.equal(ks.canMod, true);
  assert.ok(com.kickEmotes.ch7tv.Sadge, '7TV emotes for Kick');
  kws.feed(pusher('App\\Events\\ChatMessageEvent', { id: 'q', content: 'yo', sender: { id: 5, username: 'v', slug: 'v', identity: {} } }));
  assert.equal(com.snapshot().recent.at(-1).platform, 'kick');

  await com.send('hello kick', 'q');
  assert.deepEqual(kcalls.at(-1), { method: 'POST', p: '/chat', body: { broadcaster_user_id: 4242, content: 'hello kick', type: 'user', reply_to_message_id: 'q' } });
  await assert.rejects(() => com.send('nope'), /didn’t send/);
  await com.ban(5, 600, 'spam', 'kick');
  assert.deepEqual(kcalls.at(-1), { method: 'POST', p: '/moderation/bans', body: { broadcaster_user_id: 4242, user_id: 5, duration: 10, reason: 'spam' } });
  await com.ban(5, 0, '', 'kick');
  assert.equal(kcalls.at(-1).body.duration, undefined, 'a ban has no duration');
  await com.deleteMessage('q', 'kick');
  assert.deepEqual(kcalls.at(-1), { method: 'DELETE', p: '/chat/q', body: undefined });
  // sending to Twitch without a Twitch sign-in says so
  await assert.rejects(() => com.send('hi', null, 'twitch'), /Sign in with Twitch/);
  // an old Kick sign-in (before 0.20) can read but not chat
  kickTok = { ...kickTok, scopes: undefined };
  assert.equal(com.status().kick.canChat, false);
  await assert.rejects(() => com.send('hi'), /Sign in with Kick again/);
  kickTok = { ...kickTok, scopes: ['chat:write'] };

  // Kick clears only touch Kick messages
  com.recent.push({ id: 't1', platform: 'twitch', login: 'v' });
  kws.feed(pusher('App\\Events\\UserBannedEvent', { user: { slug: 'v' } }));
  assert.deepEqual(com.recent.map((x) => x.id), ['t1']);

  // a Kick channel set by hand wins, and turning it off stops Kick chat
  com.setConfig({ ...com.config, kickChannel: 'other' });
  await tick(10);
  assert.equal(com.kick.slug, 'other');
  kickTok = null;
  com.setConfig({ ...com.config, kickChannel: '' });
  await tick(10);
  assert.equal(com.kick.slug, '');
  assert.equal(com.status().kick.state, 'off');

  // --- the hub: signed in with Twitch, reading Kick too ---
  const tTok = { platform: 'twitch', access: 'a', userId: '1', login: 'metrr', scopes: SCOPES };
  const com2 = new Community({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'kick2-')), clientId: 'cid', twitchToken: () => tTok, freshToken: async () => tTok,
    kickToken: () => null, kickCall: async () => { throw new Error('no'); }, kickFetch: kfetch,
    emit: () => {}, playSound: () => {}, fetch: fetchFake, WebSocket: FakeWS,
  });
  com2.setConfig({ kickChannel: 'metrr' });
  await tick(10);
  assert.equal(com2.channel, 'metrr');
  assert.equal(com2.kick.slug, 'metrr');
  const st2 = com2.status();
  assert.equal(st2.kick.signedIn, false);
  assert.equal(st2.kick.canChat, false);
  await assert.rejects(() => com2.send('hi', null, 'kick'), /Sign in with Kick/);
  const irc = sockets.find((s) => s.url.includes('irc-ws') && s.sent.includes('JOIN #metrr'));
  irc.feed('@badges=;color=#ff0000;display-name=Viewer;emotes=;id=c1;user-id=5 :viewer!v@v PRIVMSG #metrr :hello');
  assert.equal(com2.recent.at(-1).platform, 'twitch', 'Twitch messages are marked too');
  com.stop();
  com2.stop();

  console.log('kick chat tests passed');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
