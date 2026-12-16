// Runs the real Codex and Gemini CLI through the office's runners against
// stand-in model APIs (no keys, no network): each asks to run a command that
// needs approval, the check approves it, and the turn ends with text. Then the
// conversation is picked back up. Run inside Electron, with both CLIs on PATH
// or named by CODEX_BIN and GEMINI_BIN:
//   npx electron scripts/runners-check.mjs
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const tmp = mkdtempSync(path.join(os.homedir(), '.lgih-runners-check-'));
app.setPath('userData', path.join(tmp, 'data'));
// Electron fires 'ready' only once this file has finished loading, so the check runs from there
app.whenReady().then(main);

async function main() {
const { createCodexRunner } = await import('../electron/runners/codex.mjs');
const { createGeminiRunner } = await import('../electron/runners/gemini.mjs');

const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? '  ok ' : '  FAIL'} ${what}`);
};

// ---------------------------------------------------------------- stand-in model APIs
const seen = { codex: [], gemini: [] };
const sse = (res, events, named = false) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`${named ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\r\n\r\n`);
  res.end();
};
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const body = b ? JSON.parse(b) : {};
    if (req.url.endsWith('/responses')) {
      seen.codex.push(body);
      const answered = (body.input ?? []).some((i) => i.type === 'function_call_output');
      const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1040 };
      if (!answered)
        return sse(res, [
          { type: 'response.created', response: { id: 'r1' } },
          { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'touch made-by-codex.txt && echo hello-codex' }) } },
          { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage } },
        ], true);
      return sse(res, [
        { type: 'response.created', response: { id: 'r2' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm2', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', item_id: 'm2', output_index: 0, content_index: 0, delta: 'CODEX DONE' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'CODEX DONE', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'r2', status: 'completed', output: [], usage } },
      ], true);
    }
    if (/enerateContent/.test(req.url)) {
      if (!req.url.includes('streamGenerate')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '{"complexity_reasoning":"easy","complexity_score":5}' }] }, finishReason: 'STOP' }] }));
      }
      seen.gemini.push(body);
      const answered = JSON.stringify(body.contents).includes('functionResponse');
      const out = answered
        ? { candidates: [{ content: { role: 'model', parts: [{ text: 'GEMINI DONE' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 3 } }
        : { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'touch made-by-gemini.txt', description: 'make a file' } }, thoughtSignature: 'c2ln' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 20 } };
      return sse(res, [out]);
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => up.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${up.address().port}`;

// ---------------------------------------------------------------- the office's side
const events = new Map();
/** Approve everything, the way an owner clicking OK would. */
let runner;
const emit = (id, msg) => {
  if (!events.has(id)) events.set(id, []);
  events.get(id).push(msg);
  if (msg.kind === 'permission') setTimeout(() => runner.answer(id, msg.requestId, true, msg.input), 50);
};
const spent = [];
const briefs = new Map();
const hooks = {
  key: () => 'test-key',
  spend: (engine, model, usd) => spent.push({ engine, model, usd }),
  signedOut: () => {},
  hashOf: (t) => String(t.length),
  briefOf: (s) => briefs.get(s),
  rememberBrief: (s, h) => briefs.set(s, h),
};
const waitFor = async (id, pred, ms = 90_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const found = (events.get(id) ?? []).find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
};
const which = (name, env) => process.env[env] || name;
const launch = (env) => ({ file: '', pre: [], env: { ...process.env, ...env }, cwd: tmp });

async function exercise(label, make, eng, launchFor, made, doneText) {
  console.log(`${label}:`);
  runner = make({ emit, hooks });
  const work = path.join(tmp, `${label}-work`);
  mkdirSync(work, { recursive: true });
  const cfg = { cwd: work, model: '', system: 'You work in a test office.', prompt: 'Make the file.', mode: 'default' };
  await runner.start('a1', cfg, eng, launchFor);
  const result = await waitFor('a1', (m) => m.kind === 'result');
  const ev = events.get('a1') ?? [];
  const init = ev.find((m) => m.kind === 'init');
  check(!!init?.session, `it started a conversation (${init?.session ?? JSON.stringify(ev.slice(-2))})`);
  const tool = ev.find((m) => m.kind === 'assistant' && m.parts.some((p) => p.type === 'tool'));
  check(tool?.parts.find((p) => p.type === 'tool')?.name === 'Bash', `the command showed as a Bash call (${JSON.stringify(tool?.parts?.[0] ?? null)})`);
  check(ev.some((m) => m.kind === 'permission'), 'it asked before running it, and was told yes');
  check(existsSync(path.join(work, made)), `the command really ran (${made})`);
  check(ev.some((m) => m.kind === 'results'), 'the tool’s output came back');
  check(result?.ok && result.text.includes(doneText), `the turn ended with "${doneText}" (${JSON.stringify(result)})`);
  check((result?.tokens ?? 0) > 0, `tokens were counted (${result?.tokens})`);
  check((result?.context ?? 0) > 0, `the conversation size is known (${result?.context})`);
  // picked back up: the same conversation, without the instructions again
  runner.stop('a1');
  events.delete('a1');
  await runner.start('a1', { ...cfg, resume: init?.session, prompt: 'And again.' }, eng, launchFor);
  const again = await waitFor('a1', (m) => m.kind === 'result' || m.kind === 'exit');
  const init2 = (events.get('a1') ?? []).find((m) => m.kind === 'init');
  check(init2?.session === init?.session && again?.kind === 'result', `the conversation was picked back up (${init2?.session}, ${again?.kind}: ${again?.text ?? again?.error})`);
  runner.stopAll();
  events.delete('a1');
}

// Codex: its own home, with the stand-in as its model provider
const codexHome = path.join(tmp, 'codex-home');
mkdirSync(codexHome, { recursive: true });
writeFileSync(path.join(codexHome, 'config.toml'), `model = "gpt-test"\nmodel_provider = "standin"\n[model_providers.standin]\nname = "Stand-in"\nbase_url = "${base}/v1"\nwire_api = "responses"\nenv_key = "STANDIN_KEY"\n`);
await exercise(
  'Codex',
  createCodexRunner,
  { id: 'codex', name: 'Codex', command: 'codex', runner: 'codex', auth: 'plan', env: {}, models: [{ id: 'gpt-test', label: 'GPT', price: { in: 2, out: 10 } }], tiers: { main: 'gpt-test' } },
  { ...launch({ CODEX_HOME: codexHome, STANDIN_KEY: 'x' }), file: which('codex', 'CODEX_BIN') },
  'made-by-codex.txt',
  'CODEX DONE',
);
const instr = JSON.stringify(seen.codex[0]?.input ?? []);
check(instr.includes('You work in a test office.') && instr.includes('Codex CLI'), 'Codex: the office’s instructions went in next to Codex’s own');

// Gemini CLI: an API key, with the stand-in as its endpoint
await exercise(
  'Gemini',
  createGeminiRunner,
  { id: 'gemini', name: 'Gemini', command: 'gemini', runner: 'gemini', auth: 'key', env: {}, models: [{ id: 'gemini-3-flash-preview', label: 'Flash', price: { in: 0.5, out: 3 } }], tiers: { main: 'gemini-3-flash-preview' } },
  { ...launch({ GOOGLE_GEMINI_BASE_URL: base }), file: which('gemini', 'GEMINI_BIN') },
  'made-by-gemini.txt',
  'GEMINI DONE',
);
const firstMsg = JSON.stringify(seen.gemini[0]?.contents ?? []);
const lastMsg = JSON.stringify(seen.gemini.at(-1)?.contents ?? []);
check(firstMsg.includes('You work in a test office.'), 'Gemini: the office’s instructions went in front of the first message');
check((lastMsg.match(/You work in a test office\./g) ?? []).length === 1, 'Gemini: picked back up, they weren’t sent a second time');
check(spent.some((s) => s.engine === 'gemini' && s.usd > 0), `Gemini on a key: what it cost went on the spending (${JSON.stringify(spent.filter((s) => s.engine === 'gemini').slice(0, 2))})`);

up.close();
rmSync(tmp, { recursive: true, force: true });
console.log(problems.length ? `\n${problems.length} problem(s)` : '\nAll good');
app.exit(problems.length ? 1 : 0);
}
