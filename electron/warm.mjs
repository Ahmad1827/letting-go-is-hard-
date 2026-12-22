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
 * Claude's prices in USD per million tokens (input, output), and what reading
 * the cache costs as a share of the input price. From Anthropic's pricing page;
 * longest names first, so claude-opus-5-5 isn't taken for claude-opus-5.
 */
const PRICES = [
  ['claude-fable-5-2', 8, 40, 0.025],
  ['claude-mythos-5-2', 8, 40, 0.025],
  ['claude-fable-5-1', 10, 50, 0.025],
  ['claude-mythos-5-1', 10, 50, 0.025],
  ['claude-fable-5', 10, 50, 0.1],
  ['claude-mythos-5', 10, 50, 0.1],
  ['claude-opus-5-6', 4, 20, 0.05],
  ['claude-opus-5-5', 4, 20, 0.05],
  ['claude-opus-5', 5, 25, 0.1],
  ['claude-opus-4-8', 5, 25, 0.1],
  ['claude-opus-4-7', 5, 25, 0.1],
  ['claude-opus-4-6', 5, 25, 0.1],
  ['claude-opus-4-5', 5, 25, 0.1],
  ['claude-sonnet-5-6', 2, 10, 0.05],
  ['claude-sonnet-5-5', 2, 10, 0.05],
  ['claude-sonnet-5', 2, 10, 0.1],
  ['claude-sonnet-4-6', 3, 15, 0.1],
  ['claude-haiku-5-5', 0.1, 0.5, 0.1],
  ['claude-haiku-4-5', 1, 5, 0.1],
];

/**
 * What a refresh cost in USD, from Anthropic's usage for it; undefined for a
 * model with no price here. Writing the 1-hour cache is twice the input price.
 */
export function priceRefresh(model = '', usage = {}) {
  const id = String(model).toLowerCase().replace(/\[.*\]$/, '');
  const row = PRICES.find(([name]) => id === name || id.startsWith(`${name}-`) || id.startsWith(`${name}@`));
  if (!row) return undefined;
  let [, input, output, read] = row;
  const read_ = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const fresh = usage.input_tokens ?? 0;
  // Haiku 5.5 costs more past 100,000 tokens of prompt
  if (row[0] === 'claude-haiku-5-5' && read_ + written + fresh > 100_000) [input, output] = [0.5, 2.5];
  return (fresh * input + read_ * input * read + written * input * 2 + (usage.output_tokens ?? 0) * output) / 1e6;
}

/** How often the relay looks for someone due a refresh. */
const TICK_MS = 30_000;

/**
 * hooks:
 * - engine(id): the engine's settings, or undefined
 * - options(): the keepWarm setting, { on, minutes, hours }
 * - alive(agent): their Claude Code is still running (a fired or stopped agent's cache is let go)
 * - blocked(engine): null, or why it mustn't spend now (the spending cap)
 * - refreshed({ agent, engine, model, usage }): a refresh went through; usage is Anthropic's
 * - dropped({ agent, engine, why }): someone's cache is no longer kept warm, and why
 */
export function createWarm({ hooks, clock = Date.now }) {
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
    const at = clock();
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

  /** Who's still kept warm, and who's due: called every TICK_MS. */
  function tick() {
    const o = hooks.options() ?? {};
    if (!o.on) return void kept.clear();
    const due = [];
    const now = clock();
    // a cache lasts an hour: refreshing it any later than that is too late
    const every = Math.min(58, Math.max(5, Number(o.minutes) || 55)) * 60_000;
    const longest = Math.max(1, Number(o.hours) || 12) * 3_600_000;
    for (const [agent, k] of kept) {
      if (k.busy) continue;
      if (!hooks.alive(agent)) {
        kept.delete(agent);
        continue;
      }
      if (now - k.at > longest) {
        drop(agent, k, `idle for more than ${Math.round(longest / 3_600_000)} hours`);
        continue;
      }
      if (now < Math.max(k.at, k.refreshed) + every) continue;
      // near the plan's limit, or over the spending cap: the refresh would eat into what's left
      if (k.status && k.status !== 'allowed') continue;
      if (hooks.blocked(hooks.engine(k.engine))) continue;
      due.push(refresh(agent, k));
    }
    return Promise.all(due);
  }

  function drop(agent, k, why) {
    if (kept.get(agent) === k) kept.delete(agent);
    hooks.dropped?.({ agent, engine: k.engine, why });
  }

  /**
   * Send their last call again for a single token. Everything that makes up the
   * cached prompt (model, system, tools, messages, thinking, effort) stays as it
   * was, or it would be a different prompt and miss the cache.
   */
  async function refresh(agent, k) {
    k.busy = true;
    const eng = hooks.engine(k.engine);
    let up;
    let j = null;
    try {
      up = await fetch(upstreamOf(eng) + k.url, {
        method: 'POST',
        headers: { ...k.headers, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ...k.body, max_tokens: 1, stream: false }),
        signal: AbortSignal.timeout(120_000),
      });
      j = await up.json().catch(() => null);
    } catch (e) {
      // the network: try again next time round
      k.busy = false;
      return;
    }
    k.busy = false;
    // a newer call came in meanwhile: that one's kept now
    if (kept.get(agent) !== k) return;
    const status = up.headers.get('anthropic-ratelimit-unified-status');
    if (status) k.status = status;
    if (!up.ok) {
      // a limit or a busy moment passes; anything else (a login that ran out, a request it won't take) doesn't
      if (up.status === 429 || up.status === 529 || up.status >= 500) return void (k.refreshed = clock());
      return drop(agent, k, `Anthropic turned the refresh down (${up.status}: ${j?.error?.message ?? 'no reason given'})`);
    }
    const usage = j?.usage ?? {};
    try {
      hooks.refreshed({ agent, engine: k.engine, model: j?.model || k.body.model, usage });
    } catch (e) {
      console.error('[keep warm]', e);
    }
    // nothing read from the cache: it had already gone, and this call wrote it again; no use going on
    if (!usage.cache_read_input_tokens) return drop(agent, k, 'the cache had already run out');
    k.refreshed = clock();
  }

  // a hook that throws mustn't take the app down: the next tick tries again
  const timer = setInterval(() => void Promise.resolve().then(tick).catch((e) => console.error('[keep warm]', e)), TICK_MS);
  timer.unref?.();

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
    stop: () => {
      clearInterval(timer);
      server.close();
    },
    /** Let go of an agent's cache now (fired, or gone for good). */
    forget: (agent) => kept.delete(agent),
    /** Look for anyone due now, rather than at the next tick (for scripts/warm-check.mjs); resolves once their refreshes are back. */
    tick,
    /** Who's kept warm right now. */
    get keeping() {
      return kept.size;
    },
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
