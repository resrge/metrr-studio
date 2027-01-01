// Twitch Enhanced Broadcasting (0.20): the Go Live request, and turning Twitch's answer into tracks.
const assert = require('assert');
const EB = require('../app/enhanced-broadcasting');

(async () => {
  // --- GPUs from `reg query` (Windows display adapters) ---
  const reg = [
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}',
    '    Class    REG_SZ    Display',
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0000',
    '    DriverDesc    REG_SZ    NVIDIA GeForce RTX 4070',
    '    DriverVersion    REG_SZ    32.0.15.6614',
    '    MatchingDeviceId    REG_SZ    pci\\ven_10de&dev_2786',
    '    HardwareInformation.qwMemorySize    REG_QWORD    0x300000000',
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0000\\Settings',
    '    Foo    REG_SZ    bar',
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0001',
    '    DriverDesc    REG_SZ    AMD Radeon(TM) Graphics',
    '    MatchingDeviceId    REG_SZ    PCI\\VEN_1002&DEV_164E&REV_C1',
    '    HardwareInformation.MemorySize    REG_BINARY    00000020',
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0002',
    '    DriverDesc    REG_SZ    Microsoft Basic Render Driver',
    '    MatchingDeviceId    REG_SZ    PCI\\VEN_1414&DEV_008C',
  ].join('\r\n');
  const gpus = EB.parseRegGpus(reg);
  assert.equal(gpus.length, 2, 'software adapter left out');
  assert.deepEqual(gpus[0], { model: 'NVIDIA GeForce RTX 4070', vendor_id: 0x10de, device_id: 0x2786, dedicated_video_memory: 12884901888, shared_system_memory: 0, driver_version: '32.0.15.6614' });
  assert.equal(gpus[1].vendor_id, 0x1002);
  assert.equal(gpus[1].dedicated_video_memory, 0x20000000);
  assert.equal(EB.systemOf('10.0.22631', 'win32', 'x64').name, 'Windows 11');
  // Integrated graphics listed first by Windows: the card Metrr renders on goes first for Twitch.
  const igpuFirst = [{ model: 'AMD Radeon(TM) Graphics', vendor_id: 0x1002, dedicated_video_memory: 512 * 1024 ** 2 }, { model: 'NVIDIA GeForce RTX 5070', vendor_id: 0x10de, dedicated_video_memory: 12 * 1024 ** 3 }];
  assert.equal(EB.orderGpus(igpuFirst, 'NVIDIA GeForce RTX 5070').map((g) => g.model)[0], 'NVIDIA GeForce RTX 5070');
  assert.equal(EB.orderGpus(igpuFirst, '').map((g) => g.model)[0], 'NVIDIA GeForce RTX 5070', 'no adapter name: the discrete card');
  assert.equal(EB.orderGpus([{ model: 'AMD Radeon RX 7800 XT', vendor_id: 0x1002, dedicated_video_memory: 16 * 1024 ** 3 }, igpuFirst[0]].reverse(), '')[0].model, 'AMD Radeon RX 7800 XT');
  assert.equal(EB.systemOf('10.0.19045', 'win32', 'x64').build, 19045);

  // --- the request ---
  const post = EB.buildPost({ key: 'live_123_abc?bandwidthtest=true', version: '0.20.0', canvas: { width: 1920, height: 1080, fps: 60 }, vertical: { width: 1080, height: 1920 }, gpus, maxTracks: 4, maxKbps: 0, vodTrack: true });
  assert.equal(post.service, 'IVS');
  assert.equal(post.schema_version, '2025-01-25');
  assert.equal(post.authentication, 'live_123_abc', 'the bandwidth test option stays out of the key');
  assert.deepEqual(post.client.supported_codecs, ['h264']);
  assert.equal(post.preferences.canvases.length, 2);
  assert.deepEqual(post.preferences.canvases[1], { width: 1080, height: 1920, canvas_width: 1080, canvas_height: 1920, framerate: { numerator: 60, denominator: 1 } });
  assert.equal(post.preferences.maximum_video_tracks, 4);
  assert.equal(post.preferences.maximum_aggregate_bitrate, null);
  assert.equal(post.preferences.vod_track_audio, true);
  assert.equal(post.capabilities.gpu[0].model, 'NVIDIA GeForce RTX 4070');
  assert.ok(post.capabilities.cpu.logical_cores >= 1);
  assert.equal(EB.buildPost({ key: 'k', version: '1', canvas: { width: 1280, height: 720, fps: 30 }, vertical: null, gpus: [] }).preferences.canvases.length, 1);

  // --- the answer ---
  const enc = (canvas, w, h, fps, kbps, extra = {}) => ({ type: 'jim_nvenc', width: w, height: h, framerate: { numerator: fps, denominator: 1 }, canvas_index: canvas, settings: { bitrate: kbps, keyint_sec: 2, bf: 2, preset2: 'p6', profile: 'high', rate_control: 'CBR', ...extra } });
  const config = {
    meta: { service: 'IVS', schema_version: '2025-01-25', config_id: 'cfg-42' },
    status: { result: 'warning', html_en_us: '<p>Your GPU driver is <b>old</b>.&nbsp;Update it.</p>' },
    ingest_endpoints: [
      { protocol: 'RTMP', url_template: 'rtmp://iad05.contribute.live-video.net/app/{stream_key}', authentication: 'live_123_abc_v2' },
      { protocol: 'RTMPS', url_template: 'rtmps://iad05.contribute.live-video.net/app/{stream_key}', authentication: 'live_123_abc_v2' },
    ],
    encoder_configurations: [enc(1, 1080, 1920, 60, 4000), enc(0, 1920, 1080, 60, 6000), enc(0, 1280, 720, 30, 2500), enc(0, 852, 480, 30, 1200), enc(1, 720, 1280, 30, 1500)],
    audio_configurations: { live: [{ codec: 'aac', track_id: 0, channels: 2, settings: { bitrate: 160 } }] },
  };
  const plan = EB.planFrom(config, { key: 'live_123_abc?bandwidthtest=true', canvas: { fps: 60 }, vertical: { width: 1080, height: 1920 }, encoder: 'auto', rtmps: false });
  assert.equal(plan.url, 'rtmp://iad05.contribute.live-video.net/app/live_123_abc_v2?bandwidthtest=true&clientConfigId=cfg-42');
  assert.equal(plan.renditions.length, 5);
  assert.deepEqual(plan.renditions[0], { canvas: 0, width: 1920, height: 1080, fps: 60, bitrateKbps: 6000, keyintSec: 2, bFrames: 2, encoder: 'nvenc', preset: 'p6', profile: 'high' }, 'track 0 is the main canvas');
  assert.equal(plan.renditions[1].canvas, 1);
  assert.equal(plan.renditions[2].fps, 30);
  assert.equal(plan.renditions[3].width, 852);
  assert.equal(plan.audioKbps, 160);
  assert.equal(plan.warning, 'Your GPU driver is old. Update it.');
  assert.equal(plan.tracks[1], 'Vertical 1080×1920 60 fps · 4.0 Mbps');
  assert.match(EB.planFrom(config, { key: 'k', canvas: { fps: 60 }, vertical: {}, rtmps: true }).url, /^rtmps:/);
  // no key from Twitch: yours is used
  const noAuth = { ...config, ingest_endpoints: [{ protocol: 'RTMP', url_template: 'rtmp://x.live-video.net/app/{stream_key}' }], meta: {} };
  assert.equal(EB.planFrom(noAuth, { key: 'live_9', canvas: { fps: 60 }, vertical: {} }).url, 'rtmp://x.live-video.net/app/live_9');
  // odd frame rates become whole fractions of the canvas; odd sizes even
  const odd = EB.planFrom({ ...config, encoder_configurations: [enc(0, 1921, 1081, 59.94, 6000)] }, { key: 'k', canvas: { fps: 60 }, vertical: null });
  assert.deepEqual([odd.renditions[0].width, odd.renditions[0].height, odd.renditions[0].fps], [1920, 1080, 60]);
  // Twitch's types → encoders
  // 0.22.1: Twitch only hears about the GPU that encodes; every track uses one encoder.
  const both = [{ model: 'AMD Radeon(TM) Graphics', vendor_id: 0x1002, dedicated_video_memory: 512 * 1024 ** 2 }, { model: 'NVIDIA GeForce RTX 5070', vendor_id: 0x10de, dedicated_video_memory: 12 * 1024 ** 3 }];
  assert.deepEqual(EB.encodingGpus(both, '', 'auto').map((g) => g.model), ['NVIDIA GeForce RTX 5070']);
  assert.deepEqual(EB.encodingGpus(both, '', 'amf').map((g) => g.model), ['AMD Radeon(TM) Graphics']);
  assert.deepEqual(EB.encodingGpus([], '', 'auto'), []);
  // 0.24: an encoder on one GPU ("nvenc:1" = the second NVIDIA GPU)
  const twoNv = [...both, { model: 'NVIDIA GeForce RTX 3050', vendor_id: 0x10de, dedicated_video_memory: 8 * 1024 ** 3 }];
  assert.deepEqual(EB.encodingGpus(twoNv, '', 'nvenc:1').map((g) => g.model), ['NVIDIA GeForce RTX 3050']);
  assert.deepEqual(EB.encodingGpus(twoNv, '', 'nvenc:0').map((g) => g.model), ['NVIDIA GeForce RTX 5070']);
  assert.deepEqual(EB.encodingGpus(both, '', 'nvenc:3').map((g) => g.model), ['NVIDIA GeForce RTX 5070']);
  const mixed = EB.planFrom(
    {
      status: { result: 'success' },
      encoder_configurations: [
        { type: 'jim_nvenc', width: 1920, height: 1080, framerate: { numerator: 60, denominator: 1 }, settings: { bitrate: 7500 }, canvas_index: 0 },
        { type: 'h264_texture_amf', width: 1080, height: 1920, framerate: { numerator: 60, denominator: 1 }, settings: { bitrate: 5000 }, canvas_index: 1 },
      ],
      ingest_endpoints: [{ protocol: 'RTMP', url_template: 'rtmp://ingest.example/app/{stream_key}' }],
    },
    { key: 'live_x', canvas: { fps: 60 }, vertical: { width: 1080, height: 1920 }, encoder: 'auto' },
  );
  assert.deepEqual(mixed.renditions.map((r) => r.encoder), ['nvenc', 'nvenc'], 'the vertical track stays on the stream\'s encoder');
  assert.ok(mixed.detail[1].includes('twitch:h264_texture_amf → nvenc'));
  assert.ok(!('asked' in mixed.renditions[1]));
  assert.deepEqual(EB.planFrom({ ...{ status: { result: 'success' } }, encoder_configurations: [{ type: 'jim_nvenc', width: 1920, height: 1080, settings: { bitrate: 6000 } }], ingest_endpoints: [{ protocol: 'RTMP', url_template: 'rtmp://i/app/{stream_key}' }] }, { key: 'k', canvas: { fps: 60 }, vertical: null, encoder: 'amf' }).renditions[0].encoder, 'amf');
  assert.equal(EB.encoderOf('h264_texture_amf'), 'amf');
  assert.equal(EB.encoderOf('obs_qsv11_v2'), 'qsv');
  assert.equal(EB.encoderOf('something_new', 'nvenc'), 'nvenc');
  assert.equal(EB.encoderOf('something_new', 'auto'), '');

  // errors
  assert.throws(() => EB.planFrom({ status: { result: 'error', html_en_us: 'Your <i>GPU</i> isn’t supported.' } }, { key: 'k', canvas: { fps: 60 } }), (e) => e instanceof EB.EnhancedError && e.message === 'Your GPU isn’t supported.' && e.fallback);
  assert.throws(() => EB.planFrom({ ...config, encoder_configurations: [] }, { key: 'k', canvas: { fps: 60 } }), /didn’t send any video tracks/);
  assert.throws(() => EB.planFrom(config, { key: 'k', canvas: { fps: 60 }, vertical: null }), /Dual Format is off/);
  assert.throws(() => EB.planFrom({ ...config, ingest_endpoints: [{ protocol: 'SRT', url_template: 'srt://x' }] }, { key: 'k', canvas: { fps: 60 }, vertical: {} }), /where to send/);

  // --- talking to Twitch ---
  let sent = null;
  const got = await EB.getConfig(post, async (url, o) => {
    sent = { url, body: JSON.parse(o.body), method: o.method };
    return { ok: true, status: 200, json: async () => config };
  });
  assert.equal(sent.url, 'https://ingest.twitch.tv/api/v3/GetClientConfiguration');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.body.authentication, 'live_123_abc');
  assert.equal(got.meta.config_id, 'cfg-42');
  await assert.rejects(() => EB.getConfig(post, async () => ({ ok: false, status: 400, json: async () => ({ status: { result: 'error', html_en_us: '<p>Bad key</p>' } }) })), /Bad key/);
  await assert.rejects(() => EB.getConfig(post, async () => ({ ok: false, status: 503, json: async () => { throw new Error('x'); } })), /Twitch answered 503/);
  await assert.rejects(() => EB.getConfig(post, async () => { throw new Error('offline'); }), /Couldn’t reach Twitch \(offline\)/);

  console.log('enhanced broadcasting tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
