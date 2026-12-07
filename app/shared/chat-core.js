// Metrr chat core (shared by Metrr Studio, its overlays, and the Metrr Chat widget for XENEON EDGE):
// FrankerFaceZ). No DOM here, so it can be tested on its own.
(function (root) {
  'use strict';

  // ---------------------------------------------------------------------------
  // IRC
  // ---------------------------------------------------------------------------

  function unescapeTag(v) {
    return v.replace(/\\(.)/g, function (_, c) {
      return c === 's' ? ' ' : c === ':' ? ';' : c === 'r' ? '\r' : c === 'n' ? '\n' : c;
    });
  }

  /** One IRC line (with IRCv3 tags) to { tags, prefix, user, command, params, text }. */
  function parseIrc(line) {
    var rest = line;
    var tags = {};
    if (rest.charAt(0) === '@') {
      var sp = rest.indexOf(' ');
      rest.slice(1, sp).split(';').forEach(function (kv) {
        var eq = kv.indexOf('=');
        if (eq < 0) tags[kv] = '';
        else tags[kv.slice(0, eq)] = unescapeTag(kv.slice(eq + 1));
      });
      rest = rest.slice(sp + 1);
    }
    var prefix = '';
    if (rest.charAt(0) === ':') {
      var sp2 = rest.indexOf(' ');
      prefix = rest.slice(1, sp2);
      rest = rest.slice(sp2 + 1);
    }
    var textAt = rest.indexOf(' :');
    var text = textAt >= 0 ? rest.slice(textAt + 2) : '';
    var params = (textAt >= 0 ? rest.slice(0, textAt) : rest).split(' ').filter(Boolean);
    return { tags: tags, prefix: prefix, user: prefix.split('!')[0], command: params[0] || '', params: params.slice(1), text: text };
  }

  // ---------------------------------------------------------------------------
  // Names and colours
  // ---------------------------------------------------------------------------

  // Twitch's default name colours, for people who never picked one.
  var DEFAULT_COLORS = ['#FF0000', '#0000FF', '#008000', '#B22222', '#FF7F50', '#9ACD32', '#FF4500', '#2E8B57', '#DAA520', '#D2691E', '#5F9EA0', '#1E90FF', '#FF69B4', '#8A2BE2', '#00FF7F'];

  function defaultColor(login) {
    var h = 0;
    for (var i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) >>> 0;
    return DEFAULT_COLORS[h % DEFAULT_COLORS.length];
  }

  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function luminance(rgb) {
    var c = rgb.map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  /** Lightens name colours that would be hard to read on a dark background. */
  function readableColor(hex, background) {
    var rgb = hexToRgb(hex);
    var bg = hexToRgb(background) || [0, 0, 0];
    if (!rgb) return hex;
    var darkBg = luminance(bg) < 0.4;
    var target = darkBg ? [255, 255, 255] : [0, 0, 0];
    var contrast = function (a, b) {
      var la = luminance(a), lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    var out = rgb;
    for (var t = 0; t < 10 && contrast(out, bg) < 4; t++) {
      out = out.map(function (v, i) { return Math.round(v + (target[i] - v) * 0.2); });
    }
    return '#' + out.map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
  }

  // ---------------------------------------------------------------------------
  // Emotes
  // ---------------------------------------------------------------------------
  // An emote map is name -> { name, url, staticUrl, provider, zeroWidth, width?, height? }.

  // BetterTTV's zero-width emotes are a fixed list rather than a flag.
  var BTTV_ZERO_WIDTH = ['SoSnowy', 'IceCold', 'SantaHat', 'TopHat', 'ReinDeer', 'CandyCane', 'cvMask', 'cvHazmat'];

  function from7tv(list) {
    var map = {};
    (Array.isArray(list) ? list : []).forEach(function (e) {
      var data = e.data || {};
      var host = data.host || {};
      if (!host.url || !e.name) return;
      var files = (host.files || []).filter(function (f) { return /webp$/i.test(f.name); });
      var pick = files.filter(function (f) { return /^2x/.test(f.name); })[0] || files[0];
      if (!pick) return;
      var base = (host.url.indexOf('//') === 0 ? 'https:' : '') + host.url + '/';
      // flags: ZeroWidth is bit 8 on the emote data (1 << 8); some sets mark it on the active emote too.
      var zw = Boolean(((data.flags || 0) & 256) || ((e.flags || 0) & 1));
      map[e.name] = {
        name: e.name,
        url: base + pick.name,
        staticUrl: base + (pick.static_name || pick.name),
        provider: '7TV',
        zeroWidth: zw,
        width: pick.width,
        height: pick.height,
      };
    });
    return map;
  }

  function fromBttv(list) {
    var map = {};
    (Array.isArray(list) ? list : []).forEach(function (e) {
      if (!e || !e.id || !e.code) return;
      var anim = e.animated || e.imageType === 'gif';
      map[e.code] = {
        name: e.code,
        url: 'https://cdn.betterttv.net/emote/' + e.id + '/2x.webp',
        staticUrl: anim ? 'https://cdn.betterttv.net/emote/' + e.id + '/static/2x.webp' : 'https://cdn.betterttv.net/emote/' + e.id + '/2x.webp',
        provider: 'BTTV',
        zeroWidth: BTTV_ZERO_WIDTH.indexOf(e.code) >= 0,
      };
    });
    return map;
  }

  function fromFfz(sets) {
    var map = {};
    Object.keys(sets || {}).forEach(function (k) {
      ((sets[k] || {}).emoticons || []).forEach(function (e) {
        if (!e || !e.name) return;
        var urls = e.urls || {};
        var still = urls['2'] || urls['1'] || urls['4'];
        if (!still) return;
        var anim = e.animated ? e.animated['2'] || e.animated['1'] : null;
        var fix = function (u) { return u && u.indexOf('//') === 0 ? 'https:' + u : u; };
        map[e.name] = {
          name: e.name,
          url: fix(anim || still),
          staticUrl: fix(still),
          provider: 'FFZ',
          zeroWidth: Boolean(e.modifier),
          width: e.width,
          height: e.height,
        };
      });
    });
    return map;
  }

  function twitchEmoteUrl(id, animated) {
    return 'https://static-cdn.jtvnw.net/emoticons/v2/' + id + '/' + (animated ? 'default' : 'static') + '/dark/2.0';
  }

  /**
   * Splits a message into parts: { type: 'text', text } | { type: 'emote', emote, overlays: [emote] }
   * | { type: 'mention', text }. Twitch emotes come from the message's emotes tag (positions are
   * in code points); everything else is matched word by word against `maps` (first match wins).
   */
  function tokenize(text, emotesTag, maps, opts) {
    opts = opts || {};
    var chars = Array.from(text);
    var ranges = [];
    (emotesTag || '').split('/').forEach(function (part) {
      if (!part) return;
      var c = part.indexOf(':');
      var id = part.slice(0, c);
      part.slice(c + 1).split(',').forEach(function (r) {
        var ab = r.split('-');
        var a = Number(ab[0]), b = Number(ab[1]);
        if (isFinite(a) && isFinite(b) && b >= a) ranges.push({ id: id, a: a, b: b });
      });
    });
    ranges.sort(function (x, y) { return x.a - y.a; });

    var parts = [];
    var pushText = function (s) {
      if (!s) return;
      s.split(/(\s+)/).forEach(function (w) {
        if (!w) return;
        if (/^\s+$/.test(w)) return addText(w);
        var hit = null;
        for (var i = 0; i < maps.length && !hit; i++) if (maps[i] && Object.prototype.hasOwnProperty.call(maps[i], w)) hit = maps[i][w];
        if (hit) return addEmote(hit);
        if (/^@\w+[,:]?$/.test(w)) return parts.push({ type: 'mention', text: w });
        addText(w);
      });
    };
    var addText = function (s) {
      var last = parts[parts.length - 1];
      if (last && last.type === 'text') last.text += s;
      else parts.push({ type: 'text', text: s });
    };
    var addEmote = function (emote) {
      if (emote.zeroWidth) {
        // Stack it on the emote just before it (ignoring the space between them).
        for (var i = parts.length - 1; i >= 0; i--) {
          var p = parts[i];
          if (p.type === 'text' && /^\s*$/.test(p.text)) continue;
          if (p.type === 'emote') {
            p.overlays.push(emote);
            if (i < parts.length - 1) parts.splice(i + 1);
            return;
          }
          break;
        }
      }
      parts.push({ type: 'emote', emote: emote, overlays: [] });
    };

    var pos = 0;
    ranges.forEach(function (r) {
      if (r.a < pos) return;
      pushText(chars.slice(pos, r.a).join(''));
      var name = chars.slice(r.a, r.b + 1).join('');
      addEmote({ name: name, url: twitchEmoteUrl(r.id, true), staticUrl: twitchEmoteUrl(r.id, false), provider: 'Twitch', zeroWidth: false });
      pos = r.b + 1;
    });
    pushText(chars.slice(pos).join(''));
    return parts;
  }

  /** A PRIVMSG / USERNOTICE as the widget shows it, or null. */
  function toMessage(p, channel) {
    var t = p.tags;
    if (p.command !== 'PRIVMSG' && p.command !== 'USERNOTICE') return null;
    var text = p.text || '';
    var action = false;
    var am = /^\u0001ACTION (.*)\u0001$/.exec(text);
    if (am) {
      action = true;
      text = am[1];
    }
    var reply = null;
    if (t['reply-parent-display-name']) {
      reply = { name: t['reply-parent-display-name'], body: t['reply-parent-msg-body'] || '' };
      // Twitch starts the reply text with "@parent ": shown above the message instead.
      var at = '@' + (t['reply-parent-user-login'] || t['reply-parent-display-name']) + ' ';
      if (text.toLowerCase().indexOf(at.toLowerCase()) === 0) {
        // Emote positions count from the start of the original text, so keep them right.
        t = Object.assign({}, t, { emotes: shiftEmotes(t.emotes, Array.from(at).length) });
        text = Array.from(text).slice(Array.from(at).length).join('');
      }
    }
    var login = p.user || t.login || '';
    return {
      id: t.id || String(Date.now() + Math.random()),
      kind: p.command === 'USERNOTICE' ? 'event' : 'chat',
      event: p.command === 'USERNOTICE' ? t['msg-id'] || '' : '',
      system: t['system-msg'] || '',
      login: login,
      userId: t['user-id'] || '',
      name: t['display-name'] || login,
      color: t.color || defaultColor(login),
      badges: (t.badges || '').split(',').filter(Boolean).map(function (b) {
        var s = b.split('/');
        return { set: s[0], version: s[1] || '1' };
      }),
      text: text,
      emotes: t.emotes || '',
      action: action,
      reply: reply,
      firstMessage: t['first-msg'] === '1',
      highlighted: t['msg-id'] === 'highlighted-message',
      bits: Number(t.bits || 0),
      mentionsBroadcaster: channel ? new RegExp('(^|\\W)@?' + channel + '(\\W|$)', 'i').test(text) : false,
      time: Number(t['tmi-sent-ts']) || Date.now(),
    };
  }

  function shiftEmotes(tag, n) {
    if (!tag) return tag;
    return tag
      .split('/')
      .map(function (part) {
        var c = part.indexOf(':');
        var ranges = part
          .slice(c + 1)
          .split(',')
          .map(function (r) {
            var ab = r.split('-').map(Number);
            return ab[0] - n + '-' + (ab[1] - n);
          })
          .filter(function (r) { return Number(r.split('-')[0]) >= 0; });
        return ranges.length ? part.slice(0, c) + ':' + ranges.join(',') : '';
      })
      .filter(Boolean)
      .join('/');
  }

  var api = {
    parseIrc: parseIrc,
    toMessage: toMessage,
    tokenize: tokenize,
    from7tv: from7tv,
    fromBttv: fromBttv,
    fromFfz: fromFfz,
    defaultColor: defaultColor,
    readableColor: readableColor,
    twitchEmoteUrl: twitchEmoteUrl,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MetrrChat = api;
})(this);
