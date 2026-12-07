const assert = require('assert');
const { recommend } = require('../app/shared/setup-recommend');
const nv = [{ id: 'nvenc', codec: 'h264', available: true }, { id: 'nvenc', codec: 'hevc', available: true }, { id: 'x264', codec: 'h264', available: true }];
const cpu = [{ id: 'x264', codec: 'h264', available: true }, { id: 'x264', codec: 'hevc', available: true }];

let r = recommend({ stream: true, record: true, service: 'twitch', uploadKbps: 20000, encoders: nv });
assert.deepEqual([r.patch.encoder, r.patch.canvasWidth, r.patch.fps, r.patch.streamBitrateKbps, r.patch.recordCodec], ['nvenc', 1920, 60, 6000, 'hevc']);
r = recommend({ stream: true, record: false, service: 'twitch', uploadKbps: 6500, encoders: nv });
assert.deepEqual([r.patch.canvasWidth, r.patch.fps, r.patch.streamBitrateKbps], [1280, 60, 4500]); // 6.5 Mbps * .75
assert.equal(r.patch.recordCodec, undefined);
r = recommend({ stream: true, record: true, service: 'youtube', uploadKbps: null, encoders: nv });
assert.equal(r.patch.streamBitrateKbps, 12000);
r = recommend({ stream: true, record: true, service: 'kick', uploadKbps: 3000, encoders: cpu });
assert.deepEqual([r.patch.encoder, r.patch.canvasWidth, r.patch.fps, r.patch.streamBitrateKbps, r.patch.recordCodec], ['x264', 1280, 30, 2500, 'h264']); // software HEVC isn't picked
r = recommend({ stream: false, record: true, service: 'twitch', encoders: cpu });
assert.deepEqual([r.patch.canvasWidth, r.patch.fps, r.patch.streamBitrateKbps], [1920, 30, undefined]);
console.log('setup recommendation tests passed');
