// Runs the real Claude Code through the gateway against stand-in providers
// (no keys, no network): each one answers the first call with a tool call and
// the next with text, and checks what it was sent back, so the translation is
// tested both ways. `node scripts/gateway-check.mjs`; needs `claude` on PATH.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../electron/gateway/server.mjs';

const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? '  ok ' : '  FAIL'} ${what}`);
};

const sseWrite = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end();
};

/** Requests each stand-in got, in order. */
const seen = { chat: [], responses: [], gemini: [] };

function provider() {
  return http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : {};
      if (req.url.startsWith('/bad/')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
      }
      if (req.url.endsWith('/chat/completions')) {
        seen.chat.push(body);
        const answered = body.messages.some((m) => m.role === 'tool');
        if (!answered)
          return sseWrite(res, [
            { choices: [{ index: 0, delta: { role: 'assistant', content: 'Running it.' } }] },
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"echo he' } }] } }] },
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'llo-chat","description":"say hello"}' } }] } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1000 } } },
          ]);
        return sseWrite(res, [
          { choices: [{ index: 0, delta: { content: 'CHAT DONE' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 1300, completion_tokens: 5 } },
        ]);
      }
      if (req.url.endsWith('/responses')) {
        seen.responses.push(body);
        const answered = body.input.some((i) => i.type === 'function_call_output');
        if (!answered)
          return sseWrite(res, [
            { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'SECRET-REASONING' } },
            { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_r1', name: 'Bash', arguments: '{"command":"echo hello-responses","description":"say hello"}' } },
            { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40 } } },
          ]);
        return sseWrite(res, [
          { type: 'response.output_text.delta', delta: 'RESPONSES DONE' },
          { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1000, output_tokens: 5 } } },
        ]);
      }
      if (req.url.includes(':streamGenerateContent')) {
        seen.gemini.push({ url: req.url, body, key: req.headers['x-goog-api-key'] });
        const answered = body.contents.some((c) => c.parts.some((p) => p.functionResponse));
        if (!answered)
          return sseWrite(res, [
            { candidates: [{ content: { role: 'model', parts: [{ text: 'On it.' }] } }] },
            { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'Bash', args: { command: 'echo hello-gemini', description: 'say hello' } }, thoughtSignature: 'SIG-123' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 20, thoughtsTokenCount: 100 } },
          ]);
        return sseWrite(res, [{ candidates: [{ content: { role: 'model', parts: [{ text: 'GEMINI DONE' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 3 } }]);
      }
      res.writeHead(404).end();
    });
  });
}

const up = provider();
await new Promise((r) => up.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${up.address().port}`;

const price = { in: 2, out: 10, cached: 0.5 };
const engines = {
  c: { id: 'c', name: 'Chat', provider: { kind: 'chat', baseUrl: `${base}/v1`, name: 'Chat' }, models: [{ id: 'chat-model', label: 'Chat', price }], tiers: { main: 'chat-model' } },
  r: { id: 'r', name: 'OpenAI', provider: { kind: 'responses', baseUrl: `${base}/v1`, name: 'OpenAI' }, models: [{ id: 'gpt-test', label: 'GPT', price }], tiers: { main: 'gpt-test' } },
  bad: { id: 'bad', name: 'Bad key', provider: { kind: 'chat', baseUrl: `${base}/bad/v1`, name: 'Bad key' }, models: [{ id: 'm', label: 'M', price }], tiers: { main: 'm' } },
  capped: { id: 'capped', name: 'Capped', provider: { kind: 'chat', baseUrl: `${base}/v1`, name: 'Capped' }, models: [{ id: 'm', label: 'M', price }], tiers: { main: 'm' } },
  g: { id: 'g', name: 'Gemini', provider: { kind: 'gemini', baseUrl: `${base}/v1beta`, name: 'Gemini' }, models: [{ id: 'gemini-test', label: 'Gemini', price }], tiers: { main: 'gemini-test' } },
};
const spent = [];
const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-gw-'));
const gw = createGateway({
  memoryFile: path.join(tmp, 'memory.json'),
  hooks: {
    engine: (id) => engines[id],
    key: () => 'test-key',
    blocked: (e) => (e.id === 'capped' ? { message: 'daily spending ($5.00 of $5.00)', resetsAt: 1900000000 } : null),
    spent: (s) => spent.push(s),
  },
});
await gw.start();

/** One headless Claude Code turn on an engine, the way the office runs agents. */
function run(engine, prompt) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...gw.envFor(engine, 'tester'), CLAUDE_CONFIG_DIR: path.join(tmp, 'config') };
    for (const k of Object.keys(env)) if (k.startsWith('CLAUDECODE') || k === 'CLAUDE_CODE_ENTRYPOINT') delete env[k];
    const p = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'bypassPermissions', '--model', 'claude-sonnet-5-5'], { cwd: tmp, env });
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

for (const [id, done, word] of [['c', 'CHAT DONE', 'hello-chat'], ['r', 'RESPONSES DONE', 'hello-responses'], ['g', 'GEMINI DONE', 'hello-gemini']]) {
  console.log(`${engines[id].name}:`);
  const { events, err } = await run(engines[id], 'Say hello with Bash');
  const result = events.find((e) => e.type === 'result');
  check(result?.result?.includes(done), `the turn ends with "${done}" (got ${JSON.stringify(result?.result ?? err.slice(-300))})`);
  const toolOut = events.filter((e) => e.type === 'user').flatMap((e) => e.message?.content ?? []).find((c) => c.type === 'tool_result');
  check(JSON.stringify(toolOut?.content ?? '').includes(word), `Bash really ran (${word})`);
  check((result?.usage?.output_tokens ?? 0) > 0, `Claude Code counted output tokens (${result?.usage?.output_tokens})`);
  const inTok = (result?.usage?.input_tokens ?? 0) + (result?.usage?.cache_read_input_tokens ?? 0);
  check(inTok > 0, `Claude Code counted input tokens (${inTok})`);
  const starts = events.filter((e) => e.type === 'stream_event' && e.event?.type === 'message_delta');
  check(starts.length >= 2 && starts.every((e) => (e.event.usage?.input_tokens ?? 0) + (e.event.usage?.cache_read_input_tokens ?? 0) > 0), 'each call reports its input tokens at the end');
}

// the words the office looks for in a failed turn (electron/agents.mjs: LIMIT_HIT, SPEND_HIT, SIGNED_OUT)
console.log('Spending cap:');
{
  const before = seen.chat.length;
  const { events } = await run(engines.capped, 'hi');
  const result = events.find((e) => e.type === 'result');
  const said = result?.result ?? '';
  check(result?.is_error === true, `the turn fails (${said.slice(0, 160)})`);
  check(/spending cap reached/i.test(said) && /limit reached/i.test(said) && /\|1900000000\b/.test(said), 'it says spending cap, limit reached and when it lifts');
  check(seen.chat.length === before, 'nothing reached the provider');
}
console.log('Rejected key:');
{
  const t0 = Date.now();
  const { events } = await run(engines.bad, 'hi');
  const result = events.find((e) => e.type === 'result');
  const said = result?.result ?? '';
  check(result?.is_error === true && /turned down the API key/i.test(said), `the turn fails saying the key was turned down (${said.slice(0, 160)})`);
  check(Date.now() - t0 < 60_000, `without retrying for long (${Math.round((Date.now() - t0) / 1000)}s)`);
}

console.log('Round trips:');
const chatTool = seen.chat.at(-1)?.messages.find((m) => m.role === 'tool');
check(chatTool?.tool_call_id === 'call_1' && chatTool.content.includes('hello-chat'), 'chat: the tool result went back under the call id');
check(seen.chat[0]?.tools?.some((t) => t.function.name === 'Bash') && !seen.chat[0].tools.some((t) => t.function.name === 'DeferredToolPlaceholder'), 'chat: tools sent, deferred ones held back');
const rIn = seen.responses.at(-1)?.input ?? [];
const ri = rIn.findIndex((i) => i.type === 'reasoning');
const fi = rIn.findIndex((i) => i.type === 'function_call');
check(ri >= 0 && rIn[ri].encrypted_content === 'SECRET-REASONING' && ri < fi, 'responses: the reasoning went back, before its call');
check(seen.responses[0]?.store === false, 'responses: nothing stored at the provider');
const gLast = seen.gemini.at(-1)?.body.contents ?? [];
const call = gLast.flatMap((c) => c.parts).find((p) => p.functionCall);
check(call?.thoughtSignature === 'SIG-123', `gemini: the thought signature went back (${call?.thoughtSignature})`);
check(gLast.flatMap((c) => c.parts).some((p) => p.functionResponse?.name === 'Bash'), 'gemini: the answer named its tool');
check(seen.gemini[0]?.key === 'test-key' && seen.gemini[0].url.includes('/models/gemini-test:'), 'gemini: key and model in the right places');
const chatSpend = spent.filter((s) => s.engine === 'c');
const first = chatSpend.find((s) => s.usage.input === 1200);
check(first && Math.abs(first.usd - (200 * 2 + 1000 * 0.5 + 30 * 10) / 1e6) < 1e-12, `spend: priced with the cached part cheaper (${first?.usd})`);
check(spent.every((s) => s.agent === 'tester'), 'spend: every call knows whose it was');

gw.stop();
up.close();
rmSync(tmp, { recursive: true, force: true });
console.log(problems.length ? `\n${problems.length} problem(s)` : '\nAll good');
process.exit(problems.length ? 1 : 0);
