// The gateway: a small server on this computer that speaks Anthropic's
// Messages API to Claude Code and the provider's own API to the provider, so
// agents run on GPT, Gemini and the rest with everything Claude Code gives
// them (tools, permissions, worktrees, skills).
//
// Each engine set up for a provider points Claude Code here
// (ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/e/<engine>/<agent>), with a
// token made up for this run, so nothing else on the machine can use it.
// The provider's key never leaves the app: Claude Code doesn't see it.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { estimateTokens, parse, Reply, sendError } from './anthropic.mjs';
import { createMemory } from './memory.mjs';
import { ADAPTERS } from './providers.mjs';
import { UpstreamError } from './upstream.mjs';

/**
 * The model to ask for. Claude Code asks for Claude models by name for its
 * own small jobs (titles, summaries: Haiku) and when a pace picks one: they
 * go to the engine's light, main or large model.
 */
export function resolveModel(engine, requested = '') {
  const offered = engine.models.filter((m) => m.id);
  if (offered.some((m) => m.id === requested)) return requested;
  const t = engine.tiers ?? {};
  const main = t.main || offered[0]?.id || '';
  if (/haiku/i.test(requested)) return t.light || main;
  if (/opus|fable/i.test(requested)) return t.large || main;
  if (!requested || /claude|sonnet/i.test(requested)) return main;
  return requested;
}

/** A call's price in USD from the engine's per-million prices; undefined if it has none. */
export function priceCall(engine, model, usage) {
  if (typeof usage.cost === 'number') return usage.cost;
  if (engine.provider?.local) return 0;
  // the engine's own models, or any the provider listed (Gemini's "auto" picks among them by itself)
  const p = engine.models.find((m) => m.id === model)?.price ?? engine.prices?.[model];
  if (!p || !Number.isFinite(p.in) || !Number.isFinite(p.out)) return undefined;
  const cached = Math.min(usage.cached ?? 0, usage.input ?? 0);
  const fresh = (usage.input ?? 0) - cached;
  return (fresh * p.in + cached * (Number.isFinite(p.cached) ? p.cached : p.in) + (usage.output ?? 0) * p.out) / 1e6;
}

/** Status and Anthropic error type for a provider's refusal, so Claude Code retries what's worth retrying. */
function errorFor(e, engine) {
  const who = engine.provider?.name ?? engine.name;
  if (!(e instanceof UpstreamError)) return [500, 'api_error', `${who}: ${e.message}`];
  const s = e.status;
  // 403, not 401: on a 401 Claude Code keeps trying to sign in again, which can't help with someone else's key
  if (s === 401 || s === 403) return [403, 'permission_error', `${who} turned down the API key (${e.message}). Check it in Settings → engines.`];
  if (s === 429) return [429, 'rate_limit_error', `${who} rate limit: ${e.message}`];
  if (s === 404) return [404, 'not_found_error', `${who}: ${e.message}`];
  if (s >= 500) return [529, 'overloaded_error', `${who} had a problem (${s}): ${e.message}`];
  // Claude Code reads Anthropic's wording for a conversation too long for the model, and compacts it
  if (/context.{0,20}(length|window|limit)|too many tokens|maximum.{0,30}tokens|token.{0,10}limit|too long/i.test(e.message)) return [400, 'invalid_request_error', `prompt is too long: ${who} says ${e.message}`];
  return [400, 'invalid_request_error', `${who}: ${e.message}`];
}

/**
 * hooks:
 * - engine(id): the engine's settings, or undefined
 * - key(id): its API key, or ''
 * - blocked(engine): null, or { message, resetsAt } when the spending cap says stop
 * - spent({ agent, engine, model, usd, usage }): a call finished; usd undefined if it has no price
 */
export function createGateway({ memoryFile, hooks }) {
  const token = randomBytes(24).toString('hex');
  const memory = createMemory(memoryFile);
  let port = 0;

  async function messages(req, res, engineId, agent) {
    const engine = hooks.engine(engineId);
    if (!engine?.provider) return sendError(res, 404, 'not_found_error', `There's no engine "${engineId}" set up for a provider any more.`);
    const adapter = ADAPTERS[engine.provider.kind];
    if (!adapter) return sendError(res, 400, 'invalid_request_error', `Unknown provider kind ${engine.provider.kind}`);
    const key = hooks.key(engine.id);
    if (!key && !engine.provider.local && engine.provider.kind !== 'chat') {
      return sendError(res, 403, 'permission_error', `${engine.name} has no API key yet. Add it in Settings → engines.`);
    }
    const stop = hooks.blocked(engine);
    // worded so the office knows it as a limit, with when it lifts after the bar
    if (stop) return sendError(res, 400, 'invalid_request_error', `Spending cap reached: ${stop.message} limit reached|${stop.resetsAt}`);
    let body;
    try {
      body = JSON.parse(await read(req));
    } catch {
      return sendError(res, 400, 'invalid_request_error', 'The request isn’t JSON');
    }
    const r = parse(body);
    const model = resolveModel(engine, r.model);
    if (!model) return sendError(res, 400, 'invalid_request_error', `${engine.name} has no model picked. Pick one in Settings → engines.`);
    const ac = new AbortController();
    // Claude Code gave up on it (interrupted, stopped): so does the provider
    res.on('close', () => !res.writableFinished && ac.abort());
    const reply = new Reply(res, model, r.stream);
    try {
      const ctx = { model, key, provider: { ...engine.provider, maxOut: engine.models.find((m) => m.id === model)?.maxOut }, memory, signal: ac.signal };
      for await (const ev of adapter(r, ctx)) reply.take(ev);
      reply.finish();
    } catch (e) {
      if (ac.signal.aborted) return res.end();
      const [status, type, message] = errorFor(e, engine);
      reply.fail(status, type, message);
    }
    const usage = reply.usage;
    if (!usage.output) usage.output = Math.ceil(reply.chars / 4);
    hooks.spent({ agent, engine: engine.id, model, usd: priceCall(engine, model, usage), usage });
  }

  const server = http.createServer((req, res) => {
    // /e/<engine>/<agent>/v1/messages, /e/<engine>/<agent>/v1/messages/count_tokens, and Claude Code's /api/hello check
    const url = new URL(req.url, 'http://x');
    const m = /^\/e\/([^/]+)\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!m) return sendError(res, 404, 'not_found_error', 'Not here');
    const given = req.headers['x-api-key'] || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (given !== token) return sendError(res, 401, 'authentication_error', 'Not from this app');
    const [, engineId, agent, rest] = m.map(decodeURIComponent);
    if (req.method === 'HEAD' || req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (rest === '/v1/messages/count_tokens') {
      return read(req).then(
        (text) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: estimateTokens(JSON.parse(text || '{}')) }));
        },
        () => sendError(res, 400, 'invalid_request_error', 'Unreadable'),
      );
    }
    if (rest === '/v1/messages' && req.method === 'POST') {
      messages(req, res, engineId, agent).catch((e) => sendError(res, 500, 'api_error', e.message));
      return;
    }
    sendError(res, 404, 'not_found_error', `${rest} isn't something this gateway does`);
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
      memory.flush();
      server.close();
    },
    /**
     * What Claude Code needs to run on the engine: the gateway's address and
     * token, and the engine's light/main/large models in place of Claude's
     * Haiku/Sonnet/Opus. Its own Claude login is kept out of it.
     */
    envFor(engine, agent = '-') {
      const t = engine.tiers ?? {};
      const main = resolveModel(engine, '');
      return {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/e/${encodeURIComponent(engine.id)}/${encodeURIComponent(agent)}`,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: main,
        ANTHROPIC_DEFAULT_SONNET_MODEL: main,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: t.light || main,
        ANTHROPIC_DEFAULT_OPUS_MODEL: t.large || main,
        // nothing about this run goes to Anthropic: the work is on another provider
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
    },
    get port() {
      return port;
    },
  };
}

function read(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
