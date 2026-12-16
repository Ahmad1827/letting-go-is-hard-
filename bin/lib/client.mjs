// Talking to the running app: it says where it listens, and the password, in
// ~/.letting-go/remote.json (see electron/remote.mjs). One JSON message per line.
import { readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Where the app says how to reach it (LETTING_GO_HOME moves it, the same as for the app). */
export const HOME = process.env.LETTING_GO_HOME || path.join(os.homedir(), '.letting-go');

/** Something the terminal says plainly, without a stack trace; `closed`: the office isn't running. */
export class Said extends Error {
  constructor(message, { closed = false } = {}) {
    super(message);
    this.closed = closed;
  }
}

const NOT_OPEN = 'The office isn’t running: lgih start starts it (or open Letting Go Is Hard).';
/** The app is there but busy: on Linux a dialog it's showing stops it answering until it's closed. */
const NO_ANSWER = 'The app didn’t answer. If it’s showing a dialog, answer that first.';

/** Connect, give the password, and hand back a way to ask and to listen. */
export async function connect() {
  let info;
  try {
    info = JSON.parse(readFileSync(path.join(HOME, 'remote.json'), 'utf8'));
  } catch {
    throw new Said(NOT_OPEN, { closed: true });
  }
  const sock = net.connect(info.port, '127.0.0.1');
  sock.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Said(NO_ANSWER));
    }, 5000);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    // a file left behind by an app that's gone
    sock.once('error', () => {
      clearTimeout(timer);
      reject(new Said(NOT_OPEN, { closed: true }));
    });
  });

  const waiting = new Map();
  const listeners = new Set();
  let hello = null;
  let next = 0;
  let closed = false;
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.event) for (const l of listeners) l(msg.event, msg.data);
      else if (msg.id === undefined && hello) hello(msg);
      else if (waiting.has(msg.id)) {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.ok) w.resolve(msg.value);
        else w.reject(new Said(msg.value));
      }
    }
  });
  const gone = () => {
    closed = true;
    for (const w of waiting.values()) w.reject(new Said('The office closed.'));
    waiting.clear();
  };
  sock.on('close', gone);
  sock.on('error', gone);

  const welcome = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Said(NO_ANSWER));
    }, 5000);
    hello = (m) => {
      clearTimeout(timer);
      resolve(m);
    };
    sock.write(`${JSON.stringify({ hello: info.token })}\n`);
  });
  hello = null;
  if (!welcome.ok) {
    sock.destroy();
    throw new Said(welcome.value);
  }

  return {
    version: welcome.value.version,
    /** Ask the office something; its answer, or a Said with why not (timeoutMs: give up sooner). */
    call(method, params = {}, { timeoutMs = 70_000 } = {}) {
      if (closed) return Promise.reject(new Said('The office closed.'));
      const id = ++next;
      return new Promise((resolve, reject) => {
        // the app gives the office a minute: past that, it's the app that isn't answering
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Said(NO_ANSWER));
        }, timeoutMs);
        waiting.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        sock.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    /** Hear what happens in the office from now on: (event, data). */
    async listen(fn) {
      listeners.add(fn);
      if (listeners.size === 1) await this.call('subscribe');
      return () => listeners.delete(fn);
    },
    onClose(fn) {
      sock.on('close', fn);
    },
    close() {
      sock.end();
    },
  };
}
