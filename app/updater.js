// Metrr Studio updater: checks the resrge GitHub releases first, then the metrrstudio.com mirror,
// downloads the new version in the background, and installs it when the user clicks
// "Restart to update".
//
// Windows: GitHub asset "MetrrStudio-Setup-0.6.0-build20261201.exe" (Inno Setup installer),
//          + optional "latest.json" asset with the sha256. Mirror: updates/latest.json.
// macOS:   GitHub asset "MetrrStudio-0.21.0-build20261207-mac-x64.zip" (or -arm64: the app,
//          zipped), checked against GitHub's sha256. Mirror: updates/latest-mac-x64.json (-arm64).
//          The new app replaces the old one in place and is reopened.
// Mirror JSON:     { "version": "0.2.0", "build": "20261101", "url": "https://…/MetrrStudio-Setup-….exe",
//                    "sha256": "…", "notes": "…" }

const { app, net } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { isNewer } = require('./version');

const UA = { 'User-Agent': 'MetrrStudio-Updater', 'Cache-Control': 'no-cache' };
const MAC = process.platform === 'darwin';
/** The asset this computer installs from. */
const SETUP_RE = MAC ? new RegExp(`^MetrrStudio-.*-mac-${process.arch}\\.zip$`, 'i') : /^MetrrStudio-Setup-.*\.exe$/i;
const SETUP_WHAT = MAC ? `Mac (${process.arch === 'arm64' ? 'Apple silicon' : 'Intel'}) download` : 'MetrrStudio-Setup .exe';

class Updater extends EventEmitter {
  constructor({ owner, repo, mirror, version, build }) {
    super();
    this.cfg = { owner, repo, mirror };
    this.current = { version, build };
    this.state = { status: 'idle', current: this.current };
    this.lastProgressEmit = 0;
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  async check() {
    if (['checking', 'downloading', 'ready'].includes(this.state.status)) return this.state;
    this.setState({ status: 'checking', error: null });

    const errors = [];
    let offline = 0;
    let info = null;
    for (const source of [() => this.fromGitHub(), () => this.fromMirror()]) {
      try { info = await source(); if (info) break; } catch (err) {
        errors.push(err.message);
        // A server that answered (404 and so on) isn't a connection problem.
        if (!err.answered) offline++;
      }
    }
    const checkedAt = new Date().toISOString();
    if (!info) {
      // offline: nothing could be reached; missing: the servers answered but have no release yet.
      const reason = errors.length && offline === errors.length ? 'offline' : 'missing';
      this.setState({ status: 'error', reason, error: errors.join(' · ') || 'No update info found', checkedAt });
      return this.state;
    }
    if (!isNewer(info, this.current)) {
      this.setState({ status: 'none', latest: info, checkedAt });
      return this.state;
    }
    this.setState({ status: 'available', update: info, checkedAt });
    if (app.isPackaged) await this.download(info);
    return this.state;
  }

  async getJSON(url) {
    const res = await net.fetch(url, { headers: { ...UA, Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw Object.assign(new Error(`${new URL(url).hostname} answered ${res.status}`), { answered: true });
    try {
      return await res.json();
    } catch {
      throw Object.assign(new Error(`${new URL(url).hostname} sent something that isn't update info`), { answered: true });
    }
  }

  async fromGitHub() {
    const { owner, repo } = this.cfg;
    if (!owner || !repo) return null;
    const rel = await this.getJSON(`https://api.github.com/repos/${owner}/${repo}/releases/latest`);
    // A release re-published with a newer build can hold several setups; take the newest build
    const buildOf = a => (a.name.match(/build(\d{8})/i) || [])[1] || '';
    const asset = (rel.assets || []).filter(a => SETUP_RE.test(a.name))
      .sort((a, b) => buildOf(b).localeCompare(buildOf(a)))[0];
    if (!asset) throw Object.assign(new Error(`GitHub release has no ${SETUP_WHAT}`), { answered: true });

    let sha256 = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null;
    let build = buildOf(asset);
    // latest.json describes the Windows installer; Macs go by GitHub's own checksum.
    const manifest = MAC ? null : (rel.assets || []).find(a => a.name === 'latest.json');
    if (manifest && (!sha256 || !build)) {
      try {
        const m = await this.getJSON(manifest.browser_download_url);
        build = build || m.build || '';
        if (!sha256 && String(m.build) === build) sha256 = m.sha256 || null;
      } catch { /* optional */ }
    }
    return {
      version: String(rel.tag_name || '').replace(/^v/i, ''),
      build, sha256,
      url: asset.browser_download_url,
      name: asset.name,
      notes: rel.body || '',
      source: 'GitHub',
    };
  }

  /** The mirror file for this computer: latest.json (Windows) or latest-mac-<arch>.json. */
  mirrorUrl() {
    if (!this.cfg.mirror) return null;
    return MAC ? this.cfg.mirror.replace(/latest\.json$/, `latest-mac-${process.arch}.json`) : this.cfg.mirror;
  }

  async fromMirror() {
    const mirror = this.mirrorUrl();
    if (!mirror) return null;
    const m = await this.getJSON(mirror);
    if (!m.version || !m.url) throw Object.assign(new Error('latest.json is missing version or url'), { answered: true });
    return {
      version: String(m.version).replace(/^v/i, ''),
      build: m.build || '',
      sha256: m.sha256 || null,
      url: m.url,
      name: path.basename(new URL(m.url).pathname),
      notes: m.notes || '',
      source: 'metrrstudio.com',
    };
  }

  async download(info) {
    const dir = path.join(app.getPath('temp'), 'MetrrStudio-Update');
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, info.name);
    this.setState({ status: 'downloading', progress: 0 });

    // Try the source we found it on, then the mirror's copy of the same version
    const urls = [info.url];
    if (info.source === 'GitHub') {
      try {
        const m = await this.fromMirror();
        if (m && m.version === info.version && m.url !== info.url) urls.push(m.url);
      } catch { /* mirror optional */ }
    }

    let lastErr;
    for (const url of urls) {
      try {
        const hash = await this.fetchTo(url, dest);
        if (info.sha256 && hash !== info.sha256.toLowerCase()) {
          await fsp.rm(dest, { force: true });
          throw new Error('Checksum did not match');
        }
        this.setState({ status: 'ready', progress: 1, file: dest });
        return;
      } catch (err) { lastErr = err; }
    }
    this.setState({ status: 'error', error: 'Download failed: ' + (lastErr?.message || 'unknown') });
  }

  async fetchTo(url, dest) {
    const res = await net.fetch(url, { headers: UA });
    if (!res.ok || !res.body) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    const tmp = dest + '.part';
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    const reader = res.body.getReader();
    let got = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        got += buf.length;
        hash.update(buf);
        if (!out.write(buf)) await new Promise(r => out.once('drain', r));
        const now = Date.now();
        if (total && now - this.lastProgressEmit > 250) {
          this.lastProgressEmit = now;
          this.setState({ progress: got / total });
        }
      }
      await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    await fsp.rm(dest, { force: true });
    await fsp.rename(tmp, dest);
    return hash.digest('hex');
  }

  /**
   * Start the installer, then the app quits. The installer waits for Metrr to finish closing,
   * installs quietly (Windows asks for admin once), and reopens Metrr (/RELAUNCH, see
   * installer/MetrrStudio.iss). It writes install.log next to the download, and a marker in
   * Metrr's data folder lets the next start say whether the update went in.
   * Resolves true once the installer process is running.
   */
  async installAndRestart(markerFile) {
    if (this.state.status !== 'ready' || !this.state.file) return false;
    if (MAC) return this.installMac(markerFile);
    const file = this.state.file;
    const log = path.join(path.dirname(file), 'install.log');
    const args = ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/RELAUNCH', `/LOG=${log}`];
    try {
      await fsp.rm(log, { force: true });
      if (markerFile) {
        await fsp.writeFile(markerFile, JSON.stringify({ from: this.current.version, to: this.state.update?.version || '', toBuild: this.state.update?.build || '', log, at: Date.now() }));
      }
    } catch { /* the marker is only for the message after the update */ }

    // Inno Setup asks for admin itself, so the installer can be started directly.
    const direct = () => new Promise((resolve) => {
      let child;
      try {
        child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
      } catch {
        resolve(false);
        return;
      }
      child.once('spawn', () => { child.unref(); resolve(true); });
      child.once('error', () => resolve(false));
    });
    // Fallback: ask Windows to start it elevated (shows the admin prompt straight away).
    const elevated = () => new Promise((resolve) => {
      const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
      const script = `Start-Process -FilePath ${q(file)} -Verb RunAs -ArgumentList ${args.map(q).join(',')}`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('spawn', () => { child.unref(); resolve(true); });
      child.once('error', () => resolve(false));
    });

    if (await direct()) return true;
    if (await elevated()) return true;
    if (markerFile) await fsp.rm(markerFile, { force: true }).catch(() => {});
    this.setState({ status: 'error', reason: 'install', error: 'Couldn’t start the installer. You can run it yourself: ' + file });
    return false;
  }
}

/** The .app this Metrr runs from ("/Applications/Metrr Studio.app"), or null. */
function appBundleOf(execPath = process.execPath) {
  // macOS paths, even when the tests run on Windows.
  const bundle = path.posix.resolve(execPath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

/**
 * macOS: unzip the new app next to the download, then hand over to a small script that waits
 * for this Metrr to quit, swaps the new app in (the old one comes back if the swap fails) and
 * opens it. The download didn't come through a browser, so macOS doesn't quarantine it.
 */
Updater.prototype.installMac = async function installMac(markerFile) {
  const file = this.state.file;
  const fail = async (error) => {
    if (markerFile) await fsp.rm(markerFile, { force: true }).catch(() => {});
    this.setState({ status: 'error', reason: 'install', error });
    return false;
  };
  const target = appBundleOf();
  if (!target) return fail('Couldn’t tell where Metrr Studio is installed. Download the new version from metrrstudio.com.');
  try {
    await fsp.access(path.dirname(target), fs.constants.W_OK);
  } catch {
    return fail(`Metrr can’t replace itself in ${path.dirname(target)}. Download the new version from metrrstudio.com and drag it to Applications.`);
  }
  const dir = path.join(path.dirname(file), 'unpacked');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const unzipped = await new Promise((resolve) => {
    const child = spawn('/usr/bin/ditto', ['-x', '-k', file, dir], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
  const fresh = unzipped ? (await fsp.readdir(dir)).find((n) => n.endsWith('.app')) : null;
  if (!fresh) return fail('The downloaded update couldn’t be unpacked.');

  const log = path.join(path.dirname(file), 'install.log');
  const script = path.join(path.dirname(file), 'install.sh');
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  await fsp.writeFile(script, [
    '#!/bin/sh',
    `PID=${process.pid}; APP=${q(target)}; NEW=${q(path.join(dir, fresh))}`,
    'exec >' + q(log) + ' 2>&1',
    'n=0; while kill -0 "$PID" 2>/dev/null && [ $n -lt 600 ]; do sleep 0.1; n=$((n+1)); done',
    'rm -rf "$APP.old"',
    'if mv "$APP" "$APP.old" && mv "$NEW" "$APP"; then rm -rf "$APP.old"; echo installed; else echo "swap failed"; [ -d "$APP" ] || mv "$APP.old" "$APP"; fi',
    'xattr -dr com.apple.quarantine "$APP" 2>/dev/null',
    'open "$APP"',
    '',
  ].join('\n'), { mode: 0o755 });
  try {
    if (markerFile) {
      await fsp.writeFile(markerFile, JSON.stringify({ from: this.current.version, to: this.state.update?.version || '', toBuild: this.state.update?.build || '', log, at: Date.now() }));
    }
  } catch { /* the marker is only for the message after the update */ }
  const started = await new Promise((resolve) => {
    const child = spawn('/bin/sh', [script], { detached: true, stdio: 'ignore' });
    child.once('spawn', () => { child.unref(); resolve(true); });
    child.once('error', () => resolve(false));
  });
  return started || fail('Couldn’t start the update. Download the new version from metrrstudio.com.');
};

module.exports = { Updater, isNewer, appBundleOf };
