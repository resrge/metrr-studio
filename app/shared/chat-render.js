// Metrr chat rendering (shared by the chat dock and the Chat box overlay): one message as DOM.
// Uses chat-core.js (MetrrChat) for emotes and readable name colours.
(function (root) {
  'use strict';

  var BADGE_FALLBACK = { broadcaster: ['#e91916', 'B'], moderator: ['#00ad03', 'M'], lead_moderator: ['#00ad03', 'M'], vip: ['#e005b9', 'V'], subscriber: ['#8205b4', 'S'], founder: ['#8205b4', 'F'], verified: ['#9146ff', '✓'], partner: ['#9146ff', '✓'], staff: ['#000000', 'T'], og: ['#00a8a8', 'OG'], gifter: ['#ff7a00', 'G'] };
  // Kick's mark next to Kick messages when both chats are shown together.
  var PLATFORM_MARK = { twitch: ['#9146ff', 'T', 'Twitch'], kick: ['#53fc18', 'K', 'Kick'] };

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /**
   * @param m    a message from MetrrChat.toMessage
   * @param ctx  { core, maps, badges: { global, channel }, look: { paint(uid), badge(uid), pronoun(login) },
   *               kickMaps: emote maps for Kick messages (their own [emote:] codes come with the message),
 *               opts: { animated, badges, cosmetics, pronouns, boostNames, background, times, platforms } }
   */
  function renderMessage(m, ctx) {
    var doc = ctx.doc || root.document;
    var C = ctx.core;
    var o = ctx.opts || {};
    var row = el(doc, 'div', 'mc-msg');
    row.dataset.mid = m.id;
    row.dataset.uid = m.userId || '';
    if (m.kind === 'event') row.classList.add('mc-event');
    if (m.action) row.classList.add('mc-action');
    if (m.highlighted) row.classList.add('mc-highlight');
    if (m.mentionsBroadcaster) row.classList.add('mc-mention');
    if (m.firstMessage) row.classList.add('mc-first');

    if (m.kind === 'event' && m.system) row.appendChild(el(doc, 'div', 'mc-system', m.system));
    if (m.kind === 'event' && !m.text) return row;
    if (m.reply) {
      var rp = el(doc, 'div', 'mc-reply');
      rp.appendChild(el(doc, 'span', 'mc-reply-to', '↳ @' + m.reply.name + ': '));
      rp.appendChild(el(doc, 'span', '', m.reply.body));
      row.appendChild(rp);
    }
    if (m.firstMessage) row.appendChild(el(doc, 'div', 'mc-tag', 'First message'));

    var line = el(doc, 'div', 'mc-line');
    if (o.times) {
      var d = new Date(m.time);
      line.appendChild(el(doc, 'span', 'mc-time', (d.getHours() % 12 || 12) + ':' + ('0' + d.getMinutes()).slice(-2)));
    }
    var kick = m.platform === 'kick';
    if (o.platforms && PLATFORM_MARK[m.platform || 'twitch']) {
      var pm = PLATFORM_MARK[m.platform || 'twitch'];
      var mk = el(doc, 'span', 'mc-plat mc-plat-' + (m.platform || 'twitch'), pm[1]);
      mk.title = pm[2];
      line.appendChild(mk);
    }
    // 7TV paints/badges and pronouns are looked up by Twitch account, so not for Kick messages.
    var look = kick ? {} : ctx.look || {};
    if (o.badges !== false) {
      var bs = el(doc, 'span', 'mc-badges');
      (m.badges || []).forEach(function (b) {
        var key = b.set + '/' + b.version;
        var info = (!kick && ctx.badges && (ctx.badges.channel[key] || ctx.badges.global[key])) || null;
        var fallback = function () {
          if (!BADGE_FALLBACK[b.set]) return null;
          var f = el(doc, 'span', 'mc-badge mc-fb', BADGE_FALLBACK[b.set][1]);
          if (b.title) f.title = b.title;
          f.style.background = BADGE_FALLBACK[b.set][0];
          return f;
        };
        if (info && info.url) {
          var img = el(doc, 'img', 'mc-badge');
          img.src = info.url;
          img.alt = info.title;
          img.title = info.title;
          img.onerror = function () { var f = fallback(); if (f) img.replaceWith(f); else img.remove(); };
          bs.appendChild(img);
        } else {
          var f = fallback();
          if (f) bs.appendChild(f);
        }
      });
      if (o.cosmetics !== false && look.badge) {
        var sb = look.badge(m.userId);
        if (sb) {
          var si = el(doc, 'img', 'mc-badge');
          si.src = sb.url;
          si.alt = si.title = sb.title;
          si.onerror = function () { si.remove(); };
          bs.appendChild(si);
        }
      }
      if (bs.childNodes.length) line.appendChild(bs);
    }
    if (o.pronouns !== false && look.pronoun && m.kind === 'chat') {
      var pr = look.pronoun(m.login);
      if (pr) line.appendChild(el(doc, 'span', 'mc-pronoun', pr));
    }
    var color = o.boostNames === false ? m.color : C.readableColor(m.color, o.background || '#101218');
    var name = el(doc, 'span', 'mc-name', m.name.toLowerCase() === m.login ? m.name : m.name + ' (' + m.login + ')');
    name.style.color = color;
    var paint = o.cosmetics !== false && look.paint && m.kind === 'chat' ? look.paint(m.userId) : null;
    if (paint) {
      name.classList.add('mc-painted');
      Object.keys(paint).forEach(function (k) { if (paint[k]) name.style[k] = paint[k]; });
    }
    line.appendChild(name);
    line.appendChild(m.action ? doc.createTextNode(' ') : el(doc, 'span', 'mc-colon', ': '));
    var body = el(doc, 'span', 'mc-body');
    if (m.action) body.style.color = color;
    var maps = kick ? [m.localEmotes || {}].concat(ctx.kickMaps || []) : ctx.maps || [];
    C.tokenize(m.text, kick ? '' : m.emotes, maps).forEach(function (p) {
      if (p.type === 'emote') {
        var wrap = el(doc, 'span', 'mc-emote');
        var im = el(doc, 'img');
        im.alt = p.emote.name;
        im.title = p.emote.name + (p.emote.provider ? ' (' + p.emote.provider + ')' : '');
        im.src = o.animated === false ? p.emote.staticUrl || p.emote.url : p.emote.url;
        im.onerror = function () { if (im.src !== p.emote.url) im.src = p.emote.url; };
        wrap.appendChild(im);
        p.overlays.forEach(function (z) {
          var zi = el(doc, 'img', 'mc-zw');
          zi.alt = z.name;
          zi.src = o.animated === false ? z.staticUrl || z.url : z.url;
          wrap.appendChild(zi);
        });
        body.appendChild(wrap);
      } else if (p.type === 'mention') body.appendChild(el(doc, 'span', 'mc-at', p.text));
      else body.appendChild(doc.createTextNode(p.text));
    });
    line.appendChild(body);
    row.appendChild(line);
    return row;
  }

  /** The CSS both places use (each adds its own sizes and colours). */
  var CSS = [
    '.mc-msg { padding: 2px 6px; border-radius: 6px; overflow-wrap: anywhere; }',
    '.mc-time { opacity: .45; font-size: .8em; margin-right: .4em; font-variant-numeric: tabular-nums; }',
    '.mc-badges { margin-right: .3em; }',
    '.mc-badge { height: 1em; width: auto; vertical-align: -.12em; margin-right: .22em; }',
    '.mc-fb { display: inline-block; min-width: 1em; box-sizing: content-box; border-radius: 3px; color: #fff; font-size: .72em; line-height: 1em; text-align: center; font-weight: 800; vertical-align: .08em; padding: .06em; }',
    '.mc-pronoun { display: inline-block; font-size: .68em; font-weight: 700; line-height: 1; padding: .18em .4em; margin-right: .4em; border: 1.5px solid rgba(255,255,255,.55); border-radius: .35em; vertical-align: .12em; }',
    '.mc-name { font-weight: 700; }',
    '.mc-plat { display: inline-block; min-width: 1.1em; margin-right: .35em; border-radius: 3px; font-size: .66em; font-weight: 900; line-height: 1.5em; text-align: center; vertical-align: .14em; color: #fff; background: #9146ff; }',
    '.mc-plat-kick { background: #53fc18; color: #0b0e0f; }',
    '.mc-painted { background-color: currentcolor; -webkit-text-fill-color: transparent; -webkit-background-clip: text; background-clip: text; }',
    '.mc-at { font-weight: 700; }',
    '.mc-action .mc-body { font-style: italic; }',
    '.mc-emote { position: relative; display: inline-grid; vertical-align: middle; margin: -.25em .06em; line-height: 0; }',
    '.mc-emote img { grid-area: 1 / 1; height: var(--mc-emote, 1.6em); width: auto; max-width: calc(var(--mc-emote, 1.6em) * 4); place-self: center; }',
    '.mc-reply { font-size: .78em; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.mc-tag { font-size: .66em; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #b18cff; }',
    '.mc-first { background: rgba(145,70,255,.10); box-shadow: inset 3px 0 0 #9146ff; }',
    '.mc-mention { background: rgba(255,255,255,.07); box-shadow: inset 3px 0 0 #e91916; }',
    '.mc-highlight { background: rgba(145,70,255,.22); box-shadow: inset 3px 0 0 #9146ff; }',
    '.mc-event { margin: 3px 0; padding: 6px 10px; background: linear-gradient(90deg, rgba(145,70,255,.28), rgba(145,70,255,.06)); box-shadow: inset 3px 0 0 #9146ff; }',
    '.mc-system { font-size: .86em; font-weight: 600; }',
  ].join('\n');

  var api = { renderMessage: renderMessage, CSS: CSS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MetrrChatRender = api;
})(this);
