// The real office with real agents, end to end, on the cheapest model (Haiku,
// a few cents): two agents in a throwaway office, one asks the other for
// something only the other knows and writes it down. Checks that:
//   - the ask comes back with the answer in the same turn (no extra turns);
//   - both work on exactly the model picked for them;
//   - each has a command to pick their conversation up in a terminal;
//   - what it cost, next to the same job done in a plain `claude -p`.
// Nothing of the owner's office is touched (its own data, projects and lgih
// home). Build first (`npm run build`), then:
//   node scripts/agents-check.mjs
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MODEL = process.env.CHECK_MODEL || 'claude-haiku-5-5';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-agents-'));
const projects = path.join(tmp, 'projects');
const project = path.join(projects, 'demo');
mkdirSync(project, { recursive: true });
writeFileSync(path.join(project, 'README.md'), '# demo\n');
const git = (...a) => execFileSync('git', a, { cwd: project, stdio: 'ignore' });
git('init', '-q');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');

process.env.LETTING_GO_HOME = path.join(tmp, 'home');
process.env.LETTING_GO_PROJECTS = projects;
process.env.LETTING_GO_SHIM = path.join(tmp, 'lgih');
const { connect } = await import('../bin/lib/client.mjs');

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok || got === undefined ? '' : `\n        got: ${JSON.stringify(got)?.slice(0, 600)}`}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const app = spawn(electron, [ROOT, '--hidden', `--user-data-dir=${path.join(tmp, 'data')}`], { env, stdio: 'ignore' });

let office = null;
const until = Date.now() + 90_000;
while (!office && Date.now() < until) {
  await sleep(1000);
  try {
    const o = await connect();
    await o.call('status', {}, { timeoutMs: 3000 });
    office = o;
  } catch {
    // not up yet
  }
}
if (!office) {
  console.log('The office never answered.');
  app.kill();
  process.exit(1);
}
const call = (m, p = {}) => office.call(m, p, { timeoutMs: 60_000 });

const done = async () => {
  await call('quit', {}).catch(() => {});
  office.close();
  await sleep(2000);
  app.kill();
  rmSync(tmp, { recursive: true, force: true });
};

try {
  await call('autoapprove', { on: true });
  const ann = await call('hire', { model: MODEL });
  const bob = await call('hire', { model: MODEL });
  console.log(`  ..   hired ${ann.name} and ${bob.name} on ${MODEL}`);

  // Bob knows the word; Ann has to ask him for it
  await call('say', { to: bob.name, text: `For later: this project's codename is "pineapple". Colleagues may ask you for it. Reply with just: ok` });
  await waitFree(bob.name, 180_000);
  await call('say', {
    to: ann.name,
    project,
    text: `Ask ${bob.name} for the project's codename with the office's ask tool, then write just the codename to answer.txt in this project folder. Don't look for it anywhere else.`,
  });
  await waitFree(ann.name, 300_000, () => existsSync(path.join(project, 'answer.txt')));

  const file = path.join(project, 'answer.txt');
  check(existsSync(file) && /pineapple/i.test(readFileSync(file, 'utf8')), `${ann.name} wrote the codename ${bob.name} gave them`, existsSync(file) ? readFileSync(file, 'utf8') : 'no answer.txt');

  const log = (await call('log', { agent: ann.name, lines: 200 })).term;
  const asked = log.find((e) => e.k === 'tool' && /ask/i.test(e.name));
  check(!!asked, `${ann.name} used the ask tool`, log.filter((e) => e.k === 'tool').map((e) => e.name));
  check(!log.some((e) => e.k === 'tool' && e.name === 'ToolSearch'), 'the office tools were there without a tool search first', log.filter((e) => e.k === 'tool').map((e) => e.name));
  const got = log.find((e) => e.k === 'user' && e.from === bob.name);
  check(!!got && /pineapple/i.test(got.text), `the answer came back to ${ann.name} in the same step`, log.slice(-20));
  const tells = log.filter((e) => e.k === 'user' && /says: .*pineapple/i.test(e.text ?? ''));
  check(!tells.length, `no answer had to come as a separate message (no extra turn)`, tells);

  const s = await call('status');
  for (const name of [ann.name, bob.name]) {
    const a = s.agents.find((x) => x.name === name);
    check(a?.answeredBy && a.answeredBy.includes('haiku') && !a.wrongModel, `${name} worked on exactly ${MODEL}`, a && { answeredBy: a.answeredBy, wrongModel: a.wrongModel });
  }

  // the whole of both terminals, to read when something failed (CHECK_LOG=<file>)
  if (process.env.CHECK_LOG) {
    const both = [];
    for (const name of [ann.name, bob.name]) both.push(`===== ${name}`, ...(await call('log', { agent: name, lines: 500 })).term.map((e) => JSON.stringify(e)));
    writeFileSync(process.env.CHECK_LOG, both.join('\n'));
  }
  const resumes = await call('resume');
  check(resumes.length === 2 && resumes.every((r) => /claude --resume [0-9a-f-]{36} --model /.test(r.command)), 'each has a command to pick their conversation up', resumes);

  // what it cost, next to the same two conversations in a plain claude -p
  const tokens = Object.fromEntries(s.agents.map((a) => [a.name, a.tokens]));
  const plainBob = baseline('For later: this project\'s codename is "pineapple". Reply with just: ok');
  const plainAnn = baseline('This project\'s codename is "pineapple". Write just the codename to answer.txt in this folder.');
  const plain = plainBob + plainAnn;
  const office = tokens[ann.name] + tokens[bob.name];
  const share = (office - plain) / Math.max(1, plain);
  console.log(`\n  tokens (new input, cache writes and output; cache reads left out, as the plan counts them):`);
  console.log(`    in the office: ${ann.name} ${tokens[ann.name]}, ${bob.name} ${tokens[bob.name]}: ${office}`);
  console.log(`    the same two conversations in a plain claude -p (the codename told directly): ${plainAnn} + ${plainBob} = ${plain}`);
  console.log(`    the office's own share: ${office - plain} (${Math.round(share * 100)}%)\n`);
  const BUDGET = Number(process.env.CHECK_BUDGET) || 0.25;
  check(share <= BUDGET, `the office costs at most ${Math.round(BUDGET * 100)}% more than plain conversations`, Math.round(share * 100));
} catch (e) {
  check(false, 'the run finished', e.message);
} finally {
  await done();
}
console.log(failed ? `${failed} failed` : 'All good');
process.exit(failed ? 1 : 0);

/** Until someone is free again (or `also` says it's done), or give up. */
async function waitFree(name, ms, also = () => false) {
  const end = Date.now() + ms;
  let busy = false;
  while (Date.now() < end) {
    await sleep(2000);
    const a = (await call('status')).agents.find((x) => x.name === name);
    if (!a) continue;
    if (a.turn > 0 || /thinking|reading|writing|running|talking/.test(a.activity)) busy = true;
    // a quick turn can be over before the first look: after a while, not busy is free
    const free = !a.turn && !/thinking|reading|writing|running|talking/.test(a.activity);
    if ((free && (busy || Date.now() > end - ms + 15_000)) || also()) {
      await sleep(3000);
      return;
    }
  }
  throw new Error(`${name} was still busy after ${ms / 1000}s`);
}

/** The same job in a plain Claude Code, in a copy of the project: its tokens, counted the same way. */
function baseline(prompt) {
  const dir = mkdtempSync(path.join(tmp, 'plain-'));
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  const out = execFileSync(process.env.CLAUDE_BIN || 'claude', ['-p', prompt, '--model', MODEL, '--output-format', 'json', '--permission-mode', 'acceptEdits'], { cwd: dir, encoding: 'utf8' });
  const r = JSON.parse(out);
  const u = r.usage ?? {};
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
}
