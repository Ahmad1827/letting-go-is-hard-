// Runs lgih and its MCP server against a stand-in office that speaks the app's
// protocol (electron/remote.mjs) and plays its part: Ann works and finishes,
// Bob waits for an OK, Cat asks a question, Dan pitches. No app, no models:
//   node scripts/terminal-check.mjs
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LGIH = fileURLToPath(new URL('../bin/lgih.mjs', import.meta.url));
const home = mkdtempSync(path.join(os.tmpdir(), 'lgih-check-'));
const token = 'check-token';
const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? '  ok ' : '  FAIL'} ${what}`);
};

// ---------------------------------------------------------------- the stand-in office

let n = 100;
const agent = (id, name, extra = {}) => ({ id, name, activity: 'idle', doing: 'On break', detail: '', task: '', phase: 'idle', since: Date.now(), project: null, branch: null, engine: 'Claude Code', harness: 'Claude Code', model: '', team: null, role: null, tokens: 0, needsYou: false, pitch: null, lastLine: n, ...extra });
const office = {
  agents: [agent('ann', 'Ann'), agent('bob', 'Bob'), agent('cat', 'Cat'), agent('dan', 'Dan', { team: 'Backend', role: 'manager' })],
  teams: [{ id: 't1', name: 'Backend', manager: 'Dan', workers: [], task: null }],
  approvals: [],
  pitch: null,
  queue: [],
  shipped: 0,
  autoApprove: false,
  pacer: null,
  projectsRoot: home,
};
const heard = [];
const clients = new Set();
const emit = (event, data) => {
  for (const c of clients) if (c.events) c.sock.write(`${JSON.stringify({ event, data })}\n`);
};
const line = (id, entry) => {
  const a = office.agents.find((x) => x.id === id);
  emit('line', { agent: id, name: a.name, entry: { ...entry, n: ++n, t: Date.now() } });
};
const set = (id, patch) => {
  Object.assign(office.agents.find((x) => x.id === id), patch);
  emit('agents', office.agents);
};
const later = (ms, f) => setTimeout(f, ms);

function play(to, text) {
  heard.push({ to, text });
  if (to === 'ann') {
    line('ann', { k: 'user', text });
    later(100, () => set('ann', { phase: 'research', activity: 'thinking', doing: 'Thinking' }));
    later(200, () => line('ann', { k: 'tool', name: 'Read', arg: 'README.md' }));
    later(300, () => line('ann', { k: 'text', text: 'The README says hello.' }));
    later(400, () => set('ann', { phase: 'idle', activity: 'idle', doing: 'On break' }));
  }
  if (to === 'bob') {
    line('bob', { k: 'user', text });
    later(100, () => set('bob', { phase: 'work', activity: 'awaiting', doing: 'Needs your OK' }));
    later(200, () => {
      office.approvals = [{ agent: 'bob', name: 'Bob', detail: 'run npm test', ask: null }];
      emit('approvals', office.approvals);
    });
  }
}

const METHODS = {
  status: () => office,
  log: ({ agent: who }) => {
    const a = office.agents.find((x) => x.id === String(who).toLowerCase());
    if (!a) throw new Error(`Nobody called “${who}” works here.`);
    return { agent: a.id, name: a.name, status: a, term: [{ k: 'text', text: 'earlier', n: 1, t: 0 }] };
  },
  say: ({ to, text }) => {
    const key = String(to).toLowerCase();
    const team = office.teams.find((t) => t.name.toLowerCase() === key);
    if (team) {
      heard.push({ to: team.name, text });
      return { to: team.name, team: true };
    }
    const a = office.agents.find((x) => x.id === key || x.name.toLowerCase() === key);
    if (!a) throw new Error(`Nobody called “${to}” works here.`);
    later(50, () => play(a.id, text));
    return { to: a.name, agent: a.id };
  },
  approve: ({ agent: who }) => {
    const p = office.approvals.find((x) => !who || x.agent === String(who).toLowerCase());
    if (!p) throw new Error('Nobody is waiting for your OK.');
    office.approvals = office.approvals.filter((x) => x !== p);
    heard.push({ approved: p.agent });
    return { agent: p.agent, name: p.name, approved: true, what: p.detail };
  },
  answer: ({ agent: who, answers }) => {
    heard.push({ answered: who, answers });
    return { agent: who, name: 'Cat', answers };
  },
  pitch: ({ decision, text }) => {
    heard.push({ pitch: decision, text });
    return { agent: 'dan', name: 'Dan', decision };
  },
  hire: () => {
    office.agents.push(agent('eve', 'Eve'));
    emit('agents', office.agents);
    return { agent: 'eve', name: 'Eve' };
  },
};

const server = net.createServer((sock) => {
  const c = { sock, in: false, events: false };
  clients.add(c);
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (!c.in) {
        c.in = msg.hello === token;
        sock.write(`${JSON.stringify(c.in ? { ok: true, value: { version: 'check' } } : { ok: false, value: 'Wrong password' })}\n`);
        if (!c.in) sock.end();
        continue;
      }
      if (msg.method === 'subscribe') {
        c.events = true;
        sock.write(`${JSON.stringify({ id: msg.id, ok: true, value: true })}\n`);
        continue;
      }
      try {
        const value = METHODS[msg.method](msg.params ?? {});
        sock.write(`${JSON.stringify({ id: msg.id, ok: true, value })}\n`);
      } catch (e) {
        sock.write(`${JSON.stringify({ id: msg.id, ok: false, value: e.message })}\n`);
      }
    }
  });
  sock.on('close', () => clients.delete(c));
  sock.on('error', () => {});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
writeFileSync(path.join(home, 'remote.json'), JSON.stringify({ port: server.address().port, token, pid: process.pid }));

// never the real app: only the stand-in one below is ever started
const env = { ...process.env, LETTING_GO_HOME: home, NO_COLOR: '1', LETTING_GO_NO_START: '1' };
const lgih = (...args) =>
  new Promise((resolve) => execFile(process.execPath, [LGIH, ...args], { env, cwd: home, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: `${stdout}${stderr}` })));

// ---------------------------------------------------------------- lgih

console.log('lgih:');
let r = await lgih('status');
check(r.code === 0 && /Ann\s+On break/.test(r.out) && /Backend: Dan leads/.test(r.out), 'status shows everyone and the teams');
r = await lgih('tell', 'zed', 'hi');
check(r.code === 1 && /Nobody called “zed”/.test(r.out), `an unknown name is said plainly (${r.out.trim()})`);
r = await lgih('task', 'what does the README say', '--to', 'ann', '--wait', '--no-project');
check(r.code === 0 && /Read\(README.md\)/.test(r.out) && /Done\.\s+Ann: The README says hello\./.test(r.out), 'task --wait shows the work and ends with what they said');
r = await lgih('task', 'run the tests', '--to', 'bob', '--wait', '--json', '--no-project');
const waited = JSON.parse(r.out);
check(r.code === 2 && waited.state === 'needs-you' && waited.needs.approvals[0].agent === 'bob', `task --wait stops when they need you, exit code 2 (${r.code}, ${waited.state})`);
r = await lgih('approve', 'bob');
check(r.code === 0 && /Approved for Bob: run npm test/.test(r.out) && heard.some((h) => h.approved === 'bob'), 'approve reaches the office');
r = await lgih('answer', 'cat', '1=2', '2=use postgres');
check(heard.some((h) => h.answered === 'cat' && h.answers['1'] === '2' && h.answers['2'] === 'use postgres'), 'answer passes each question’s answer');
r = await lgih('pitch', 'instead', 'make', 'it', 'faster');
check(heard.some((h) => h.pitch === 'instead' && h.text === 'make it faster'), 'pitch instead passes what to do');
r = await lgih('tell', 'backend', 'ship', 'it');
check(/The team Backend has it/.test(r.out), 'a team is told by its name');
r = await lgih('nope');
check(r.code === 1 && /No command “nope”/.test(r.out), 'an unknown command is said plainly');

// a stale connection file: the office isn't open
const away = mkdtempSync(path.join(os.tmpdir(), 'lgih-away-'));
writeFileSync(path.join(away, 'remote.json'), JSON.stringify({ port: 1, token }));
const closed = await new Promise((resolve) => execFile(process.execPath, [LGIH, 'status'], { env: { ...env, LETTING_GO_HOME: away } }, (err, so, se) => resolve(`${so}${se}`)));
check(/The office isn’t running/.test(closed), 'with the app gone (and not to be started) it says the office isn’t running');

// starting the office: a stand-in app that comes up (hidden) as the real one does, and closes when asked
const starting = mkdtempSync(path.join(os.tmpdir(), 'lgih-start-'));
const fakeApp = path.join(starting, 'app.mjs');
writeFileSync(
  fakeApp,
  `import net from 'node:net'; import { writeFileSync } from 'node:fs';
const hidden = process.argv.includes('--hidden');
const s = net.createServer((sock) => { let b = ''; sock.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
  if (m.hello) { sock.write(JSON.stringify({ ok: true, value: { version: 'stand-in' } }) + '\\n'); continue; }
  if (m.method === 'quit') { sock.write(JSON.stringify({ id: m.id, ok: true, value: { closing: true } }) + '\\n'); setTimeout(() => process.exit(0), 100); continue; }
  sock.write(JSON.stringify({ id: m.id, ok: true, value: { agents: [], teams: [], approvals: [], pitch: null, queue: [], hidden } }) + '\\n'); } }); });
// it takes a moment to come up, like the real one
setTimeout(() => s.listen(0, '127.0.0.1', () => writeFileSync(process.env.LETTING_GO_HOME + '/remote.json', JSON.stringify({ port: s.address().port, token: 't' }))), 800);`,
);
const startEnv = { ...env, LETTING_GO_HOME: starting, LETTING_GO_APP: JSON.stringify({ command: process.execPath, args: [fakeApp] }) };
delete startEnv.LETTING_GO_NO_START;
const run = (args, e) => new Promise((resolve) => execFile(process.execPath, [LGIH, ...args], { env: e, timeout: 30_000 }, (err, so, se) => resolve({ code: err?.code ?? 0, out: `${so}${se}` })));
r = await run(['status', '--json'], startEnv);
check(/Starting the office in the background/.test(r.out) && /"hidden": true/.test(r.out), 'a command starts the office hidden when it isn’t running, then answers');
r = await run(['start'], startEnv);
check(/already running/.test(r.out), 'lgih start says when it’s already running');
r = await run(['quit'], startEnv);
check(/The office is closing/.test(r.out), 'lgih quit closes it');
await new Promise((res) => setTimeout(res, 500));
r = await run(['quit'], startEnv);
check(/isn’t running/.test(r.out), 'and then it isn’t running');

// ---------------------------------------------------------------- lgih mcp

console.log('lgih mcp:');
const mcp = spawn(process.execPath, [LGIH, 'mcp'], { env, cwd: home });
let mbuf = '';
const replies = new Map();
mcp.stdout.on('data', (d) => {
  mbuf += d;
  let i;
  while ((i = mbuf.indexOf('\n')) >= 0) {
    const m = JSON.parse(mbuf.slice(0, i));
    mbuf = mbuf.slice(i + 1);
    replies.get(m.id)?.(m);
  }
});
let mid = 0;
const rpc = (method, params) => new Promise((resolve) => {
  const id = ++mid;
  replies.set(id, resolve);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } });
check(init.result?.capabilities?.tools && init.result.serverInfo.name === 'letting-go', 'it introduces itself as an MCP server with tools');
const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
check(tools.join() === 'office_status,office_delegate,office_log,office_wait', `four tools, none to approve with (${tools.join(', ')})`);
const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
let t = await tool('office_delegate', { text: 'what does the README say', to: 'ann', wait: true });
check(!t.isError && /Ann is done\.[\s\S]*The README says hello\./.test(t.content[0].text), 'office_delegate with wait returns what they said');
t = await tool('office_log', { agent: 'zed' });
check(t.isError && /Nobody called/.test(t.content[0].text), 'a tool’s refusal comes back as an error result');
mcp.kill();

const inside = spawn(process.execPath, [LGIH, 'mcp'], { env: { ...env, LETTING_GO_AGENT: '1' } });
const listed = await new Promise((resolve) => {
  inside.stdout.once('data', () => {});
  let b = '';
  inside.stdout.on('data', (d) => {
    b += d;
    if (b.split('\n').length > 2) resolve(JSON.parse(b.split('\n')[1]).result.tools);
  });
  inside.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
});
check(listed.length === 0, 'an agent inside the office gets no tools');
inside.kill();

// ---------------------------------------------------------------- the console's panels and bar

console.log('console panels:');
const { peoplePanel, skillsPanel } = await import('../bin/lib/panels.mjs');
const { fit, visible } = await import('../bin/lib/screen.mjs');
check(visible(fit('\x1b[1mabcdefghij\x1b[0m', 6)) === 6 && visible('\x1b[32mok\x1b[0m') === 2, 'lines are cut to the width they show at, colours left out of the count');
const calls = [];
const staff = [agent('ann', 'Ann', { engineId: 'claude', skills: [] }), agent('bob', 'Bob', { engineId: 'claude', skills: ['s1'] })];
const fake = {
  call: async (method, params) => {
    calls.push([method, params]);
    if (method === 'skills') return { chosen: ['s1'], skills: [{ id: 's1', name: 'pdf', description: 'PDFs' }, { id: 's2', name: 'docx', description: 'Word' }, { id: 's3', name: 'xlsx', description: 'Sheets' }], error: null };
    if (method === 'hire') return { agent: 'eve', name: 'Eve' };
    return {};
  },
};
let shut = 0;
let skillsFor = null;
const ui = {
  office: fake,
  agents: () => staff,
  engines: [
    { id: 'claude', name: 'Claude Code', models: ['sonnet', 'opus'], labels: { opus: 'Opus' }, skills: true },
    { id: 'codex', name: 'Codex', models: ['gpt-5.5'], labels: {}, skills: false },
  ],
  print: () => {},
  refresh: () => {},
  close: () => shut++,
  talkTo: () => {},
  skills: (a) => (skillsFor = a),
};
const people = peoplePanel(ui);
check(people.height() === 5 && people.lines(100).some((l) => /Ann/.test(l)) && people.lines(100).some((l) => /hire someone/.test(l)), 'People lists everyone, and a row to hire');
people.key(undefined, { name: 'right' });
people.key(undefined, { name: 'right' });
check(!calls.some(([m]) => m === 'model') && people.lines(100).some((l) => /Opus/.test(l)), 'a model chosen shows at once and isn’t sent while keys are still being pressed');
await new Promise((r) => setTimeout(r, 900));
check(calls.filter(([m]) => m === 'model').length === 1 && calls.find(([m]) => m === 'model')[1].model === 'opus', 'then one change goes: the model the keys stopped on');
people.key(undefined, { name: 'x' });
check(!calls.some(([m]) => m === 'fire') && people.lines(100).some((l) => /x again lets Ann go/.test(l)), 'x asks first');
people.key(undefined, { name: 'x' });
check(calls.some(([m, p]) => m === 'fire' && p.agent === 'ann'), 'x again lets them go');
people.key(undefined, { name: 'down' });
people.key(undefined, { name: 'e' });
people.key(undefined, { name: 'escape' });
check(shut === 1 && calls.some(([m, p]) => m === 'engine' && p.agent === 'bob' && p.engine === 'codex'), 'e moves them to the next engine, and closing sends it straight away');
people.key(undefined, { name: 's' });
check(skillsFor?.id === 'bob', 's opens their skills');
const sk = skillsPanel(ui, staff[1]);
await new Promise((r) => setTimeout(r, 10));
check(sk.lines(100).some((l) => /\[x\] pdf/.test(l)) && sk.lines(100).some((l) => /\[ \] docx/.test(l)), 'Skills shows what’s installed, with what they have ticked');
for (const ch of 'xls') sk.key(ch, { name: ch });
check(sk.lines(100).filter((l) => /\[.\]/.test(l)).length === 1, 'typing filters the list (by name too)');
sk.key(' ', { name: 'space' });
sk.key(undefined, { name: 'return' });
check(calls.some(([m, p]) => m === 'skills.set' && p.skills.join() === 's1,s3') && shut === 2, 'space picks, Enter saves exactly what’s ticked');

server.close();
for (const c of clients) c.sock.destroy();
console.log(problems.length ? `\n${problems.length} wrong` : '\nAll good');
process.exit(problems.length ? 1 : 0);
