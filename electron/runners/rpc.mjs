// JSON-RPC over a child process's stdin and stdout, one message per line: how
// Codex's app-server and Gemini CLI's ACP mode both talk.
import readline from 'node:readline';

/**
 * `onRequest(method, params)` answers the process's own requests (approvals and
 * the like): return a result, or throw to send an error. It may be async; a
 * request it doesn't answer at once waits until it does.
 * `onNotify(method, params)` hears everything else.
 */
export function rpc(proc, { onRequest, onNotify, jsonrpc = false }) {
  let next = 0;
  const pending = new Map();
  let closed = false;
  const write = (msg) => {
    if (closed || proc.stdin.destroyed) return;
    proc.stdin.write(`${JSON.stringify(jsonrpc ? { jsonrpc: '2.0', ...msg } : msg)}\n`);
  };
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    // an answer to one of ours
    if (m.id !== undefined && m.id !== null && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message ?? 'Request failed'), { code: m.error.code, data: m.error.data }));
      else p.resolve(m.result);
      return;
    }
    // one of theirs, to answer
    if (m.id !== undefined && m.id !== null && m.method) {
      Promise.resolve()
        .then(() => onRequest(m.method, m.params ?? {}, m.id))
        .then(
          (result) => write({ id: m.id, result: result ?? {} }),
          (e) => write({ id: m.id, error: { code: -32000, message: e?.message ?? String(e) } }),
        );
      return;
    }
    if (m.method) onNotify(m.method, m.params ?? {});
  });
  const fail = (why) => {
    closed = true;
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };
  proc.on('exit', () => fail('The process stopped'));
  proc.stdin.on('error', () => {}); // a process that died is reported by 'exit'
  return {
    call(method, params, timeoutMs = 0) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error('The process has stopped'));
        const id = ++next;
        let timer = null;
        if (timeoutMs) timer = setTimeout(() => pending.has(id) && (pending.delete(id), reject(new Error(`${method} took too long`))), timeoutMs);
        pending.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        write({ id, method, params });
      });
    },
    notify: (method, params) => write({ method, ...(params ? { params } : {}) }),
    get closed() {
      return closed;
    },
  };
}
