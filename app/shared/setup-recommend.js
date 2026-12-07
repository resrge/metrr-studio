// Metrr setup wizard: from what you do, your encoders and your upload speed, the settings to use.
(function (root) {
  'use strict';

  // What each service takes (kbps) for a 1080p60 stream. Twitch: 6000 for most channels.
  var CAPS = { twitch: 6000, youtube: 12000, kick: 8000, custom: 6000 };
  var ORDER = ['nvenc', 'amf', 'qsv', 'x264'];
  var NAMES = { nvenc: 'NVIDIA NVENC', amf: 'AMD AMF', qsv: 'Intel QuickSync', x264: 'x264 (software, uses the CPU)' };

  function bestEncoder(encoders, codec) {
    for (var i = 0; i < ORDER.length; i++) {
      var id = ORDER[i];
      if (encoders.some(function (e) { return e.id === id && e.available && (e.codec || 'h264') === codec; })) return id;
    }
    return null;
  }

  /**
   * @param o { stream: bool, record: bool, service, uploadKbps (measured or typed, or null), encoders }
   * @returns the settings patch plus the reasons, for the wizard to show
   */
  function recommend(o) {
    var encoders = o.encoders || [];
    var enc = bestEncoder(encoders, 'h264') || 'x264';
    var hw = enc !== 'x264';
    var cap = CAPS[o.service] || CAPS.custom;
    var why = [];
    var streamKbps = cap;
    if (o.stream) {
      if (o.uploadKbps) {
        // Leave a quarter of the upload for everything else (chat, games, other people at home).
        streamKbps = Math.min(cap, Math.floor((o.uploadKbps * 0.75) / 500) * 500);
        why.push('Upload ' + (o.uploadKbps / 1000).toFixed(1) + ' Mbps: streaming at ' + streamKbps + ' kbps leaves room for everything else.');
      } else {
        why.push('No upload test: ' + streamKbps + ' kbps is ' + (o.service === 'custom' ? 'a safe start' : 'the most ' + serviceName(o.service) + ' takes') + '. Lower it if the stream drops frames.');
      }
      streamKbps = Math.max(2500, streamKbps);
    }
    var w = 1920, h = 1080, fps = 60;
    if (o.stream) {
      if (streamKbps >= 5500 && hw) { /* 1080p60 */ }
      else if (streamKbps >= 4500 && hw) { w = 1280; h = 720; fps = 60; }
      else if (streamKbps >= 4500) { w = 1280; h = 720; fps = 60; }
      else { w = 1280; h = 720; fps = 30; }
    } else if (!hw) {
      fps = 30;
    }
    if (!hw) why.push('No graphics card encoder found, so the CPU encodes: ' + (fps === 30 ? '30 fps' : 'a smaller canvas') + ' keeps it smooth.');
    else why.push(NAMES[enc] + ' encodes on your graphics card, so games keep their frame rate.');

    var hevcHw = encoders.some(function (e) { return e.codec === 'hevc' && e.available && e.id !== 'x264'; });
    var codec = hevcHw ? 'hevc' : 'h264';
    var big = h >= 1080;
    var recKbps = codec === 'hevc' ? (big ? 16000 : 10000) : big ? 24000 : 15000;
    if (o.record) why.push('Recordings: ' + (codec === 'hevc' ? 'HEVC (half the size of H.264)' : 'H.264') + ' at ' + (recKbps / 1000) + ' Mbps, in MKV so nothing is lost if the PC crashes (Settings → Output turns them into MP4 in seconds).');

    var patch = { encoder: enc, canvasWidth: w, canvasHeight: h, fps: fps, setupDone: true };
    if (o.stream) patch.streamBitrateKbps = streamKbps;
    if (o.record) Object.assign(patch, { recordCodec: codec, bitrateKbps: recKbps, recordFormat: 'mkv' });
    return { patch: patch, why: why, encoderName: NAMES[enc] };
  }

  function serviceName(s) {
    return { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' }[s] || 'the service';
  }

  var api = { recommend: recommend, bestEncoder: bestEncoder, CAPS: CAPS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MetrrSetup = api;
})(this);
