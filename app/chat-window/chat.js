'use strict';
// Pop-out chat (0.20): Twitch and Kick chat in its own window, with up to three columns.
(() => {
  const W = window.chatWindow;
  const S = W.community;
  const toast = document.getElementById('toast');
  let toastTimer = null;
  const notify = (text, kind) => {
    toast.textContent = text;
    toast.className = kind === 'error' ? 'error' : '';
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, kind === 'error' ? 5000 : 2200);
  };

  let pinned = false;
  try { pinned = localStorage.getItem('metrr:chatwin:pin') === '1'; } catch { /* fine */ }
  const pin = document.createElement('button');
  pin.className = 'icon-btn tiny cw-pin';
  pin.title = 'Keep this window on top';
  pin.textContent = '📌';
  const setPin = (on) => {
    pinned = on;
    pin.classList.toggle('on', on);
    try { localStorage.setItem('metrr:chatwin:pin', on ? '1' : '0'); } catch { /* fine */ }
    W.pin(on);
  };
  pin.addEventListener('click', () => setPin(!pinned));
  setPin(pinned);

  const empty = document.createElement('div');
  empty.className = 'cw-empty';
  empty.hidden = true;
  const view = window.MetrrChatView.createChatView({ S, notify, storeKey: 'metrr:chatwin', multi: true, extraTools: [pin] });
  document.getElementById('app').append(empty, view.el);

  const showEmpty = (st) => {
    const none = !st.channel && !(st.kick && st.kick.channel);
    empty.hidden = !none;
    empty.textContent = 'No chat yet. Sign in with Twitch or Kick in Metrr Studio (Settings → Channel), or set a channel under Settings → Chat & alerts.';
  };
  S.on((ch, d) => {
    view.feed(ch, d);
    if (ch === 'community:status') showEmpty(d);
  });
  S.snapshot().then((snap) => {
    view.load(snap);
    showEmpty(snap.status);
  });
})();
