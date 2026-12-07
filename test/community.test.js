const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Community, cleanConfig, fromEventSub, alertText, subathonSeconds, SCOPES } = require('../app/community');

const sockets = [];
class FakeWS {
  constructor(url) { this.url = url; this.sent = []; sockets.push(this); setTimeout(() => this.onopen && this.onopen(), 0); }
  send(s) { this.sent.push(s); }
  close() { this.closed = true; this.onclose && this.onclose(); }
  feed(data) { this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}
const calls = [];
const fetchFake = async (url, opt = {}) => {
  calls.push({ url, method: opt.method || 'GET', body: opt.body ? JSON.parse(opt.body) : null });
  const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
  if (url.includes('/chat/messages')) return json({ data: [{ message_id: 'm', is_sent: JSON.parse(opt.body).message !== 'nope', drop_reason: { message: 'Slow mode' } }] });
  if (url.includes('/eventsub/subscriptions')) return json({ data: [{}] }, 202);
  if (url.includes('/channels/followers')) return json({ total: 120, data: [] });
  if (url.includes('/subscriptions?')) return json({ total: 9, data: [] });
  return json({});
};

(async () => {
  // pure helpers
  const c = cleanConfig({ channel: 'https://twitch.tv/Kispie', alerts: { bits: { min: 100, duration: 999 } } });
  assert.equal(c.channel, 'kispie');
  assert.equal(c.alerts.bits.min, 100);
  assert.equal(c.alerts.bits.duration, 30);
  assert.equal(c.alerts.follow.text, '{name} just followed!');
  assert.equal(alertText('{name} gifted {amount}', { name: 'A', amount: 5 }), 'A gifted 5');
  assert.equal(fromEventSub('channel.subscribe', { user_name: 'X', tier: '1000', is_gift: true }), null);
  assert.deepEqual(
    (({ type, name, amount, tier }) => ({ type, name, amount, tier }))(fromEventSub('channel.subscription.gift', { is_anonymous: true, total: 5, tier: '2000' })),
    { type: 'gift', name: 'Anonymous', amount: 5, tier: 2 },
  );
  assert.equal(subathonSeconds({ sub: 300, gift: 300, bits100: 60 }, { type: 'gift', amount: 5, tier: 1 }), 1500);
  assert.equal(subathonSeconds({ bits100: 60 }, { type: 'bits', amount: 250 }), 150);

  // the hub
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-'));
  const emitted = [];
  const sounds = [];
  const tok = { access: 'a', userId: '1', login: 'metrr', scopes: SCOPES };
  const com = new Community({
    dir, clientId: 'cid', twitchToken: () => tok, freshToken: async () => tok,
    emit: (ch, d) => emitted.push([ch, d]), playSound: (f, v) => sounds.push([f, v]),
    fetch: fetchFake, WebSocket: FakeWS,
  });
  com.setConfig({ alerts: { follow: { sound: 'C:/ding.wav', volume: 0.5, duration: 2 } } });
  com.start();
  await new Promise((r) => setTimeout(r, 5));
  const irc = sockets.find((s) => s.url.includes('irc-ws'));
  assert.ok(irc.sent.includes('JOIN #metrr'), 'joins the signed-in channel');
  irc.feed(':metrr!metrr@metrr.tmi.twitch.tv JOIN #metrr');
  irc.feed('@room-id=1 :tmi.twitch.tv ROOMSTATE #metrr');
  irc.feed('@badges=;color=#ff0000;display-name=Viewer;emotes=;id=c1;user-id=5 :viewer!v@v PRIVMSG #metrr :hello there');
  assert.equal(emitted.filter(([c]) => c === 'community:message').length, 1);
  irc.feed('@target-msg-id=c1 :tmi.twitch.tv CLEARMSG #metrr :hello there');
  assert.equal(com.recent.length, 0);

  // EventSub
  const es = sockets.find((s) => s.url.includes('eventsub'));
  assert.ok(es, 'EventSub connects for your own channel');
  es.feed({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 30 } } });
  await new Promise((r) => setTimeout(r, 20));
  const subs = calls.filter((x) => x.url.includes('/eventsub/subscriptions')).map((x) => x.body.type);
  assert.deepEqual(subs, ['channel.follow', 'channel.subscribe', 'channel.subscription.message', 'channel.subscription.gift', 'channel.cheer', 'channel.raid']);
  assert.equal(calls.find((x) => x.url.includes('eventsub')).body.transport.session_id, 'sess');
  assert.equal(com.status().eventsub, 'on');

  com.subathonAction('start', 3600);
  const note = (id, type, event) => es.feed({ metadata: { message_type: 'notification', message_id: id, subscription_type: type }, payload: { subscription: { type }, event } });
  note('n1', 'channel.follow', { user_name: 'NewFriend', user_login: 'newfriend' });
  note('n1', 'channel.follow', { user_name: 'NewFriend', user_login: 'newfriend' }); // duplicate delivery
  note('n2', 'channel.cheer', { user_name: 'Cheery', user_login: 'cheery', bits: 50 }); // under the bits minimum (1)? no: 50 >= 1
  note('n3', 'channel.subscription.gift', { user_name: 'Gifty', user_login: 'gifty', total: 5, tier: '1000' });
  assert.equal(com.events.length, 3, 'duplicate notification ignored');
  const alerts = emitted.filter(([c, d]) => c === 'community:alert' && d);
  assert.equal(alerts.length, 1, 'one alert at a time');
  assert.equal(alerts[0][1].text, 'NewFriend just followed!');
  assert.deepEqual(sounds, [['C:/ding.wav', 0.5]]);
  assert.equal(com.queue.length, 2, 'the rest wait their turn');
  assert.equal(com.counts.bits, 50);
  const st = com.subathonState();
  assert.ok(st.running && st.remaining >= 3600 + 1500 + 30 - 2 && st.remaining <= 3600 + 1500 + 30, `subathon gained gift + bits time (${st.remaining})`);
  com.skipAlert();
  assert.equal(emitted.filter(([c, d]) => c === 'community:alert' && d).pop()[1].text, 'Cheery cheered 50 bits!');

  // pause / resume / cap
  com.subathonAction('pause');
  const paused = com.subathonState();
  assert.ok(!paused.running && paused.remaining > 0);
  com.subathonAction('add', -60);
  assert.equal(com.subathonState().remaining, paused.remaining - 60);

  // sending
  await com.send('hi chat', 'c9');
  const sent = calls.filter((x) => x.url.includes('/chat/messages')).pop().body;
  assert.deepEqual(sent, { broadcaster_id: '1', sender_id: '1', message: 'hi chat', reply_parent_message_id: 'c9' });
  await assert.rejects(com.send('nope'), /Slow mode/);
  await com.ban('5', 600);
  assert.equal(calls.filter((x) => x.url.includes('/moderation/bans')).pop().body.data.duration, 600);

  // missing permissions: no EventSub, and the UI is told why
  const old = new Community({ dir, clientId: 'c', twitchToken: () => ({ ...tok, scopes: ['channel:manage:broadcast'] }), freshToken: async () => tok, emit: () => {}, playSound: () => {}, fetch: fetchFake, WebSocket: FakeWS });
  old.roomId = '1';
  old.connectEventSub();
  assert.equal(old.status().eventsub, 'needs-permission');
  assert.equal(old.status().canChat, false);

  com.stop();
  console.log('community tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
