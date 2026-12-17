// Keeping idle agents' prompt caches warm. Opt-in (Settings → pace), off by default.
//
// Claude Code caches each conversation's prompt at Anthropic. With the 1-hour
// cache, an agent that sits idle for more than an hour comes back to a cold
// cache, and its next call writes the whole conversation again at 2x the input
// price. Reading it back costs a small fraction of that (0.025x-0.1x, by
// model), and every read starts the hour again.
//
// With keep-warm on, Claude Code engines talk to Anthropic through this relay
// on this computer (ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/w/<secret>/<engine>/<agent>).
// It passes everything through untouched, with Claude Code's own login, and
// keeps the agent's last call. Once they've been idle for a while it sends
// that call again, word for word, asking for a single token: the cache is
// read, its hour starts over, and nothing is added to the conversation.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const ANTHROPIC = 'https://api.anthropic.com';

/** Not passed on: they describe this hop, not the request. fetch sets its own. */
const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'accept-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);
/** Not passed back: fetch has already undone the compression and the chunking. */
const HOP_BACK = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'content-encoding']);

/** Anywhere in the request asks for the 1-hour cache. */
function hourLong(b) {
  const marked = (x) => x?.cache_control?.ttl === '1h';
  if (marked(b)) return true;
  const blocks = (c) => (Array.isArray(c) ? c : []);
  if (blocks(b.system).some(marked) || blocks(b.tools).some(marked)) return true;
  return blocks(b.messages).some((m) => blocks(m.content).some(marked));
}

/**
 * A call worth keeping warm: a conversation with tools (an agent's own, not
 * Claude Code's side jobs such as titles) on the 1-hour cache (a 5-minute one
 * is long gone before anyone could refresh it). Not one thinking on a fixed
 * budget either: the refresh can't ask for one token without changing the
 * budget, and changing it would miss the very cache it's there to keep.
 */
export function worthKeeping(b) {
  if (!b || !Array.isArray(b.messages) || !b.messages.length) return false;
  if (!Array.isArray(b.tools) || !b.tools.length) return false;
  if (b.thinking?.type === 'enabled') return false;
  return hourLong(b);
}

/**
 * hooks:
 * - engine(id): the engine's settings, or undefined
 */
export function createWarm({ hooks }) {
  // in the path rather than a header: Claude Code's own login has to go through unchanged
  const secret = randomBytes(16).toString('hex');
  let port = 0;
  /**
   * Each agent's last call worth keeping warm: { engine, url, headers, body,
   * at (when it was sent), refreshed (when it was last refreshed), status
   * (Anthropic's word on the plan's usage: allowed, allowed_warning, rejected) }.
   */
  const kept = new Map();

  /** Where the engine's calls really go: its own ANTHROPIC_BASE_URL, or Anthropic. */
  const upstreamOf = (eng) => (eng?.env?.ANTHROPIC_BASE_URL || ANTHROPIC).replace(/\/+$/, '');

  async function relay(req, res, engineId, agent, rest, search) {
    const eng = hooks.engine(engineId);
    const at = Date.now();
    const body = await read(req);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
    const ac = new AbortController();
    // Claude Code gave up on it (interrupted, stopped): so does Anthropic
    res.on('close', () => !res.writableFinished && ac.abort());
    let up;
    try {
      up = await fetch(upstreamOf(eng) + rest + search, { method: req.method, headers, body: body.length ? body : undefined, signal: ac.signal });
    } catch (e) {
      if (ac.signal.aborted) return res.end();
      return fail(res, 502, `The keep-warm relay couldn't reach ${new URL(upstreamOf(eng)).host}: ${e.cause?.code ?? e.message}`);
    }
    const back = {};
    up.headers.forEach((v, k) => {
      if (!HOP_BACK.has(k)) back[k] = v;
    });
    res.writeHead(up.status, back);
    try {
      if (up.body) for await (const chunk of up.body) res.write(chunk);
    } catch {
      // cut off part way: Claude Code sees the stream end and retries
      return res.end();
    }
    res.end();
    if (up.ok && req.method === 'POST' && /\/v1\/messages$/.test(rest)) keep(agent, engineId, rest + search, headers, body, at, up.headers.get('anthropic-ratelimit-unified-status'));
  }

  /** Hold on to an agent's call, if it's one to keep warm. */
  function keep(agent, engineId, url, headers, raw, at, status) {
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!worthKeeping(body)) return;
    // a call already in flight when this one started finishes later: the newer one stays
    const was = kept.get(agent);
    if (was && was.at > at) return;
    kept.set(agent, { engine: engineId, url, headers, body, at, refreshed: 0, status: status || was?.status || '' });
  }

  const server = http.createServer((req, res) => {
    // /w/<secret>/<engine>/<agent>/<the API path>
    const url = new URL(req.url, 'http://x');
    const m = /^\/w\/([^/]+)\/([^/]+)\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!m || m[1] !== secret) return fail(res, 404, 'Not here');
    const [, , engineId, agent, rest] = m.map(decodeURIComponent);
    relay(req, res, engineId, agent, rest, url.search).catch((e) => fail(res, 500, e.message));
  });

  return {
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          port = server.address().port;
          resolve(port);
        });
      }),
    stop: () => server.close(),
    /** What Claude Code needs to go through the relay. */
    envFor(eng, agent = '-') {
      return { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/w/${secret}/${encodeURIComponent(eng.id)}/${encodeURIComponent(agent)}` };
    },
    get port() {
      return port;
    },
  };
}

/** An error the way Anthropic's API words one, so Claude Code reads it. */
function fail(res, status, message) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: status === 404 ? 'not_found_error' : 'api_error', message } }));
}

function read(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
