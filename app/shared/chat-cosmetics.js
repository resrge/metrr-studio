// Metrr chat cosmetics (shared): 7TV badges and name paints, and pronouns (pronouns.alejo.io).
// 7TV: the same two sources 7TV's own extension uses. A lookup for each new chatter
// (POST 7tv.io/v3/bridge/event-api) and the channel's live event feed (events.7tv.io), which
// sends paints and badges as people change them. Both arrive as event-API "dispatch" messages.
(function (root) {
  'use strict';

  // 7TV packs colours as RGBA in one 32-bit number.
  function rgba(n) {
    if (n === null || n === undefined) return '';
    var r = (n >>> 24) & 255, g = (n >>> 16) & 255, b = (n >>> 8) & 255, a = n & 255;
    return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (a / 255).toFixed(3) + ')';
  }

  function gradientCss(g) {
    var args = [];
    if (g.function === 'LINEAR_GRADIENT') args.push((g.angle || 0) + 'deg');
    else if (g.function === 'RADIAL_GRADIENT') args.push(g.shape || 'circle');
    else if (g.function === 'CONIC_GRADIENT') args.push('from ' + (g.angle || 0) + 'deg');
    else if (g.function === 'URL') return { image: 'url("' + String(g.image_url || '').replace(/"/g, '') + '")', pos: '', size: '', repeat: g.canvas_repeat || 'unset' };
    (g.stops || []).forEach(function (s) { args.push(rgba(s.color) + ' ' + s.at * 100 + '%'); });
    var fn = (g.repeat ? 'repeating-' : '') + g.function.toLowerCase().replace('_', '-');
    return {
      image: fn + '(' + args.join(', ') + ')',
      pos: g.at && g.at.length === 2 ? g.at[0] * 100 + '% ' + g.at[1] * 100 + '%' : '',
      size: g.size && g.size.length === 2 ? g.size[0] * 100 + '% ' + g.size[1] * 100 + '%' : '',
      repeat: g.canvas_repeat || 'unset',
    };
  }

  /** A 7TV paint as inline styles for the name (same rules as 7TV's extension). */
  function paintStyle(paint) {
    var p = paint || {};
    var grads = p.gradients && p.gradients.length ? p.gradients : null;
    if (!grads && p.function) {
      // older single-gradient format
      grads = [{ function: p.function, canvas_repeat: '', size: [1, 1], shape: p.shape, image_url: p.image_url, stops: p.stops || [], repeat: Boolean(p.repeat), angle: p.angle }];
    }
    grads = (grads || []).map(gradientCss);
    if (!grads.length) return null;
    var style = {
      backgroundImage: grads.map(function (g) { return g.image; }).join(', '),
      backgroundPosition: grads.map(function (g) { return g.pos || '0% 0%'; }).join(', '),
      backgroundSize: grads.map(function (g) { return g.size || 'auto'; }).join(', '),
      backgroundRepeat: grads.map(function (g) { return g.repeat; }).join(', '),
      filter: (p.shadows || []).map(function (s) { return 'drop-shadow(' + s.x_offset + 'px ' + s.y_offset + 'px ' + s.radius + 'px ' + rgba(s.color) + ')'; }).join(' '),
    };
    if (p.color) style.color = rgba(p.color);
    if (p.text) {
      if (p.text.weight) style.fontWeight = String(p.text.weight * 100);
      if (p.text.transform) style.textTransform = p.text.transform;
      if (p.text.stroke) {
        style.webkitTextStrokeWidth = p.text.stroke.width + 'px';
        style.webkitTextStrokeColor = rgba(p.text.stroke.color);
      }
    }
    return style;
  }

  function badgeUrl(host) {
    if (!host || !host.url) return '';
    var files = host.files || [];
    var pick = files.filter(function (f) { return /^2x/.test(f.name); })[0] || files[files.length - 1] || files[0];
    if (!pick) return '';
    return (host.url.indexOf('//') === 0 ? 'https:' : '') + host.url + '/' + pick.name;
  }

  function pronounText(list, id, alt) {
    var a = list[id];
    if (!a) return '';
    var b = alt && list[alt];
    if (b) return a.subject + '/' + b.subject;
    return a.singular ? a.subject : a.subject + '/' + a.object;
  }

  /**
   * The live part: keeps who wears which paint/badge. onChange(twitchUserId) is called when a
   * chatter's look changes, so the widget can repaint their name.
   */
  function Cosmetics(onChange) {
    this.onChange = onChange;
    this.defs = {}; // cosmetic id -> { kind, data }
    this.paintOf = {}; // twitch id -> cosmetic id
    this.badgeOf = {};
    this.asked = {}; // login -> true
    this.queue = [];
    this.timer = null;
    this.ws = null;
    this.roomId = '';
    this.enabled = true;
    this.pronouns = { list: null, of: {}, asked: {} };
  }

  Cosmetics.prototype.dispatch = function (type, body) {
    var obj = body && body.object;
    if (!obj) return;
    var self = this;
    if (type === 'cosmetic.create' && obj.id && obj.kind) {
      this.defs[obj.id] = { kind: obj.kind, data: obj.data || {} };
      // someone may already be wearing it
      Object.keys(this.paintOf).concat(Object.keys(this.badgeOf)).forEach(function (uid) {
        if (self.paintOf[uid] === obj.id || self.badgeOf[uid] === obj.id) self.onChange(uid);
      });
      return;
    }
    if (type !== 'entitlement.create' && type !== 'entitlement.delete') return;
    if (obj.kind !== 'PAINT' && obj.kind !== 'BADGE') return;
    var map = obj.kind === 'PAINT' ? this.paintOf : this.badgeOf;
    ((obj.user && obj.user.connections) || [])
      .filter(function (c) { return String(c.platform).toUpperCase() === 'TWITCH' && c.id; })
      .forEach(function (c) {
        var uid = String(c.id);
        if (type === 'entitlement.create') map[uid] = obj.ref_id;
        else if (map[uid] === obj.ref_id) delete map[uid];
        self.onChange(uid);
      });
  };

  Cosmetics.prototype.paintFor = function (uid) {
    var d = this.defs[this.paintOf[uid]];
    return d && d.kind === 'PAINT' ? paintStyle(d.data) : null;
  };

  Cosmetics.prototype.badgeFor = function (uid) {
    var d = this.defs[this.badgeOf[uid]];
    if (!d || d.kind !== 'BADGE') return null;
    var url = badgeUrl(d.data.host);
    return url ? { url: url, title: d.data.tooltip || d.data.name || '7TV' } : null;
  };

  /** Ask 7TV about a chatter we haven't seen yet (batched). */
  Cosmetics.prototype.lookup = function (login) {
    if (!this.enabled || !login || this.asked[login]) return;
    this.asked[login] = true;
    this.queue.push(login);
    var self = this;
    if (!this.timer) this.timer = setTimeout(function () { self.flush(); }, 400);
  };

  Cosmetics.prototype.flush = function () {
    this.timer = null;
    var batch = this.queue.splice(0, 100);
    if (!batch.length) return;
    var self = this;
    (this.fetch || fetch)('https://7tv.io/v3/bridge/event-api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: batch.map(function (l) { return 'username:' + l; }) }),
    })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (list) {
        // cosmetics first, so entitlements find their definitions
        (Array.isArray(list) ? list : [])
          .slice()
          .sort(function (a, b) { return (a.type === 'cosmetic.create' ? 0 : 1) - (b.type === 'cosmetic.create' ? 0 : 1); })
          .forEach(function (d) { self.dispatch(d.type, d.body); });
      })
      .catch(function () { /* 7TV unreachable: names stay plain */ });
    if (this.queue.length) this.timer = setTimeout(function () { self.flush(); }, 400);
  };

  /** Live updates for the channel: paints and badges as chatters change them. */
  Cosmetics.prototype.listen = function (roomId) {
    this.roomId = roomId;
    this.stop();
    if (!this.enabled || !roomId) return;
    var self = this;
    var ws;
    try {
      ws = new (this.WebSocket || WebSocket)('wss://events.7tv.io/v3');
    } catch (e) {
      return;
    }
    this.ws = ws;
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.op === 1) {
        var cond = { ctx: 'channel', platform: 'TWITCH', id: String(roomId) };
        ['cosmetic.*', 'entitlement.*'].forEach(function (type) {
          ws.send(JSON.stringify({ op: 35, d: { type: type, condition: cond } }));
        });
      } else if (msg.op === 0 && msg.d) self.dispatch(msg.d.type, msg.d.body);
      else if (msg.op === 4) ws.close(); // server asks us to reconnect
    };
    ws.onclose = function () {
      if (self.ws !== ws) return;
      self.ws = null;
      setTimeout(function () { if (!self.ws && self.roomId === roomId) self.listen(roomId); }, 5000);
    };
  };

  Cosmetics.prototype.stop = function () {
    var ws = this.ws;
    this.ws = null;
    if (ws) try { ws.close(); } catch (e) { /* closed */ }
  };

  /** Pronouns from pronouns.alejo.io (what the "He/Him" tags in many Twitch chats use). */
  Cosmetics.prototype.pronounLookup = function (login, done) {
    var P = this.pronouns;
    if (P.of[login] !== undefined) return P.of[login];
    if (P.asked[login]) return '';
    P.asked[login] = true;
    var list = P.list
      ? Promise.resolve(P.list)
      : (P.listing = P.listing || (this.fetch || fetch)('https://api.pronouns.alejo.io/v1/pronouns').then(function (r) { return r.json(); }).then(function (l) { P.list = l || {}; return P.list; }));
    Promise.all([list, (this.fetch || fetch)('https://api.pronouns.alejo.io/v1/users/' + encodeURIComponent(login)).then(function (r) { return r.ok ? r.json() : null; })])
      .then(function (res) {
        var u = res[1];
        P.of[login] = u ? pronounText(res[0] || {}, u.pronoun_id, u.alt_pronoun_id) : '';
        if (P.of[login]) done(login);
      })
      .catch(function () { P.of[login] = ''; });
    return '';
  };

  var api = { Cosmetics: Cosmetics, paintStyle: paintStyle, badgeUrl: badgeUrl, pronounText: pronounText, rgba: rgba };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MetrrCosmetics = api;
})(this);
