// Checks the office's MCP server for agents (electron/talk.mjs) the way a
// harness uses it: each agent's own address, initialize, the tool list, a call
// carried out by the office, an error, a call that waits (an ask), batches,
// notifications, and strangers turned away. With `--claude` it also has the
// real Claude Code (Haiku, a few hundred tokens) call a tool through it, to
// show the harness connects and never asks before using it:
//   node scripts/talk-check.mjs [--claude]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTalk } from '../electron/talk.mjs';

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok ? '' : `\n        got: ${JSON.stringify(got)?.slice(0, 400)}`}`);
  if (!ok) failed++;
};

const seen = [];
const talk = startTalk(async (agent, tool, args) => {
  seen.push({ agent, tool, args });
  if (tool === 'ask') {
    await new Promise((r) => setTimeout(r, 1500));
    return `${args.to} answered: blue`;
  }
  if (tool === 'message' && !args.text) throw new Error('Say what: the message is empty.');
  if (tool === 'colleagues') return 'Bob (on their own, working on "the parser")';
  return `Sent to ${args.to}.`;
});
await talk.ready;

const ann = talk.urlFor('ann');
const bob = talk.urlFor('bob');
check(ann && bob && ann !== bob && talk.urlFor('ann') === ann, 'each agent has an address of its own, and keeps it', [ann, bob]);

const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};

let r = await post(ann, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
check(r.status === 200 && r.body.result?.protocolVersion === '2025-06-18' && r.body.result.capabilities.tools, 'initialize answers in the version asked for', r);
r = await post(ann, { jsonrpc: '2.0', method: 'notifications/initialized' });
check(r.status === 202, 'a notification gets 202 and no body', r);
r = await post(ann, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
const names = r.body.result?.tools?.map((t) => t.name) ?? [];
check(['message', 'ask', 'answer', 'colleagues'].every((n) => names.includes(n)), 'the four tools are listed', names);
const size = JSON.stringify(r.body.result.tools).length;
check(size < 3000, `the tool list stays small (${size} characters, about ${Math.round(size / 4)} tokens)`, size);
r = await post(bob, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'message', arguments: { to: 'ann', text: 'hi' } } });
check(r.body.result?.content?.[0]?.text === 'Sent to ann.' && seen.at(-1).agent === 'bob', 'a call is carried out as the agent whose address it came to', { r, seen });
r = await post(ann, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'message', arguments: { to: 'bob', text: '' } } });
check(r.body.result?.isError === true && /empty/.test(r.body.result.content[0].text), 'an error goes back as the tool result, for the agent to read', r);
const t0 = Date.now();
r = await post(ann, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask', arguments: { to: 'bob', question: 'colour?' } } });
check(r.body.result?.content?.[0]?.text === 'bob answered: blue' && Date.now() - t0 >= 1400, 'an ask waits for its answer in the same call', r);
r = await post(ann, [{ jsonrpc: '2.0', id: 6, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }]);
check(Array.isArray(r.body) && r.body.length === 1 && r.body[0].id === 6, 'a batch gets a batch back, without the notifications', r);
r = await post(ann, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope' } });
check(r.body.error?.code === -32602, 'an unknown tool is an error', r);
const u = new URL(ann);
const stranger = await fetch(`${u.origin}/mcp/${'0'.repeat(32)}`, { method: 'POST', body: '{}' });
check(stranger.status === 404, 'an address the office never gave out is turned away', stranger.status);
const get = await fetch(ann);
check(get.status === 405, 'no event stream to open (GET is 405)', get.status);

if (process.argv.includes('--claude')) {
  // the real Claude Code, connected the way electron/agents.mjs connects it
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lgih-talk-'));
  const url = talk.urlFor('cat');
  const before = seen.length;
  const out = await new Promise((resolve) => {
    const p = spawn(process.env.CLAUDE_BIN || 'claude', [
      '-p', 'Use the office colleagues tool once, then reply with only what it returned.',
      '--model', 'claude-haiku-5-5', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'default', '--strict-mcp-config',
      '--mcp-config', JSON.stringify({ mcpServers: { office: { type: 'http', url } } }), '--allowedTools', 'mcp__office',
      '--disallowedTools', 'Agent,Task,WebSearch,WebFetch,Skill,Bash,Read,Glob,Grep,Edit,Write',
    ], { cwd: dir, env: { ...process.env, MCP_TOOL_TIMEOUT: '660000' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    p.stdout.on('data', (d) => (text += d));
    p.on('exit', () => resolve(text));
  });
  rmSync(dir, { recursive: true, force: true });
  const lines = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const init = lines.find((m) => m.type === 'system' && m.subtype === 'init');
  const server = init?.mcp_servers?.find((s) => s.name === 'office');
  check(server?.status === 'connected', 'Claude Code connects to it', init?.mcp_servers);
  check(init?.tools?.includes('mcp__office__ask'), 'its tools are there as mcp__office__*', init?.tools?.filter((t) => t.startsWith('mcp__')));
  const call = seen.slice(before).find((c) => c.tool === 'colleagues');
  check(call?.agent === 'cat', 'Claude Code called it, as the agent whose address it was given', seen.slice(before));
  const denied = lines.find((m) => m.type === 'result')?.permission_denials ?? [];
  check(!denied.length, 'without asking first', denied);
  const result = lines.find((m) => m.type === 'result');
  check(/parser/.test(result?.result ?? ''), 'and read its answer', result?.result);
}

talk.close();
console.log(failed ? `\n${failed} failed` : '\nAll good');
process.exit(failed ? 1 : 0);
