// Stream addresses from a server and a key (0.24: SRT and WHIP besides RTMP).
const assert = require('node:assert/strict');
const { streamTarget, needsKey, protocolOf } = require('../app/stream-url');

assert.deepEqual(streamTarget('rtmp://live.twitch.tv/app/', 'live_1'), { url: 'rtmp://live.twitch.tv/app/live_1' });
assert.deepEqual(streamTarget('rtmps://fa723fc1b171.global-contribute.live-video.net/app', 'sk_x'), { url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app/sk_x' });
assert.deepEqual(streamTarget('srt://ingest.example.com:9000', 'my key'), { url: 'srt://ingest.example.com:9000?streamid=my%20key' });
assert.deepEqual(streamTarget('srt://ingest.example.com:9000?latency=2000000', 'k'), { url: 'srt://ingest.example.com:9000?latency=2000000&streamid=k' });
assert.deepEqual(streamTarget('srt://x:1?streamid=already', 'k'), { url: 'srt://x:1?streamid=already' });
assert.deepEqual(streamTarget('srt://x:1', ''), { url: 'srt://x:1' });
assert.deepEqual(streamTarget(' https://whip.example/whip/abc ', 'TOKEN'), { url: 'https://whip.example/whip/abc', bearer: 'TOKEN' });
assert.deepEqual(streamTarget('https://whip.example/whip/abc', ''), { url: 'https://whip.example/whip/abc' });
assert.equal(needsKey('rtmp://x/app'), true);
assert.equal(needsKey('srt://x:1'), false);
assert.equal(needsKey('https://x/whip'), false);
assert.deepEqual(['rtmp://a', 'RTMPS://a', 'SRT://a', 'http://a'].map(protocolOf), ['rtmp', 'rtmps', 'srt', 'whip']);
console.log('stream url tests passed');
