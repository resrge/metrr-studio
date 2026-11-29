// Stream info: title, category, viewers and uptime for Twitch / Kick (the sign-in and the API
// calls live in the main process, stream-info.js). Loaded after renderer.js.

const info = { status: null, data: null, timer: null, searchTimer: null, picked: null, error: '' };

async function infoRefreshStatus() {
  info.status = await window.studio.infoStatus().catch(() => null);
  renderInfoSettings();
  renderInfoChip();
  if (info.status?.platform) infoPoll();
}

/** Viewers / uptime / title: every 30 s while signed in (the platforms cache for about that long). */
async function infoPoll() {
  clearTimeout(info.timer);
  if (!info.status?.platform) return;
  try {
    info.data = await window.studio.infoGet();
    info.error = '';
  } catch (e) {
    info.error = cleanError(e);
    if (/sign in again/i.test(info.error)) info.status = await window.studio.infoStatus().catch(() => info.status);
  }
  renderInfoChip();
  info.timer = setTimeout(infoPoll, document.hidden ? 120_000 : 30_000);
}

function renderInfoChip() {
  const chip = $('infoChip');
  if (!chip) return;
  const st = info.status;
  chip.hidden = !st;
  if (!st) return;
  const d = info.data;
  const label = $('infoChipText');
  chip.classList.toggle('live', Boolean(d?.live));
  if (!st.platform) {
    label.textContent = 'Stream info';
    chip.title = 'Set your stream title and category (sign in to Twitch or Kick)';
  } else if (d?.live) {
    const up = d.startedAt ? formatDuration((Date.now() - Date.parse(d.startedAt)) / 1000) : '';
    label.textContent = `${d.viewers ?? 0} watching${up ? ` · ${up}` : ''}`;
    chip.title = `${d.title || ''}${d.category ? ` · ${d.category.name}` : ''}\nClick to edit`;
  } else {
    label.textContent = d?.category?.name || d?.title || (st.platform === 'kick' ? 'Kick' : 'Twitch');
    chip.title = `${d?.title || 'No title yet'}\nClick to edit title and category`;
  }
  $('infoChipIcon').dataset.platform = st.platform || '';
}

// Uptime ticks every second while live (no extra API calls).
setInterval(() => info.data?.live && renderInfoChip(), 1000);

function openInfo() {
  if (!info.status?.platform) {
    openSettings('info');
    return;
  }
  $('infoModal').hidden = false;
  const d = info.data || {};
  $('iTitle').value = d.title || '';
  $('iCategory').value = d.category?.name || '';
  info.picked = d.category || null;
  $('iResults').innerHTML = '';
  $('iResults').hidden = true;
  $('iNote').textContent = info.error || `Signed in to ${info.status.platform === 'kick' ? 'Kick' : 'Twitch'} as ${info.status.login}.`;
  $('iTitleCount').textContent = `${$('iTitle').value.length}/140`;
  $('iTitle').focus();
}

$('infoChip')?.addEventListener('click', openInfo);
$('iCancel')?.addEventListener('click', () => ($('infoModal').hidden = true));
$('infoModal')?.addEventListener('click', (e) => e.target === $('infoModal') && ($('infoModal').hidden = true));
$('iTitle')?.addEventListener('input', () => ($('iTitleCount').textContent = `${$('iTitle').value.length}/140`));

$('iCategory')?.addEventListener('input', () => {
  info.picked = null;
  clearTimeout(info.searchTimer);
  const q = $('iCategory').value;
  info.searchTimer = setTimeout(async () => {
    const list = await window.studio.infoSearch(q).catch(() => []);
    const box = $('iResults');
    box.innerHTML = '';
    for (const c of list) {
      const row = document.createElement('button');
      row.className = 'cat-row';
      row.innerHTML = `${c.art ? `<img src="${escapeHtml(c.art)}" alt="" />` : '<span class="cat-art"></span>'}<span></span>`;
      row.querySelector('span:last-child').textContent = c.name;
      row.addEventListener('click', () => {
        info.picked = c;
        $('iCategory').value = c.name;
        box.hidden = true;
      });
      box.appendChild(row);
    }
    box.hidden = !list.length;
  }, 300);
});

$('iSave')?.addEventListener('click', async () => {
  const btn = $('iSave');
  btn.disabled = true;
  try {
    const patch = { title: $('iTitle').value };
    if (info.picked) patch.categoryId = info.picked.id;
    else if ($('iCategory').value.trim() && $('iCategory').value.trim() !== (info.data?.category?.name || '')) {
      $('iNote').textContent = 'Pick a category from the list.';
      return;
    }
    await window.studio.infoUpdate(patch);
    $('infoModal').hidden = true;
    showMessage('Stream info updated');
    infoPoll();
  } catch (e) {
    $('iNote').textContent = cleanError(e);
  } finally {
    btn.disabled = false;
  }
});

// --- Settings → Stream info -------------------------------------------------------------------

function renderInfoSettings() {
  const st = info.status;
  if (!st || !$('isState')) return;
  const signed = Boolean(st.platform);
  $('isState').textContent = st.signingIn
    ? st.signingIn.platform === 'twitch'
      ? `Waiting for Twitch… enter code ${st.signingIn.userCode} at ${st.signingIn.url.replace(/^https?:\/\//, '').split('?')[0]}`
      : 'Waiting for you to approve in the browser…'
    : signed
      ? `Signed in to ${st.platform === 'kick' ? 'Kick' : 'Twitch'} as ${st.login}`
      : 'Not signed in';
  $('isCode').textContent = st.signingIn?.userCode || '';
  $('isCode').hidden = !st.signingIn?.userCode;
  $('isTwitch').hidden = signed || Boolean(st.signingIn);
  $('isKick').hidden = signed || Boolean(st.signingIn);
  $('isCancel').hidden = !st.signingIn;
  $('isSignOut').hidden = !signed;
  if (document.activeElement !== $('isTwitchId')) $('isTwitchId').value = st.twitchClientId || '';
  if (document.activeElement !== $('isKickId')) $('isKickId').value = st.kickClientId || '';
  $('isKickSecret').placeholder = st.hasKickSecret ? 'Saved (encrypted). Type to replace.' : 'Client Secret';
  $('isRedirect').textContent = st.kickRedirect;
  // A build without Metrr's app IDs (someone building it themselves) can't sign in until they add their own.
  $('isTwitch').disabled = !st.twitchReady;
  $('isKick').disabled = !st.kickReady;
  $('isTwitch').title = st.twitchReady ? '' : 'Not set up in this build: add a Twitch Client ID under Advanced';
  $('isKick').title = st.kickReady ? '' : 'Not set up in this build: add Kick app IDs under Advanced';
}

async function infoSignIn(platform) {
  try {
    info.error = '';
    const r = await window.studio.infoSignIn(platform);
    info.status = await window.studio.infoStatus();
    renderInfoSettings();
    if (r?.userCode) navigator.clipboard?.writeText(r.userCode).catch(() => {});
  } catch (e) {
    showMessage(cleanError(e), 'error');
  }
}

$('isTwitch')?.addEventListener('click', () => infoSignIn('twitch'));
$('isKick')?.addEventListener('click', () => infoSignIn('kick'));
$('isCancel')?.addEventListener('click', async () => {
  await window.studio.infoCancel();
  infoRefreshStatus();
});
$('isSignOut')?.addEventListener('click', async () => {
  info.status = await window.studio.infoSignOut();
  info.data = null;
  renderInfoSettings();
  renderInfoChip();
});
for (const [id, key] of [['isTwitchId', 'twitchClientId'], ['isKickId', 'kickClientId'], ['isKickSecret', 'kickClientSecret']]) {
  $(id)?.addEventListener('change', async (e) => {
    await window.studio.updateSettings({ streamInfo: { [key]: e.target.value } });
    if (key === 'kickClientSecret') e.target.value = '';
    infoRefreshStatus();
  });
}

window.studio.onInfoChanged?.(({ error, status }) => {
  info.status = status;
  if (error) showMessage(error, 'error');
  else if (status.platform) showMessage(`Signed in to ${status.platform === 'kick' ? 'Kick' : 'Twitch'} as ${status.login}`);
  renderInfoSettings();
  renderInfoChip();
  infoPoll();
});

infoRefreshStatus();
