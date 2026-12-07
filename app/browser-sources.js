// Browser sources: each web page is rendered off-screen by Electron and its frames are pushed to
// the engine (engine.pushBrowserFrame) by the page's id. One page per id, shared by every scene
// that shows it, so alerts keep their state and never reload when you switch scenes.

const { BrowserWindow, session } = require('electron');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

// Built-in widgets (countdown, clock, stopwatch, counter) are a local page fed with their settings.
const WIDGET_URL = 'metrr-widget:';
const WIDGET_PAGE = path.join(__dirname, 'widgets', 'widget.html');
// Chat box, alerts, goal bars and the subathon timer (0.17): fed live by community.js.
const COMMUNITY_URL = 'metrr-community:';
const COMMUNITY_PAGE = path.join(__dirname, 'widgets', 'community.html');

const PARTITION = 'persist:metrr-browser-sources';

// Like OBS: pages are transparent and don't scroll unless their CSS says otherwise.
const BASE_CSS = 'body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }';

function toUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return 'about:blank';
  if (url === WIDGET_URL) return pathToFileURL(WIDGET_PAGE).href;
  if (url === COMMUNITY_URL) return pathToFileURL(COMMUNITY_PAGE).href;
  if (/^[a-zA-Z]:[\\/]/.test(url) || url.startsWith('/') || url.startsWith('\\\\')) return pathToFileURL(url).href;
  if (/^(https?|file):/i.test(url)) return url;
  return `https://${url}`;
}

let sessionReady = false;
function prepareSession() {
  if (sessionReady) return;
  sessionReady = true;
  const ses = session.fromPartition(PARTITION);
  // Overlays don't get the camera, mic, location or notifications.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'fullscreen'));
}

class BrowserSources {
  /** @param {{ engine: () => any, fps: () => number, onFrame?: (id: string, image: Electron.NativeImage) => void }} opts */
  constructor(opts) {
    this.opts = opts;
    /** @type {Map<string, { win: BrowserWindow, desc: any, visible: boolean, cssKey?: string }>} */
    this.pages = new Map();
    this.interactId = null;
  }

  /**
   * Reconcile pages with the collection the UI just sent to the engine.
   * @param {{ current: string, studio?: string, scenes: any[] }} collection
   */
  sync(collection) {
    const wanted = new Map(); // id -> { desc, visible }
    const shownScenes = new Set([collection.current, collection.studio].filter(Boolean));
    for (const scene of collection.scenes || []) {
      for (const item of scene.items || []) {
        const src = item.source;
        if (!src || src.type !== 'browser' || !src.id) continue;
        const entry = wanted.get(src.id) || { desc: src, visible: false };
        if (item.visible && shownScenes.has(scene.id)) entry.visible = true;
        wanted.set(src.id, entry);
      }
    }

    for (const [id, page] of this.pages) {
      const w = wanted.get(id);
      const shutdown = w && w.desc.shutdownWhenHidden && !w.visible;
      if (!w || shutdown) this.close(id);
    }

    for (const [id, { desc, visible }] of wanted) {
      if (desc.shutdownWhenHidden && !visible) continue;
      const page = this.pages.get(id);
      if (!page) {
        this.open(id, desc, visible);
        continue;
      }
      if (page.desc.url !== desc.url) {
        // A fresh page per URL: Chromium drops an off-screen page's transparent background when
        // it navigates to another site, so overlays would turn opaque white.
        this.close(id);
        this.open(id, desc, visible);
        continue;
      }
      this.update(page, desc);
      if (visible && !page.visible && desc.refreshWhenShown) page.win.webContents.reloadIgnoringCache();
      page.visible = visible;
      this.setPainting(page);
    }
  }

  open(id, desc, visible) {
    prepareSession();
    const width = Math.max(1, Math.round(desc.width || 800));
    const height = Math.max(1, Math.round(desc.height || 600));
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: {
        offscreen: true,
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.setFrameRate(Math.max(1, Math.min(60, Math.round(this.opts.fps()))));
    wc.setAudioMuted(Boolean(desc.muted));
    wc.setZoomFactor(1);

    const page = { win, desc, visible, cssKey: undefined };
    this.pages.set(id, page);

    wc.on('paint', (_e, _dirty, image) => {
      const size = image.getSize();
      const engine = this.opts.engine();
      let active = false;
      if (engine) {
        try {
          active = engine.pushBrowserFrame(id, size.width, size.height, image.toBitmap());
        } catch {
          active = false;
        }
      }
      if (this.interactId === id && this.opts.onFrame) this.opts.onFrame(id, image);
      // Nobody is watching (and no Interact window): stop spending CPU on this page.
      if (!active && this.interactId !== id && !page.visible) wc.stopPainting();
    });
    wc.on('did-finish-load', () => {
      this.applyCss(page, true);
      this.pushWidget(page);
      if (page.desc.url === COMMUNITY_URL && this.opts.communitySnapshot) {
        const json = JSON.stringify({ channel: 'community:snapshot', data: this.opts.communitySnapshot() });
        wc.executeJavaScript(`window.metrrFeed && window.metrrFeed(${json})`).catch(() => {});
      }
    });
    wc.on('render-process-gone', () => {
      // Bring a crashed page back on its own.
      setTimeout(() => {
        if (this.pages.get(id) === page && !win.isDestroyed()) wc.reload();
      }, 2000);
    });

    win.loadURL(toUrl(desc.url)).catch(() => {});
    this.setPainting(page);
  }

  update(page, desc) {
    const old = page.desc;
    page.desc = desc;
    const wc = page.win.webContents;
    if (old.width !== desc.width || old.height !== desc.height) {
      page.win.setContentSize(Math.max(1, Math.round(desc.width || 800)), Math.max(1, Math.round(desc.height || 600)));
    }
    if (old.muted !== desc.muted) wc.setAudioMuted(Boolean(desc.muted));
    if (old.css !== desc.css) this.applyCss(page, false);
    if (JSON.stringify(old.widget) !== JSON.stringify(desc.widget)) this.pushWidget(page);
  }

  /** Live chat / alerts / goals for the community pages. */
  pushFeed(channel, data) {
    const json = JSON.stringify({ channel, data });
    for (const page of this.pages.values()) {
      if (page.desc.url !== COMMUNITY_URL || page.win.isDestroyed()) continue;
      page.win.webContents.executeJavaScript(`window.metrrFeed && window.metrrFeed(${json})`).catch(() => {});
    }
  }

  /** Hand a widget page its settings (it keeps time on its own from there). */
  pushWidget(page) {
    if (!page.desc.widget || page.win.isDestroyed()) return;
    const json = JSON.stringify(page.desc.widget);
    page.win.webContents.executeJavaScript(`window.metrrWidget && window.metrrWidget(${json})`).catch(() => {});
  }

  async applyCss(page, fresh) {
    const wc = page.win.webContents;
    if (!fresh && page.cssKey) {
      await wc.removeInsertedCSS(page.cssKey).catch(() => {});
    }
    page.cssKey = await wc.insertCSS(`${BASE_CSS}\n${page.desc.css || ''}`).catch(() => undefined);
  }

  setPainting(page) {
    const wc = page.win.webContents;
    if (page.visible || this.interactId === page.desc.id) {
      if (!wc.isPainting()) wc.startPainting();
      wc.invalidate();
    }
  }

  refresh(id) {
    const page = this.pages.get(id);
    if (page) page.win.webContents.reloadIgnoringCache();
  }

  /** Start/stop mirroring a page into the Interact window. */
  setInteract(id) {
    this.interactId = id || null;
    const page = id && this.pages.get(id);
    if (page) this.setPainting(page);
    return page ? page.win.getContentSize() : null;
  }

  /** Forward an input event from the Interact window (coordinates in page pixels). */
  sendInput(id, event) {
    const page = this.pages.get(id);
    if (!page || !event || typeof event.type !== 'string') return;
    const allowed = ['mouseDown', 'mouseUp', 'mouseMove', 'mouseWheel', 'keyDown', 'keyUp', 'char'];
    if (!allowed.includes(event.type)) return;
    page.win.webContents.sendInputEvent(event);
  }

  setFps(fps) {
    for (const page of this.pages.values()) page.win.webContents.setFrameRate(Math.max(1, Math.min(60, Math.round(fps))));
  }

  close(id) {
    const page = this.pages.get(id);
    if (!page) return;
    this.pages.delete(id);
    if (!page.win.isDestroyed()) page.win.destroy();
  }

  closeAll() {
    for (const id of [...this.pages.keys()]) this.close(id);
  }
}

module.exports = { BrowserSources, toUrl, WIDGET_URL };
