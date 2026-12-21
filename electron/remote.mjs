// The terminal's way into the office: while the app runs it listens on a port of
// this computer (never the network) for `lgih` and the MCP server built on it.
// Whoever connects must first say the password the app keeps in
// ~/.letting-go/remote.json, a file only its owner can read, so another user
// of the computer (or a web page) can't drive the office.
//
// One JSON message per line. A request ({ id, method, params }) goes to the office
// in the window (src/remote.ts), which answers it ({ id, ok, value }); a client
// that asked to `subscribe` also hears what happens ({ event, data }).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Where `lgih` finds the app: ~/.letting-go/remote.json (LETTING_GO_HOME moves it, e.g. for a test copy of the app). */
export const REMOTE_DIR = process.env.LETTING_GO_HOME || path.join(os.homedir(), '.letting-go');
const REMOTE_FILE = path.join(REMOTE_DIR, 'remote.json');

/** How long the office has to answer before the terminal is told it didn't. */
const ANSWER_MS = 60_000;
/** Signing in waits for someone to approve a page in their browser. */
const SLOW_MS = { 'engines.signin': 10 * 60_000 };

/**
 * getWindow(): the office's window, or null. version: the app's. local: requests
 * the app answers itself, without the office (like whether it's there at all).
 */
export function startRemote({ ipcMain, getWindow, version, local = {} }) {
  const token = randomBytes(24).toString('hex');
  const clients = new Set();
  const pending = new Map();
  let next = 0;

  const send = (c, msg) => {
    if (!c.sock.destroyed) c.sock.write(`${JSON.stringify(msg)}\n`);
  };
  const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  async function handle(c, msg) {
    if (!c.in) {
      // the password first, and nothing else until it's right
      if (!same(msg.hello, token)) {
        send(c, { ok: false, value: 'Wrong password: the app was restarted since this was started, or this isn’t yours.' });
        return c.sock.end();
      }
      c.in = true;
      return send(c, { ok: true, value: { app: 'Letting Go Is Hard', version } });
    }
    const { id, method, params } = msg;
    if (method === 'subscribe') {
      c.events = true;
      return send(c, { id, ok: true, value: true });
    }
    if (local[method]) {
      try {
        return send(c, { id, ok: true, value: await local[method](params ?? {}) });
      } catch (e) {
        return send(c, { id, ok: false, value: e.message });
      }
    }
    const win = getWindow();
    if (!win || win.isDestroyed()) return send(c, { id, ok: false, value: 'The office window isn’t open.' });
    const cid = ++next;
    const timer = setTimeout(() => {
      pending.delete(cid);
      send(c, { id, ok: false, value: 'The office didn’t answer in time.' });
    }, SLOW_MS[method] ?? ANSWER_MS);
    pending.set(cid, { c, id, timer });
    win.webContents.send('remote:call', cid, method, params ?? {});
  }

  // the office's answers, and what happens there
  ipcMain.on('remote:reply', (_e, cid, ok, value) => {
    const p = pending.get(cid);
    if (!p) return;
    pending.delete(cid);
    clearTimeout(p.timer);
    send(p.c, { id: p.id, ok, value });
  });
  ipcMain.on('remote:event', (_e, event, data) => {
    for (const c of clients) if (c.in && c.events) send(c, { event, data });
  });

  const server = net.createServer((sock) => {
    const c = { sock, in: false, events: false };
    clients.add(c);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      // nobody legitimate sends this much without a line break
      if (buf.length > 1_000_000) return sock.destroy();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          send(c, { ok: false, value: 'Not a message: one JSON object per line.' });
          continue;
        }
        void handle(c, msg);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => clients.delete(c));
  });

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    try {
      mkdirSync(REMOTE_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(REMOTE_FILE, JSON.stringify({ port, token, pid: process.pid, version }, null, 2), { mode: 0o600 });
      // a file left from before keeps its old permissions: make sure
      chmodSync(REMOTE_FILE, 0o600);
    } catch (e) {
      console.error('Could not write', REMOTE_FILE, e.message);
    }
  });

  return {
    stop() {
      server.close();
      for (const c of clients) c.sock.destroy();
      // only ours: another copy of the app may have started since
      try {
        if (JSON.parse(readFileSync(REMOTE_FILE, 'utf8')).pid === process.pid) rmSync(REMOTE_FILE);
      } catch {
        // already gone
      }
    },
  };
}
