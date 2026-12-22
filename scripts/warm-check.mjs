// Runs the real Claude Code through the keep-warm relay against a stand-in
// Anthropic (no key, no network), then drives the relay's clock to check when
// a refresh goes, what it sends, and when it stops.
// `node scripts/warm-check.mjs`; needs `claude` on PATH.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWarm, priceRefresh, worthKeeping } from '../electron/warm.mjs';

const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? '  ok ' : '  FAIL'} ${what}`);
};

/** Every call the stand-in got: { url, headers, body }. */
const seen = [];
/** How the stand-in answers a refresh (a call that isn't streamed). */
let refreshAnswer = { status: 200, read: 50_000, limit: 'allowed' };

const anthropic = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const body = b ? JSON.parse(b) : {};
    seen.push({ url: req.url, headers: req.headers, body });
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ input_tokens: 10 }));
    }
    const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 };
    if (!body.stream) {
      const a = refreshAnswer;
      res.writeHead(a.status, { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': a.limit });
      if (a.status !== 200) return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      return res.end(JSON.stringify({ id: 'msg_r', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'o' }], stop_reason: 'max_tokens', usage: { ...usage, cache_read_input_tokens: a.read, output_tokens: 1 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-unified-status': 'allowed' });
    const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    send({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage } });
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'WARM DONE' } });
    send({ type: 'content_block_stop', index: 0 });
    send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } });
    send({ type: 'message_stop' });
    res.end();
  });
});
await new Promise((r) => anthropic.listen(0, '127.0.0.1', r));
const upstream = `http://127.0.0.1:${anthropic.address().port}`;

const engine = { id: 'claude-code', name: 'Claude Code', command: 'claude', env: { ANTHROPIC_BASE_URL: upstream } };
let now = Date.UTC(2026, 0, 1);
let alive = true;
let options = { on: true, minutes: 55, hours: 12 };
let blocked = null;
const refreshed = [];
const dropped = [];
const warm = createWarm({
  clock: () => now,
  hooks: {
    engine: (id) => (id === engine.id ? engine : undefined),
    options: () => options,
    alive: () => alive,
    blocked: () => blocked,
    refreshed: (r) => refreshed.push(r),
    dropped: (d) => dropped.push(d),
  },
});
await warm.start();

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-warm-'));

/** One headless Claude Code turn through the relay, the way the office runs agents. */
function run(prompt) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...engine.env, ...warm.envFor(engine, 'tester'), ENABLE_PROMPT_CACHING_1H: '1', ANTHROPIC_API_KEY: 'test-key', CLAUDE_CONFIG_DIR: path.join(tmp, 'config') };
    for (const k of Object.keys(env)) if (k.startsWith('CLAUDECODE') || k === 'CLAUDE_CODE_ENTRYPOINT' || k === 'ANTHROPIC_AUTH_TOKEN') delete env[k];
    const p = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--model', 'claude-opus-5-5'], { cwd: tmp, env });
    const events = [];
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line);
          events.push(m);
          if (m.type === 'result') p.stdin.end();
        } catch {}
      }
    });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill(), 120_000);
    p.on('exit', () => {
      clearTimeout(timer);
      resolve({ events, err });
    });
    p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
  });
}

const MIN = 60_000;
const mainCalls = () => seen.filter((s) => s.url.startsWith('/v1/messages') && s.body.stream && worthKeeping(s.body));
const refreshes = () => seen.filter((s) => s.url.startsWith('/v1/messages') && !s.url.includes('count_tokens') && s.body.max_tokens === 1);

console.log('Claude Code through the relay:');
{
  const { events, err } = await run('hi');
  const result = events.find((e) => e.type === 'result');
  check(result?.result?.includes('WARM DONE'), `the turn goes through to Anthropic and back (got ${JSON.stringify(result?.result ?? err.slice(-300))})`);
  check(seen.some((s) => s.headers['x-api-key'] === 'test-key'), "Claude Code's own credentials reach Anthropic untouched");
  check(mainCalls().length > 0, 'the agent\'s call asks for the 1-hour cache (ENABLE_PROMPT_CACHING_1H) and has tools, so it\'s kept');
  check(warm.keeping === 1, `one agent is kept warm (${warm.keeping})`);
}

console.log('Refreshing:');
{
  const kept = mainCalls().at(-1).body;
  await warm.tick();
  check(refreshes().length === 0, 'nothing is refreshed right after a call');
  now += 54 * MIN;
  await warm.tick();
  check(refreshes().length === 0, 'nor at 54 minutes');
  now += 2 * MIN;
  await warm.tick();
  const r = refreshes();
  check(r.length === 1, `at 56 minutes the call goes again (${r.length})`);
  const sent = r[0]?.body ?? {};
  const same = (k) => JSON.stringify(sent[k]) === JSON.stringify(kept[k]);
  check(['model', 'system', 'tools', 'messages', 'thinking', 'output_config'].every(same), 'word for word: same model, system, tools, messages, thinking and effort');
  check(sent.max_tokens === 1 && sent.stream === false, 'for one token, not streamed');
  check(r[0]?.headers['x-api-key'] === 'test-key', 'with the agent\'s own credentials');
  check(refreshed.length === 1 && refreshed[0].usage.cache_read_input_tokens === 50_000, "Anthropic's usage for it is handed on, to be counted");
  now += 30 * MIN;
  await warm.tick();
  check(refreshes().length === 1, 'and not again until another 55 minutes have gone by');
  now += 26 * MIN;
  await warm.tick();
  check(refreshes().length === 2, 'then again');
}

console.log('Stopping:');
{
  refreshAnswer = { status: 200, read: 50_000, limit: 'allowed_warning' };
  now += 56 * MIN;
  await warm.tick();
  const before = refreshes().length;
  now += 56 * MIN;
  await warm.tick();
  check(refreshes().length === before && warm.keeping === 1, 'near the plan\'s limit it holds off, but keeps them');
  refreshAnswer = { status: 200, read: 50_000, limit: 'allowed' };
  // the warning stays until Anthropic says otherwise: a real call does
  await run('again');
  blocked = { message: 'daily spending' };
  now += 56 * MIN;
  await warm.tick();
  check(refreshes().length === before, 'over the spending cap it holds off');
  blocked = null;
  await warm.tick();
  check(refreshes().length === before + 1, 'and goes once there\'s room');

  refreshAnswer = { status: 200, read: 0, limit: 'allowed' };
  now += 56 * MIN;
  await warm.tick();
  check(warm.keeping === 0 && /run out/.test(dropped.at(-1)?.why ?? ''), `a refresh that finds the cache gone stops it (${dropped.at(-1)?.why})`);

  refreshAnswer = { status: 401, read: 0, limit: 'allowed' };
  await run('again');
  now += 56 * MIN;
  await warm.tick();
  check(warm.keeping === 0 && /401/.test(dropped.at(-1)?.why ?? ''), `so does one Anthropic turns down (${dropped.at(-1)?.why})`);

  refreshAnswer = { status: 200, read: 50_000, limit: 'allowed' };
  await run('again');
  now += 13 * 60 * MIN;
  await warm.tick();
  check(warm.keeping === 0 && /idle/.test(dropped.at(-1)?.why ?? ''), `and so does sitting idle past the hours set (${dropped.at(-1)?.why})`);

  await run('again');
  alive = false;
  now += 56 * MIN;
  const n = refreshes().length;
  await warm.tick();
  check(warm.keeping === 0 && refreshes().length === n, 'someone no longer running is let go without a refresh');
  alive = true;

  await run('again');
  options = { ...options, on: false };
  now += 56 * MIN;
  await warm.tick();
  check(warm.keeping === 0 && refreshes().length === n, 'turned off, nobody is kept');
}

console.log('Which calls are kept:');
{
  const base = { model: 'm', tools: [{ name: 't' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] };
  check(worthKeeping(base), 'a conversation with tools on the 1-hour cache');
  check(!worthKeeping({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] }] }), 'not on the 5-minute one');
  check(!worthKeeping({ ...base, tools: [] }), 'not a side job with no tools (a title)');
  check(!worthKeeping({ ...base, thinking: { type: 'enabled', budget_tokens: 4000 } }), 'not thinking on a fixed budget');
  check(worthKeeping({ ...base, thinking: { type: 'adaptive' } }), 'adaptive thinking is fine');
  check(worthKeeping({ ...base, messages: [{ role: 'user', content: 'x' }], cache_control: { type: 'ephemeral', ttl: '1h' } }), 'automatic caching on the hour');
}

console.log('Prices:');
check(Math.abs(priceRefresh('claude-opus-5-5', { cache_read_input_tokens: 100_000, output_tokens: 1 }) - (100_000 * 4 * 0.05 + 20) / 1e6) < 1e-12, 'Opus 5.5 reads at 0.05x');
check(priceRefresh('claude-opus-5-6', { cache_read_input_tokens: 1e6 }) === 0.2 && priceRefresh('claude-sonnet-5-6', { cache_read_input_tokens: 1e6 }) === 0.1, 'Opus 5.6 and Sonnet 5.6 have their own prices');
check(Math.abs(priceRefresh('claude-sonnet-5-5[1m]', { cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 }) - (1000 * 2 * 0.05 + 10 * 4) / 1e6) < 1e-12, 'writing again is 2x, [1m] is the same model');
check(Math.abs(priceRefresh('claude-opus-5', { cache_read_input_tokens: 1000 }) - 1000 * 5 * 0.1 / 1e6) < 1e-12, 'Opus 5 isn\'t taken for Opus 5.5');
check(priceRefresh('gpt-5', {}) === undefined, 'no price for a model it doesn\'t know');

warm.stop();
anthropic.close();
rmSync(tmp, { recursive: true, force: true });
console.log(problems.length ? `\n${problems.length} problem(s)` : '\nAll good');
process.exit(problems.length ? 1 : 0);
