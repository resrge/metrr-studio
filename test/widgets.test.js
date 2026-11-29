// Widget text and time maths (app/shared/widget-format.js).
const assert = require('node:assert');
const WF = require('../app/shared/widget-format.js');

// durations
assert.equal(WF.duration(300000), '5:00');
assert.equal(WF.duration(299001, 'auto', 'up'), '5:00', 'countdown rounds up');
assert.equal(WF.duration(299001, 'auto', 'down'), '4:59', 'stopwatch rounds down');
assert.equal(WF.duration(3725000), '1:02:05');
assert.equal(WF.duration(65000, 'hms'), '0:01:05');
assert.equal(WF.duration(3900000, 'ms'), '65:00');
assert.equal(WF.duration(300000, 's'), '300');
assert.equal(WF.duration(-5), '0:00');

// typed lengths
assert.equal(WF.parseDuration('5:00'), 300);
assert.equal(WF.parseDuration('1:30:00'), 5400);
assert.equal(WF.parseDuration('90'), 90);
assert.equal(WF.parseDuration('10m'), 600);
assert.equal(WF.parseDuration('1h 30m'), 5400);
assert.equal(WF.parseDuration('2m30s'), 150);
assert.equal(WF.parseDuration('abc'), null);
assert.equal(WF.parseDuration(''), null);

// countdown to a time of day: later today, or tomorrow once it's passed
const base = new Date(2026, 10, 28, 18, 0, 0).getTime();
assert.equal(WF.nextTimeOfDay('19:30', base) - base, 90 * 60000);
assert.equal(WF.nextTimeOfDay('17:00', base) - base, 23 * 3600000);
assert.equal(WF.nextTimeOfDay('nope', base), null);

// countdown text, done text
const cd = { widget: 'countdown', text: 'Starting in {time}', doneText: 'Starting now!', duration: 300 };
assert.equal(WF.render(cd, base).text, 'Starting in 5:00', 'not started: full length');
assert.equal(WF.render({ ...cd, endsAt: base + 61000 }, base).text, 'Starting in 1:01');
assert.deepEqual(WF.render({ ...cd, endsAt: base - 1 }, base), { text: 'Starting now!', done: true });
assert.equal(WF.render({ ...cd, doneText: '', endsAt: base - 1 }, base).text, 'Starting in 0:00');
assert.equal(WF.render({ ...cd, remaining: 42000 }, base).text, 'Starting in 0:42', 'paused');

// stopwatch keeps elapsed time across pauses
const sw = { widget: 'stopwatch', text: 'LIVE {time}', elapsed: 60000, startedAt: base - 5000 };
assert.equal(WF.render(sw, base).text, 'LIVE 1:05');
assert.equal(WF.render({ ...sw, startedAt: null }, base).text, 'LIVE 1:00');

// clock
const clk = WF.render({ widget: 'clock', text: '{time} · {weekday}', hour12: true }, new Date(2026, 10, 28, 19, 5, 9).getTime()).text;
assert.ok(clk.startsWith('7:05 PM · '), clk);
assert.equal(WF.render({ widget: 'clock', text: '{time}', hour12: false, seconds: true }, new Date(2026, 10, 28, 9, 5, 9).getTime()).text, '09:05:09');

// counter, unknown tokens left alone
assert.equal(WF.render({ widget: 'counter', text: 'Deaths: {count} {nope}', count: 7 }).text, 'Deaths: 7 {nope}');

console.log('widget tests passed');
