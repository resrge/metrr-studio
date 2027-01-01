// Remote control: a small password-protected WebSocket server for the Stream Deck plugin,
// Touch Portal, Companion, a phone, or your own scripts. The protocol is in docs/remote-api.md.
//
// No dependencies: Node's http server does the upgrade and this file speaks just enough of
// RFC 6455 (text frames, ping/pong, close) for JSON messages.

const http = require('node:http');
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024;

/** One connected client. */
class Client {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.authed = false;
    this.name = '';
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > MAX_MESSAGE * 2) return this.close(1009);
      this.parse(onMessage);
    });
    const done = () => {
      if (this.closed) return;
      this.closed = true;
      onClose(this);
    };
    socket.on('close', done);
    socket.on('error', done);
  }

  parse(onMessage) {
    for (;;) {
      const b = this.buffer;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009);
        len = Number(big);
        off = 10;
      }
      // Clients must mask their frames (RFC 6455 5.1).
      if (!masked) return this.close(1002);
      if (len > MAX_MESSAGE) return this.close(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = b.subarray(off + 4 + len);

      if (opcode === 0x8) return this.close(1000);
      if (opcode === 0x9) {
        this.frame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        onMessage(this, text);
      }
    }
  }

  frame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    if (len >= 126 && len < 65536) {
      head[0] = 0x80 | opcode;
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else if (len >= 65536) {
      head[0] = 0x80 | opcode;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([head, payload]));
    } catch {
      /* gone */
    }
  }

  send(obj) {
    this.frame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  close(code = 1000) {
    if (this.closed) return;
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code, 0);
    this.frame(0x8, p);
    try {
      this.socket.end();
    } catch {
      /* gone */
    }
  }
}

/** Constant-time password check (both hashed, so lengths never leak). */
function samePassword(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class RemoteServer {
  /**
   * @param {object} opts
   * @param {(cmd: object) => Promise<any>} opts.handle  runs a command, resolves to its result
   * @param {() => object} opts.state                    the current state snapshot
   * @param {object} opts.info                           { app, version }
   * @param {(what: string, details?: any) => void} [opts.log]
   */
  constructor({ handle, state, info, log = () => {} }) {
    this.handle = handle;
    this.getState = state;
    this.info = info;
    this.log = log;
    this.server = null;
    this.clients = new Set();
    this.config = { enabled: false, port: 4466, lan: false, password: '' };
    this.failures = new Map(); // address -> { count, until }
    this.status = { running: false, error: '', clients: 0 };
  }

  /** Apply settings: start, restart or stop as needed. Resolves to the status. */
  async configure(cfg) {
    const next = { ...this.config, ...cfg };
    const same = this.server && next.enabled && next.port === this.config.port && next.lan === this.config.lan;
    const passwordChanged = next.password !== this.config.password;
    this.config = next;
    if (passwordChanged) for (const c of this.clients) c.close(4001); // sign everyone in again
    if (same) return this.status;
    await this.stop();
    if (next.enabled && next.password) await this.start();
    else this.status = { running: false, error: next.enabled ? 'Set a password to turn remote control on.' : '', clients: 0 };
    return this.status;
  }

  start() {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain' });
        res.end('Metrr Studio remote control: connect with a WebSocket.\n');
      });
      server.on('upgrade', (req, socket) => this.upgrade(req, socket));
      server.on('error', (err) => {
        const msg = err.code === 'EADDRINUSE' ? `Port ${this.config.port} is already used by another app. Pick another port.` : err.message;
        this.status = { running: false, error: msg, clients: 0 };
        this.log('remote control error', msg);
        this.server = null;
        resolve(this.status);
      });
      const host = this.config.lan ? '0.0.0.0' : '127.0.0.1';
      server.listen(this.config.port, host, () => {
        this.server = server;
        this.status = { running: true, error: '', clients: 0 };
        this.log('remote control on', { port: this.config.port, lan: this.config.lan });
        resolve(this.status);
      });
    });
  }

  stop() {
    for (const c of this.clients) c.close(1001);
    this.clients.clear();
    const s = this.server;
    this.server = null;
    this.status = { ...this.status, running: false, clients: 0 };
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      s.close(() => resolve());
      setTimeout(resolve, 500);
    });
  }

  upgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    // Any website you visit could try to open a WebSocket to localhost: refuse web origins
    // (apps like the Stream Deck plugin send none, null, or file://).
    const origin = req.headers.origin || '';
    const okOrigin = !/^https?:/i.test(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket' || !okOrigin) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
    const client = new Client(
      socket,
      (c, text) => this.message(c, text),
      (c) => {
        this.clients.delete(c);
        this.status.clients = [...this.clients].filter((x) => x.authed).length;
      },
    );
    client.address = socket.remoteAddress || '';
    this.clients.add(client);
    // Must sign in within 10 s.
    setTimeout(() => {
      if (!client.authed) client.close(4001);
    }, 10_000);
  }

  async message(c, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return c.send({ op: 'error', error: 'Messages must be JSON.' });
    }
    const re = msg.id;
    if (!c.authed) {
      if (msg.op !== 'hello') return c.send({ op: 'error', re, error: 'Send {"op":"hello","password":"…"} first.' });
      const f = this.failures.get(c.address);
      if (f && f.until > Date.now()) return c.send({ op: 'hello', re, ok: false, error: 'Too many wrong passwords. Wait a moment.' });
      if (!samePassword(msg.password || '', this.config.password)) {
        const count = (f?.count || 0) + 1;
        this.failures.set(c.address, { count, until: count >= 5 ? Date.now() + 30_000 : 0 });
        this.log('remote control: wrong password', { from: c.address });
        c.send({ op: 'hello', re, ok: false, error: 'Wrong password.' });
        return c.close(4001);
      }
      this.failures.delete(c.address);
      c.authed = true;
      c.name = String(msg.client || 'client').slice(0, 40);
      this.status.clients = [...this.clients].filter((x) => x.authed).length;
      this.log('remote control: connected', { client: c.name, from: c.address });
      return c.send({ op: 'hello', re, ok: true, ...this.info, state: this.getState() });
    }
    if (msg.op === 'getState') return c.send({ op: 'state', re, state: this.getState() });
    if (msg.op === 'ping') return c.send({ op: 'pong', re });
    try {
      const result = await this.handle(msg);
      c.send({ op: 'result', re, ok: true, result: result ?? null });
    } catch (err) {
      c.send({ op: 'result', re, ok: false, error: String(err?.message || err) });
    }
  }

  /** Send an event (e.g. { op: 'clip', clip }) to every signed-in client. */
  event(msg) {
    for (const c of this.clients) if (c.authed) c.send(msg);
  }

  /** Send the new state to every signed-in client. */
  broadcast(state) {
    for (const c of this.clients) if (c.authed) c.send({ op: 'state', state });
  }
}

module.exports = { RemoteServer, Client, samePassword };
