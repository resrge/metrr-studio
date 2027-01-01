// Where a stream goes, from a server and a key (0.24: SRT and WHIP besides RTMP).
//
//   rtmp(s)://server/app + key     → rtmp(s)://server/app/key
//   srt://host:port + key          → srt://host:port?streamid=key (unless the address has one)
//   https://… (WHIP) + key         → that address, with the key as its bearer token

function protocolOf(server) {
  const s = String(server || '').trim().toLowerCase();
  if (s.startsWith('srt://')) return 'srt';
  if (s.startsWith('https://') || s.startsWith('http://')) return 'whip';
  if (s.startsWith('rtmps://')) return 'rtmps';
  return 'rtmp';
}

/** Does this protocol need a stream key? (SRT and WHIP may carry everything in the address.) */
const needsKey = (server) => ['rtmp', 'rtmps'].includes(protocolOf(server));

/** { url, bearer? } for the engine's startOutput. */
function streamTarget(server, key) {
  const s = String(server || '').trim();
  const k = String(key || '').trim();
  switch (protocolOf(s)) {
    case 'srt':
      if (!k || /[?&]streamid=/i.test(s)) return { url: s };
      return { url: `${s}${s.includes('?') ? '&' : '?'}streamid=${encodeURIComponent(k)}` };
    case 'whip':
      return k ? { url: s, bearer: k } : { url: s };
    default:
      return { url: `${s.replace(/\/+$/, '')}/${k}` };
  }
}

module.exports = { protocolOf, needsKey, streamTarget };
