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
// the settings pages as the office describes them (src/settingsdesk.ts), small: Codex isn't signed in until engines.signin
office.settings = {
  approvals: 'auto',
  contextCap: 160,
  engines: [{ id: 'claude-code', name: 'Claude Code', line: 'Claude Code · your Claude plan · 4 models' }],
  keys: {},
};
const pageNow = (page = 'main') => {
  const st = office.settings;
  if (page.startsWith('engine:')) {
    const e = st.engines.find((x) => `engine:${x.id}` === page);
    if (!e) throw new Error('That engine isn’t there any more.');
    return {
      page,
      title: e.name,
      rows: [
        { kind: 'line', label: e.line, tone: 'dim' },
        { kind: 'text', key: 'name', label: 'Name', value: e.name },
        ...(e.keyed ? [{ kind: 'text', key: 'key', label: 'API key', value: '', secret: true, placeholder: st.keys[e.id] ? `saved (ends ${st.keys[e.id].slice(-4)})` : 'paste your API key' }] : []),
        { kind: 'action', key: 'signin', label: 'Sign in' },
        { kind: 'action', key: 'test', label: 'Test it' },
        ...(e.id === 'claude-code' ? [] : [{ kind: 'action', key: 'remove', label: 'Remove this engine', confirm: `Enter again removes ${e.name}.` }]),
      ],
    };
  }
  return {
    page: 'main',
    title: 'Settings',
    rows: [
      { kind: 'head', label: 'AI engines' },
      ...st.engines.map((e) => ({ kind: 'open', key: `engine:${e.id}`, page: `engine:${e.id}`, label: e.line })),
      { kind: 'action', key: 'quick:codex', label: st.engines.some((e) => e.id === 'codex') ? '↻ GPT (Codex): bring its models up to date' : '+ GPT (Codex)' },
      { kind: 'action', key: 'quick:antigravity', label: '+ Gemini (Antigravity)' },
      { kind: 'pick', key: 'add', label: 'Add', action: 'add', options: [['account:claude', 'another Claude account (its own login)'], ['key:codex', 'Codex on an OpenAI API key']] },
      { kind: 'head', label: 'Approvals' },
      { kind: 'choice', key: 'approvals', label: 'Approvals', value: st.approvals, risky: 'full', options: [['auto', 'auto mode'], ['ask', 'ask me first'], ['full', 'full access']] },
      { kind: 'head', label: 'Pace & usage' },
      { kind: 'number', key: 'contextCap', label: 'Fresh conversation past', value: st.contextCap, min: 20, max: 500, step: 10, unit: 'thousand tokens' },
    ],
  };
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
  hire: (p) => {
    heard.push({ hired: p });
    const name = ['Eve', 'Fay', 'Gus', 'Hal'].find((x) => !office.agents.some((a) => a.name === x)) ?? 'Ivy';
    office.agents.push(agent(name.toLowerCase(), name));
    emit('agents', office.agents);
    return { agent: name.toLowerCase(), name };
  },
  engines: () => [
    { id: 'claude', name: 'Claude Code', harness: 'Claude Code', default: true, account: 'me@example.com', models: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'], labels: { 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5' }, skills: true },
    { id: 'codex', name: 'Codex', harness: 'Codex', default: false, models: ['gpt-5.5', 'gpt-5.5-mini'], labels: {}, skills: false },
  ],
  settings: ({ page }) => pageNow(page),
  'settings.set': ({ page, key, value }) => {
    heard.push({ setting: key, value, page });
    const st = office.settings;
    if (page?.startsWith('engine:')) {
      const e = st.engines.find((x) => `engine:${x.id}` === page);
      if (key === 'key') st.keys[e.id] = value;
      else e[key] = value;
    } else st[key] = value;
    return pageNow(page);
  },
  'settings.act': ({ page = 'main', key, value }) => {
    heard.push({ act: key, value, page });
    const st = office.settings;
    if (key.startsWith('quick:')) {
      const r = METHODS['engines.add']({ runner: key.slice(6) });
      if (!r.ok) return { ok: false, text: `${r.text}${r.why === 'signin' ? ' Press s to sign in.' : ''}`, signIn: r.why === 'signin' ? key : null, view: pageNow(page) };
      return { ok: true, text: `✓ GPT (Codex) ${r.added ? 'is added' : 'is up to date'}: ${r.models.join(', ')}`, signIn: null, view: pageNow(page) };
    }
    if (key === 'add') {
      const id = `e${st.engines.length}`;
      const name = value === 'account:claude' ? 'Claude Code (account 2)' : 'Codex (API key)';
      st.engines.push({ id, name, line: `${name} · ${value === 'account:claude' ? 'another Claude account' : 'an API key'}`, keyed: value === 'key:codex' });
      return { ok: true, text: `✓ ${name} is added. Next: Sign in.`, signIn: null, view: pageNow(`engine:${id}`) };
    }
    if (key === 'remove') {
      st.engines = st.engines.filter((e) => `engine:${e.id}` !== page);
      return { ok: true, text: '✓ Removed.', signIn: null, view: pageNow('main') };
    }
    if (key === 'signin') {
      // prints the page to open, then waits for the browser until cancelled (or a while)
      later(100, () => emit('signin', { engine: page.slice(7), line: 'If your browser did not open, navigate to this URL to authenticate:' }));
      later(150, () => emit('signin', { engine: page.slice(7), line: 'https://auth.example.com/oauth/authorize?state=xyz' }));
      return new Promise((resolve) => {
        const done = (ok) => resolve({ ok, text: ok ? '✓ Signed in as me@example.com.' : 'Signing in is cancelled.', signIn: null, view: pageNow(page) });
        office.cancelSignIn = () => done(false);
        later(8000, () => done(true));
      });
    }
    return { ok: true, text: '✓ OK: hello', signIn: null, view: pageNow(page) };
  },
  'engines.add': ({ runner }) => {
    heard.push({ add: runner });
    if (runner === 'codex' && !office.signedIn) return { ok: false, why: 'signin', text: 'Codex isn’t signed in.' };
    if (runner === 'antigravity') return { ok: false, why: 'missing', text: 'Antigravity isn’t installed on this computer.' };
    const had = office.settings.engines.some((e) => e.id === 'codex');
    if (!had) office.settings.engines.push({ id: 'codex', name: 'Codex', line: 'Codex · your ChatGPT plan · 2 models' });
    return { ok: true, added: !had, engine: 'Codex', models: ['GPT-5.5', 'GPT-5.5 mini'] };
  },
  'signin.cancel': () => {
    heard.push({ cancelled: true });
    office.cancelSignIn?.();
    return { cancelled: true };
  },
  'engines.signin': ({ runner }) => {
    heard.push({ signin: runner });
    office.signedIn = true;
    return { ok: true };
  },
  'team.create': ({ name, manager, workers }) => {
    heard.push({ team: name, manager, workers });
    office.teams = [...office.teams, { id: `t${office.teams.length + 1}`, name, manager, workers, task: null }];
    for (const who of [manager, ...workers]) Object.assign(office.agents.find((a) => a.name === who) ?? {}, { team: name });
    emit('agents', office.agents);
    emit('teams', office.teams);
    return { team: name, manager, workers };
  },
  'team.delete': ({ team, people }) => {
    const t = office.teams.find((x) => x.name.toLowerCase() === String(team).toLowerCase());
    if (!t) throw new Error(`No team called “${team}”.`);
    heard.push({ deleted: t.name, people });
    const names = [t.manager, ...t.workers];
    office.teams = office.teams.filter((x) => x !== t);
    if (people) office.agents = office.agents.filter((a) => !names.includes(a.name));
    else for (const a of office.agents) if (a.team === t.name) a.team = null;
    emit('agents', office.agents);
    emit('teams', office.teams);
    return { team: t.name, stayed: people ? [] : names, left: people ? names.map((name) => ({ name, command: `claude --resume ${name}` })) : [] };
  },
  'engines.refresh': () => ({ ok: true, added: ['Opus 5.6'], text: '✓ Claude’s models are up to date, new: Opus 5.6.' }),
  resume: () => [],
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
      // an answer may take a while (a sign-in waits for the browser): the next request doesn't wait for it
      Promise.resolve()
        .then(() => METHODS[msg.method](msg.params ?? {}))
        .then(
          (value) => sock.write(`${JSON.stringify({ id: msg.id, ok: true, value })}\n`),
          (e) => sock.write(`${JSON.stringify({ id: msg.id, ok: false, value: e.message })}\n`),
        );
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

// ---------------------------------------------------------------- the teams' tiles and the new-team panel

console.log('teams:');
const { createBand } = await import('../bin/lib/tiles.mjs');
let current = null;
const band = createBand({
  current: () => current,
  tiles: () => [
    { key: null, title: 'Office', lines: ['Ann ● Read README.md', 'Bob says hi'], status: '● 2 working' },
    { key: 'Backend', title: 'Backend', lines: ['Dan ● Edit api.ts'], status: '1 free', needs: true },
    { key: 'new' },
  ],
  left: () => ['Letting Go Is Hard', '▸ Office', 'click a tile', ''],
});
const rows = band.lines(120);
check(rows.length === 4 && rows.every((r) => visible(r) <= 120), 'the band is four rows, never wider than the window');
check(/Office/.test(rows[0]) && /Backend/.test(rows[0]) && /new team/.test(rows[1]) && /Ann ● Read/.test(rows[1]) && /Dan ● Edit/.test(rows[1]), 'a tile each: the office, each team with its last lines, and + new team last');
const col = (row, text) => visible(row.slice(0, row.indexOf(text))) + 1;
check(band.hit(col(rows[0], 'Backend'), 2) === 'Backend' && band.hit(col(rows[1], 'new team'), 3) === 'new' && band.hit(col(rows[0], 'Office'), 1) === null, 'a click lands on the tile under it');
check(band.hit(2, 2) === undefined && band.hit(col(rows[0], 'Backend'), 5) === undefined, 'a click beside or below the tiles is nobody’s');
const cross = col(rows[0], '×');
check(band.closeAt(cross, 1) === 'Backend' && band.closeAt(cross, 2) === undefined && band.closeAt(col(rows[0], 'Backend'), 1) === undefined && rows[0].split('×').length === 2, 'a team’s tile has a × in its corner that deletes it; the office’s has none');
current = 'Backend';
check(/┏━ (\x1b\[[\d;]*m)*Backend/.test(band.lines(120)[0]) && !/┏/.test(band.lines(120)[0].slice(0, band.lines(120)[0].indexOf('Office'))), 'the one being shown stands out (a heavy border)');
const narrow = band.lines(64);
check(narrow.every((r) => visible(r) <= 64) && narrow.some((r) => /new team/.test(r)), 'on a narrow window fewer tiles fit, and + new team is still there');

const { newTeamPanel } = await import('../bin/lib/panels.mjs');
const made = [];
const teamUi = {
  ...ui,
  teams: () => [{ name: 'Alpha' }],
  agents: () => [agent('ann', 'Ann', { engineId: 'claude' }), agent('bob', 'Bob', { activity: 'thinking', engineId: 'claude' }), agent('cat', 'Cat', { team: 'Alpha', engineId: 'claude' })],
  office: {
    call: async (method, params) => {
      made.push([method, params]);
      if (method === 'hire') return { agent: `h${made.length}`, name: `New${made.length}` };
      if (method === 'team.create') return { team: params.name, manager: params.manager, workers: params.workers };
      return {};
    },
  },
  print: () => {},
  close: () => {},
  view: (name) => made.push(['view', name]),
  engines: [
    { id: 'claude', name: 'Claude Code', models: ['claude-opus-5-5'], labels: { 'claude-opus-5-5': 'Opus 5.5' }, default: true },
    { id: 'codex', name: 'Codex', models: ['gpt-5.5'], labels: {} },
  ],
};
const nt = newTeamPanel(teamUi);
check(nt.lines(120).some((l) => /Name\s+Bravo/.test(l)), 'a new team is offered the first name not taken (Alpha is)');
for (const ch of 'Web') nt.key(ch, { name: ch.toLowerCase() });
check(nt.lines(120).some((l) => /Name\s+Web/.test(l)), 'typing replaces the suggested name');
check(nt.lines(120).filter((l) => /Lead|Worker \d/.test(l)).length === 3, 'it starts as three seats: a lead and two workers');
nt.key(undefined, { name: 'down' });
nt.key(undefined, { name: 'right' });
nt.key(undefined, { name: 'down' });
nt.key('e', { name: 'e' });
nt.key(undefined, { name: 'right' });
nt.key(undefined, { name: 'down' });
nt.key('+', { name: undefined });
let rowsNow = nt.lines(140);
check(rowsNow.some((l) => /Lead\s+Claude Code\s+Opus 5\.5/.test(l)) && rowsNow.some((l) => /Worker 1\s+Codex\s+gpt-5\.5/.test(l)), 'each seat has its own engine and model: an Opus lead, a GPT worker');
check(rowsNow.filter((l) => /Worker \d/.test(l)).length === 3 && rowsNow.some((l) => /Ann \(free\)/.test(l)), '+ adds a seat like the one before; a free person on that engine and model takes one');
nt.key(undefined, { name: 'return' });
await new Promise((r) => setTimeout(r, 20));
const hires = made.filter(([m]) => m === 'hire').map(([, p]) => `${p.engine}/${p.model ?? ''}`);
const created = made.find(([m]) => m === 'team.create')?.[1];
check(hires.join(' ') === 'claude/claude-opus-5-5 codex/gpt-5.5 claude/', 'Enter hires each missing seat on its own engine and model', hires);
check(created?.name === 'Web' && created.workers.length === 3 && created.workers.includes('Ann') && created.manager !== 'Ann', 'then makes the team: the Opus hire leads, Ann has her seat');
check(made.at(-1)?.[0] === 'view' && made.at(-1)[1] === 'Web', 'and the console switches to the new team’s terminal');
const two = newTeamPanel(teamUi);
two.key(undefined, { name: 'down' });
two.key('x', { name: 'x' });
two.key('x', { name: 'x' });
check(two.lines(120).filter((l) => /Lead|Worker \d/.test(l)).length === 2, 'x takes a seat away, down to a lead and one more');

{
  const { settingsPanel } = await import('../bin/lib/panels.mjs');
  let reloaded = 0;
  const setUi = {
    ...ui,
    office: { call: async (m, p) => METHODS[m](p ?? {}) },
    print: () => {},
    close: () => {},
    refresh: () => {},
    reload: async () => void reloaded++,
  };
  const sp = settingsPanel(setUi);
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const shown = () => sp.lines(150).join('\n');
  const press = (name, str) => sp.key(str, { name });
  await wait();
  check(/AI engines/.test(shown()) && /Claude Code · your Claude plan/.test(shown()) && /\+ GPT \(Codex\)/.test(shown()) && /Approvals/.test(shown()) && /Fresh conversation past/.test(shown()), 'Settings (F6) shows the pages the office describes: engines, + GPT, approvals, pace…');
  check(/› +Claude Code · your Claude plan/.test(shown()), 'it starts on the first thing that can be chosen');
  press('down');
  press('return');
  await wait();
  check(/isn’t signed in/.test(shown()) && /s sign in/.test(shown()), 'a quick add that needs signing in says so, and s signs in');
  press(undefined, 's');
  await wait();
  check(heard.some((h) => h.signin === 'codex') && /✓ GPT \(Codex\) is added: GPT-5\.5/.test(shown()) && /Codex · your ChatGPT plan/.test(shown()) && reloaded > 0, 'once signed in it adds Codex, and the console’s engines are loaded again');
  // Add ‹ another Claude account › opens its page
  while (!/› +\+ Add/.test(shown())) press('down');
  check(/‹ another Claude account \(its own login\) ›/.test(shown()), '+ Add offers another account first');
  press('return');
  await wait();
  check(/Settings › Claude Code \(account 2\)/.test(shown()) && /Next: Sign in/.test(shown()) && /Sign in/.test(shown()), 'adding another account opens its page, saying what’s next');
  press('escape');
  await wait();
  check(/^Settings/.test(shown()) && /Claude Code \(account 2\)/.test(shown()), 'Esc goes back to the main page, with the new account on it');
  // an engine on a key: the key typed is never shown
  while (!/› +\+ Add/.test(shown())) press('down');
  press('right');
  press('return');
  await wait();
  while (!/› +API key/.test(shown())) press('down');
  press('return');
  for (const ch of 'sk-secret-1234') sp.key(ch, { name: ch });
  check(!shown().includes('sk-secret') && /••••/.test(shown()), 'a key being typed shows as dots');
  press('return');
  await wait();
  const keyedId = office.settings.engines.find((e) => e.name === 'Codex (API key)')?.id;
  check(office.settings.keys[keyedId] === 'sk-secret-1234' && !shown().includes('sk-secret') && /saved \(ends 1234\)/.test(shown()), 'it’s kept, and only its last four show');
  while (!/› +Remove this engine/.test(shown())) press('down');
  press('return');
  check(/Enter again removes/.test(shown()) && office.settings.engines.some((e) => e.id === keyedId), 'Remove asks for a second Enter');
  press('return');
  await wait();
  check(!office.settings.engines.some((e) => e.id === keyedId) && /^Settings\s/.test(shown()), 'and then removes it, back on the main page');
  // choices and numbers
  while (!/› +Approvals/.test(shown())) press('down');
  press('right');
  check(/Approvals\s+‹ ask me first › •/.test(shown()), '←→ steps a choice, marked until it’s kept');
  await wait(800);
  check(heard.some((h) => h.setting === 'approvals' && h.value === 'ask'), 'kept once the keys stop');
  press('right');
  await wait(800);
  check(!heard.some((h) => h.setting === 'approvals' && h.value === 'full') && /Enter keeps it/.test(shown()), 'full access waits for Enter');
  press('return');
  await wait();
  check(heard.some((h) => h.setting === 'approvals' && h.value === 'full'), 'and Enter keeps it');
  press('down');
  press('right');
  await wait(800);
  check(heard.some((h) => h.setting === 'contextCap' && h.value === 170), '←→ steps a number by its step');
  sp.key('2', { name: '2' });
  sp.key('5', { name: '5' });
  sp.key('0', { name: '0' });
  press('return');
  await wait();
  check(heard.some((h) => h.setting === 'contextCap' && h.value === 250), 'typing digits sets it straight away');
  office.settings = { approvals: 'auto', contextCap: 160, engines: [office.settings.engines[0]], keys: {} };
  office.signedIn = false;
}

{
  const { seatOf } = await import('../bin/lib/commands.mjs');
  const engines = METHODS.engines();
  const seat = (x) => { try { return JSON.stringify(seatOf(engines, x)); } catch (e) { return e.message; } };
  check(seat('opus') === '{"engine":"claude","model":"claude-opus-5-5"}' && seat('sonnet') === '{"engine":"claude","model":"claude-sonnet-5-5"}', '--seats: "opus" is the newest Opus, "sonnet" Sonnet');
  check(seat('codex/gpt-5.5') === '{"engine":"codex","model":"gpt-5.5"}' && seat('gpt-5.5-mini') === '{"engine":"codex","model":"gpt-5.5-mini"}' && seat('codex') === '{"engine":"codex"}', 'an engine and model, a model only another engine has, or an engine on its default');
  check(/No model “gemini”/.test(seat('gemini')) && /No engine called “agy”/.test(seat('agy/x')), 'what isn’t there is said plainly');
  const before = heard.length;
  const r = await lgih('team', 'new', 'Mixed', '--seats', 'opus,sonnet,codex/gpt-5.5');
  const hiredNow = heard.slice(before).filter((h) => h.hired).map((h) => `${h.hired.engine}/${h.hired.model ?? ''}`);
  check(r.code === 0 && hiredNow.join(' ') === 'claude/claude-opus-5-5 claude/claude-sonnet-5-5 codex/gpt-5.5' && heard.some((h) => h.team === 'Mixed' && h.workers.length === 2), 'lgih team new Mixed --seats opus,sonnet,codex/gpt-5.5 hires each on its model and makes the team');
  office.teams = office.teams.filter((x) => x.name !== 'Mixed');
  for (const a of office.agents) if (a.team === 'Mixed') a.team = null;
  office.agents.push(agent('zoe', 'Zoe', { team: 'Tmp' }), agent('yan', 'Yan', { team: 'Tmp' }));
  office.teams = [...office.teams, { id: 'tmp', name: 'Tmp', manager: 'Zoe', workers: ['Yan'], task: null }];
  const { deleteTeamPanel } = await import('../bin/lib/panels.mjs');
  const said = [];
  const delUi = { ...teamUi, agents: () => office.agents, teams: () => office.teams, print: (t) => said.push(t), leave: (x) => void said.push(`left ${x}`), office: { call: async (m, p) => METHODS[m](p) } };
  const beforeDel = heard.length;
  const esc = deleteTeamPanel(delUi, 'Tmp');
  check(/Delete .*Tmp/.test(esc.lines(120)[0]) && /›.*keep its people/.test(esc.lines(120)[2]), 'the delete panel names the team, and starts on keeping its people');
  esc.key(undefined, { name: 'escape' });
  check(heard.length === beforeDel && office.teams.some((x) => x.name === 'Tmp'), 'Esc leaves it as it is');
  deleteTeamPanel(delUi, 'Tmp').key(undefined, { name: 'return' });
  await new Promise((r) => setTimeout(r, 20));
  check(!office.teams.some((x) => x.name === 'Tmp') && office.agents.some((a) => a.name === 'Zoe') && said[0] === 'left Tmp' && /Tmp.* is deleted/.test(said[1]), 'Enter deletes it, back on the office’s terminal, and its people stay');
  office.teams = [...office.teams, { id: 'tmp', name: 'Tmp', manager: 'Zoe', workers: ['Yan'], task: null }];
  const del = await lgih('team', 'delete', '--people', 'tmp');
  check(del.code === 0 && heard.at(-1).people === true && !office.agents.some((a) => a.name === 'Zoe') && /claude --resume Zoe/.test(del.out), 'lgih team delete --people lets them go too, and says how to resume each');
  const fresh = await lgih('engines', 'refresh');
  check(fresh.code === 0 && /new: Opus 5\.6/.test(fresh.out), 'lgih engines refresh says which Claude models are new');
  const listed = await lgih('engines');
  check(/Claude Code \(new hires\) me@example\.com/.test(listed.out), 'lgih engines shows the email each engine is signed in with');
  const beforeAdd = heard.length;
  const add = await lgih('engines', 'add', 'gpt');
  check(add.code === 0 && heard.slice(beforeAdd).filter((h) => h.add === 'codex').length === 2 && /Codex is added: GPT-5\.5, GPT-5\.5 mini/.test(add.out), 'lgih engines add gpt signs in when it has to, then adds Codex with its models');
  const bad = await lgih('engines', 'add', 'gemini');
  check(bad.code !== 0 && /isn’t installed/.test(bad.out), 'lgih engines add gemini says what’s missing');
  office.settings.engines = office.settings.engines.filter((e) => e.id !== 'codex');
  office.signedIn = false;
}

// ---------------------------------------------------------------- lgih brought up to date by the office it starts

{
  console.log('lgih updated while it starts the office:');
  const { cpSync, readFileSync: read } = await import('node:fs');
  const home2 = mkdtempSync(path.join(os.tmpdir(), 'lgih-update-'));
  const bin = path.join(home2, 'bin');
  const BIN = path.dirname(LGIH);
  // the lgih installed before: this one, at an older version
  cpSync(BIN, bin, { recursive: true });
  writeFileSync(path.join(bin, 'version.json'), JSON.stringify({ version: '0.0.1' }));
  // the app it starts puts a newer lgih in its place (one that says so in its status), then answers
  const newer = path.join(home2, 'newer');
  cpSync(BIN, newer, { recursive: true });
  writeFileSync(path.join(newer, 'lib', 'render.mjs'), `${read(path.join(BIN, 'lib', 'render.mjs'), 'utf8')}\nexport const NEWER = 'the newer lgih';\n`);
  writeFileSync(path.join(newer, 'lib', 'commands.mjs'), read(path.join(BIN, 'lib', 'commands.mjs'), 'utf8').replace("import { c, needsYou,", "import { NEWER, c, needsYou,").replace('return out(flags, s, statusTable(s));', 'return out(flags, s, `${NEWER}\\n${statusTable(s)}`);'));
  writeFileSync(path.join(newer, 'version.json'), JSON.stringify({ version: '0.0.2' }));
  const fakeApp = path.join(home2, 'app.mjs');
  writeFileSync(fakeApp, `import { cpSync, writeFileSync } from 'node:fs';
cpSync(${JSON.stringify(newer)}, ${JSON.stringify(bin)}, { recursive: true });
writeFileSync(${JSON.stringify(path.join(home2, 'remote.json'))}, JSON.stringify({ port: ${server.address().port}, token: ${JSON.stringify(token)}, pid: process.pid }));
`);
  const r = await new Promise((resolve) =>
    execFile(process.execPath, [path.join(bin, 'lgih.mjs'), 'status'], { env: { ...env, LETTING_GO_HOME: home2, LETTING_GO_NO_START: '', LETTING_GO_APP: JSON.stringify({ command: process.execPath, args: [fakeApp] }) }, cwd: home2, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, out: `${stdout}${stderr}` }),
    ),
  );
  check(r.code === 0 && !/SyntaxError|does not provide/.test(r.out), 'it doesn’t mix its old files with the new ones');
  check(/the newer lgih/.test(r.out) && /Ann/.test(r.out), 'it carries on as the newer lgih, and does what it was asked');
}

// ---------------------------------------------------------------- the console in a real terminal (tmux), clicked

const hasTmux = await new Promise((r) => execFile('tmux', ['-V'], (err) => r(!err)));
if (!hasTmux) console.log('the console in a terminal: skipped (no tmux)');
else {
  console.log('the console in a terminal:');
  const S = `lgihcheck${process.pid}`;
  const tmux = (...args) => new Promise((r) => execFile('tmux', args, { env }, (err, out) => r(String(out ?? ''))));
  const screen = async () => (await tmux('capture-pane', '-p', '-t', S)).split('\n');
  const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
  /** Click where some text shows in the band (the first four rows). */
  const click = async (text) => {
    const rows = await screen();
    const y = rows.slice(0, 4).findIndex((l) => l.includes(text));
    if (y < 0) return false;
    const x = [...rows[y].slice(0, rows[y].indexOf(text))].length + 1;
    await tmux('send-keys', '-t', S, '-l', `\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
    return true;
  };
  await tmux('new-session', '-d', '-s', S, '-x', '140', '-y', '40', `env LETTING_GO_HOME=${home} LETTING_GO_NO_START=1 NO_COLOR=1 ${process.execPath} ${LGIH}`);
  try {
    await settle(2500);
    let rows = await screen();
    check(/Office/.test(rows[0]) && /Backend/.test(rows[0]) && rows.slice(0, 4).some((l) => /\+ new team/.test(l)), 'the band shows a tile for the office, each team, and + new team');
    check(/▸ Office/.test(rows.slice(0, 4).join('\n')) && /┏━ Office/.test(rows[0]), 'it starts on the whole office, its tile standing out');
    check(await click('Backend'), 'the Backend tile is there to click');
    await settle();
    rows = await screen();
    check(/▸ Backend/.test(rows.slice(0, 4).join('\n')) && /┏━ Backend/.test(rows[0]), 'clicking it switches to the Backend terminal');
    check(rows.some((l) => /── Backend: Dan leads/.test(l)) && rows.some((l) => /Dan\s+earlier/.test(l)), 'which shows what the team said lately');
    check(!rows.join('\n').includes('<0;'), 'the click doesn’t end up typed into the line');
    const modes = await tmux('display-message', '-p', '-t', S, '#{mouse_standard_flag}#{mouse_sgr_flag}');
    check(modes.trim() === '11', 'the console asked the terminal for clicks (SGR mouse reports)');
    await tmux('send-keys', '-t', S, '-l', '\x1b[<64;10;10M');
    await settle(300);
    const wheel = await tmux('display-message', '-p', '-t', S, '#{mouse_standard_flag}');
    await tmux('send-keys', '-t', S, 'Left');
    await settle(300);
    const back = await tmux('display-message', '-p', '-t', S, '#{mouse_standard_flag}');
    check(wheel.trim() === '0' && back.trim() === '1', 'the wheel gives the mouse back so the terminal can scroll, and a key takes it again');
    await tmux('send-keys', '-t', S, '-l', 'hello team');
    await tmux('send-keys', '-t', S, 'Enter');
    await settle();
    check(heard.some((h) => h.to === 'Backend' && h.text === 'hello team'), 'what’s typed there goes to the team');
    await tmux('send-keys', '-t', S, 'F5');
    await settle();
    rows = await screen();
    check(rows.some((l) => /New team/.test(l)) && rows.some((l) => /Name\s+Alpha/.test(l)), 'F5 opens the new-team panel, with a name ready');
    await tmux('send-keys', '-t', S, 'Enter');
    await settle(1500);
    rows = await screen();
    const t = heard.find((h) => h.team === 'Alpha');
    check(t && t.workers.length === 2, 'Enter makes a team of three (free people first, then new hires)');
    check(/Alpha/.test(rows[0]) && /▸ Alpha/.test(rows.slice(0, 4).join('\n')), 'its tile appears, and the console is on its terminal');
    await tmux('send-keys', '-t', S, 'M-1');
    await settle();
    rows = await screen();
    check(/▸ Office/.test(rows.slice(0, 4).join('\n')), 'alt+1 goes back to the whole office');
    check(await click('new team'), 'the + new team tile is there to click');
    await settle();
    rows = await screen();
    check(rows.some((l) => /New team/.test(l)) && rows.some((l) => /Name\s+Bravo/.test(l)), 'clicking it opens the panel too, with the next name');
    await tmux('send-keys', '-t', S, 'Escape');
    await settle(300);
    await tmux('send-keys', '-t', S, 'F6');
    await settle();
    rows = await screen();
    check(rows.some((l) => /Settings/.test(l)) && rows.some((l) => /\+ GPT \(Codex\)/.test(l)) && rows.some((l) => /AI engines/.test(l)), 'F6 opens Settings in the console');
    await tmux('send-keys', '-t', S, 'Escape');
    await settle(300);
    await tmux('send-keys', '-t', S, '-l', '/settings');
    await tmux('send-keys', '-t', S, 'Enter');
    await settle();
    rows = await screen();
    check(rows.some((l) => /\+ Gemini \(Antigravity\)/.test(l)), '/settings opens it too');
    // an engine's Sign in: what it prints shows, and Esc cancels it
    await tmux('send-keys', '-t', S, 'Enter');
    await settle();
    for (let i = 0; i < 10 && !(await screen()).some((l) => /›\s+Sign in/.test(l)); i++) {
      await tmux('send-keys', '-t', S, 'Down');
      await settle(150);
    }
    await tmux('send-keys', '-t', S, 'Enter');
    await settle(200);
    await tmux('send-keys', '-t', S, 'Enter');
    await settle(800);
    rows = await screen();
    check(rows.some((l) => /https:\/\/auth\.example\.com\/oauth\/authorize\?state=xyz/.test(l)) && rows.some((l) => /esc cancel signing in/.test(l)), 'signing in shows the page to open, and that Esc cancels');
    await tmux('send-keys', '-t', S, 'Escape');
    await settle(800);
    rows = await screen();
    check(heard.some((h) => h.cancelled) && rows.some((l) => /Signing in is cancelled/.test(l)), 'Esc cancels a sign-in that’s waiting');
    await tmux('send-keys', '-t', S, 'Escape');
    await settle(500);
    await tmux('send-keys', '-t', S, 'Escape');
    await settle(300);
    // CHECK_PEEK=<file>: what the console looked like, for a person to look at
    if (process.env.CHECK_PEEK) writeFileSync(process.env.CHECK_PEEK, (await screen()).join('\n'));
  } finally {
    await tmux('kill-session', '-t', S);
  }
}

server.close();
for (const c of clients) c.sock.destroy();
console.log(problems.length ? `\n${problems.length} wrong` : '\nAll good');
process.exit(problems.length ? 1 : 0);
