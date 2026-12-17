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

/**
 * hooks:
 * - engine(id): the engine's settings, or undefined
 */
export function createWarm({ hooks }) {
  // in the path rather than a header: Claude Code's own login has to go through unchanged
  const secret = randomBytes(16).toString('hex');
  let port = 0;

  /** Where the engine's calls really go: its own ANTHROPIC_BASE_URL, or Anthropic. */
  const upstreamOf = (eng) => (eng?.env?.ANTHROPIC_BASE_URL || ANTHROPIC).replace(/\/+$/, '');

  async function relay(req, res, engineId, agent, rest, search) {
    const eng = hooks.engine(engineId);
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
    }
    res.end();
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
