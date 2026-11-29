// Twitch chat parsing for the giveaway (app/twitch-chat.js).
const assert = require('node:assert');
const { parseLine, toMessage } = require('../app/twitch-chat.js');

const sub = toMessage(parseLine('@badge-info=subscriber/8;badges=subscriber/6,premium/1;display-name=Max_Misfit;mod=0;subscriber=1 :max_misfit!max_misfit@max_misfit.tmi.twitch.tv PRIVMSG #Jeremy :!enter please'));
assert.deepEqual(
  { channel: sub.channel, user: sub.user, name: sub.name, text: sub.text, subscriber: sub.subscriber, mod: sub.mod },
  { channel: 'jeremy', user: 'max_misfit', name: 'Max_Misfit', text: '!enter please', subscriber: true, mod: false },
);
const mod = toMessage(parseLine('@badges=moderator/1;display-name=Kira\\sSan;mod=1;subscriber=0 :kira!kira@kira.tmi.twitch.tv PRIVMSG #jeremy :!enter'));
assert.equal(mod.mod, true);
assert.equal(mod.name, 'Kira San', 'escaped space in tags');
const boss = toMessage(parseLine('@badges=broadcaster/1;display-name=Jeremy :jeremy!jeremy@jeremy.tmi.twitch.tv PRIVMSG #jeremy :hi :) all'));
assert.equal(boss.broadcaster, true);
assert.equal(boss.text, 'hi :) all', 'text keeps colons');
assert.equal(toMessage(parseLine(':tmi.twitch.tv 001 justinfan123 :Welcome, GLHF!')), null);
assert.equal(toMessage(parseLine('PING :tmi.twitch.tv')), null);
console.log('chat tests passed');
