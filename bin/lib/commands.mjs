// What lgih can do, shared by the one-off commands (lgih.mjs) and the console
// (console.mjs): each command, given the office, its words and its --flags,
// does its thing and prints what happened.
import os from 'node:os';
import path from 'node:path';
import { Said } from './client.mjs';
import { c, needsYou, pitchText, resumeLines, statusTable, termLine, who } from './render.mjs';
import { follow } from './watch.mjs';
import { lastWords, startWait } from './wait.mjs';

export const HELP = `${c.bold('lgih')}: your Letting Go Is Hard office, from the terminal (it starts the office in the background when it isn't running).

  lgih                             the office in your terminal: everyone's work streams past,
                                   @name talks to them, /help for the rest

${c.bold('See')}
  lgih status                      who's doing what, and what's waiting for you
  lgih watch [<agent|team>...]     everyone's work as it happens (--quiet: less chatter)
  lgih log <agent> [-n 40] [-f]    their terminal (-f: and follow it)

${c.bold('Give work')}
  lgih tell <agent|team> <message>     say something to someone, or to a team
  lgih task <message> [--to <agent|team>] [--new [--engine <e>] [--model <m>]]
                                   a job: for someone, a team, or someone new
      --wait [--timeout <min>]     stay till it's done, showing the work, and say what came of it
                                   (exit code 0 done, 2 waiting for you, 3 still working)
  lgih hire [--engine <e>] [--model <m>] [--task <message>]
  lgih team new <name> --manager <agent> --workers <a,b> [--task <message>]
  lgih team new <name> --seats opus,sonnet,codex/gpt-5.5   someone new for each seat, on that model (the first leads)
  lgih team delete <name> [--people]   its people stay, on their own again (--people: they go too)
  lgih team join <agent> <team>   lgih team leave <agent>

${c.bold('Decide')}
  lgih approve|deny [<agent>]      what someone is waiting for your OK on
  lgih answer <agent> <answer>     their question (1=2 2="text" for several)
  lgih pitch [approve|reject|instead <what to do>] [--agent <agent>]

${c.bold('People')}
  lgih hold|reopen|stop|fire <agent>
  lgih resume [<agent>]            the command that picks their conversation up in a terminal
                                   (everyone's, without a name)
  lgih model <agent> <model>   lgih engine <agent> <engine>   lgih ideas <agent> on|off
  lgih engines                     the engines they can work on
  lgih engines refresh             Claude's models, as Claude Code lists them now (also done by itself)
  lgih engines add gpt|gemini      GPT (Codex) or Gemini (Antigravity), signed in on this computer, with every model
                                   (--code: sign Codex in with a code, from any browser)
  lgih pitches on|off              off (the default): they start straight away; on: they pitch first
  lgih auto on|off                 approve everything they ask for by themselves (let go)
  lgih warm on|off [--minutes 55] [--hours 12]
                                   keep idle agents' Claude caches warm (off by default)
  lgih show                        bring the office window up
  lgih start                       start the office in the background (any command does, if needed)
  lgih quit [--finish]             close it (--finish: approved jobs finish first, in the background)

${c.bold('For other agents')}
  lgih mcp                         an MCP server: Claude Code, Codex or Antigravity can hand work to the office
                                   (tools: office_status, office_delegate, office_log, office_wait)
  lgih setup [claude|codex|agy]    add those tools to them (all that are installed, without a name)

${c.bold('Options')}
  --project <dir>   what a message is about (default: this folder, if it's a project)
  --no-project      don't say which project
  --no-start        don't start the office if it isn't running (or LETTING_GO_NO_START=1)
  --json            answers as JSON, for scripts
`;

/** Arguments: words, and --flags (with a value unless they're switches). */
const SWITCHES = new Set(['people', 'json', 'new', 'no-project', 'help', 'h', 'f', 'follow', 'quiet', 'q', 'wait', 'w', 'no-start', 'finish']);
export function parse(argv) {
  const words = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--?([\w-]+)(?:=(.*))?$/.exec(a);
    if (!m || /^-\d/.test(a)) {
      words.push(a);
      continue;
    }
    const key = m[1] === 'n' ? 'lines' : m[1];
    if (m[2] !== undefined) flags[key] = m[2];
    else if (SWITCHES.has(key)) flags[key] = true;
    else flags[key] = argv[++i] ?? '';
  }
  return { words, flags };
}

/**
 * The folder a terminal is in, as the project a message is about (and where
 * the work happens): any folder but the home folder, the drive's root or the
 * projects folder itself, none of which is a project.
 */
export function folderHere(root) {
  const cwd = path.resolve(process.cwd());
  const none = [os.homedir(), path.parse(cwd).root, root].filter(Boolean).map((p) => path.resolve(p));
  return none.includes(cwd) ? undefined : cwd;
}

/** The project a message is about: --project, or the folder this is run in. */
function projectOf(flags, root) {
  if (flags['no-project']) return undefined;
  if (flags.project) return path.resolve(String(flags.project));
  return folderHere(root);
}

/**
 * A seat as typed: a model ("opus", "claude-sonnet-5-5"), an engine ("codex"),
 * or both ("codex/gpt-5.5"), by id, name or the start of one. Gives what hire takes.
 */
export function seatOf(engines, text) {
  const [a, b] = text.includes('/') ? text.split('/') : [null, text];
  const key = (x) => String(x ?? '').trim().toLowerCase();
  const byName = (e, k) => key(e.id) === k || key(e.name) === k || key(e.name).startsWith(k);
  let engine = a ? engines.find((e) => byName(e, key(a))) : null;
  if (a && !engine) throw new Said(`No engine called “${a}” (there’s ${engines.map((e) => e.name).join(', ')}).`);
  // one word: an engine's name, or a model of the default engine (or any engine that has it)
  if (!a && engines.some((e) => byName(e, key(b)))) return { engine: engines.find((e) => byName(e, key(b))).id };
  const pool = engine ? [engine] : [...engines.filter((e) => e.default), ...engines.filter((e) => !e.default)];
  for (const e of pool) {
    const k = key(b);
    const m = e.models.find((id) => key(id) === k || key(e.labels?.[id]) === k) ?? e.models.find((id) => key(id).includes(k) || key(e.labels?.[id]).includes(k));
    if (m) return { engine: e.id, model: m };
  }
  throw new Said(`No model “${b}”${engine ? ` on ${engine.name}` : ''} (lgih engines lists them).`);
}

export const need = (v, what) => {
  if (v === undefined || v === '') throw new Said(`Say ${what}. (lgih help)`);
  return v;
};

export async function run(office, cmd, rest, flags, print = console.log) {
  const call = (m, p) => office.call(m, p);
  const out = (f, value, text) => print(f.json ? JSON.stringify(value, null, 2) : text);
  switch (cmd) {
    case 'status':
    case 'ls': {
      const s = await call('status');
      return out(flags, s, statusTable(s));
    }
    case 'log': {
      const r = await call('log', { agent: need(rest[0], 'whose log'), lines: flags.lines ?? 40 });
      out(flags, r, [`${who(r.name)} ${c.dim(`· ${r.status.doing}${r.status.project ? ` · ${r.status.project}` : ''}`)}`, ...r.term.map((e) => termLine(e, { full: true, indent: '  ' }))].join('\n'));
      if (flags.f || flags.follow) return keepFollowing(office, [r.agent], flags, (data) => print(termLine(data.entry, { full: true, indent: '  ' })), print);
      return;
    }
    case 'watch': {
      const f = await follow(office, print, { only: rest, quiet: !!(flags.quiet || flags.q) });
      if (!flags.json) {
        print(c.dim(`Watching ${rest.length ? rest.join(', ') : 'the office'}. Ctrl+C to stop.`));
        const waiting = needsYou(f.status);
        if (waiting.length) print(waiting.join('\n').replace(/^\n/, ''));
      }
      office.following = true;
      office.onClose(() => {
        print(c.dim('The office closed.'));
        process.exit(0);
      });
      return;
    }
    case 'tell':
    case 'say': {
      const s = await call('status');
      return deliver(office, s, { to: need(rest[0], 'who to tell'), text: need(rest.slice(1).join(' '), 'what to tell them'), project: projectOf(flags, s.projectsRoot) }, flags, print);
    }
    case 'task': {
      const s = await call('status');
      const text = need(rest.join(' '), 'the job');
      const project = projectOf(flags, s.projectsRoot);
      if (flags.new || (!flags.to && !s.agents.length)) {
        // someone new walks in first; the job goes to them once they're there (and once it's being waited for)
        const h = await call('hire', { engine: flags.engine, model: flags.model });
        out(flags, h, `${c.green('✓')} Hired ${who(h.name)} for it.`);
        return deliver(office, await call('status'), { to: h.agent, text, project }, flags, print);
      }
      return deliver(office, s, { to: flags.to ?? pickFree(s), text, project }, flags, print);
    }
    case 'hire': {
      const s = await call('status');
      const r = await call('hire', { engine: flags.engine, model: flags.model, task: flags.task, project: flags.task ? projectOf(flags, s.projectsRoot) : undefined });
      return out(flags, r, `${c.green('✓')} ${who(r.name)} is on the floor${flags.task ? ', with the job' : ''}.`);
    }
    case 'fire':
    case 'hold':
    case 'reopen':
    case 'stop': {
      const r = await call(cmd, { agent: need(rest[0], 'who') });
      const said = { fire: 'has gone home for good', hold: 'is on hold', reopen: 'is back at work', stop: 'stopped what they were doing' }[cmd];
      const resume = r.resume?.command ? `\n${resumeLines([{ name: r.name, ...r.resume }])}` : '';
      return out(flags, r, `${c.green('✓')} ${who(r.name)} ${said}.${resume}`);
    }
    case 'resume': {
      const list = await call('resume', rest[0] ? { agent: rest[0] } : {});
      const s = rest[0] ? await call('status') : null;
      const busy = s?.agents.find((a) => a.id === list[0]?.agent && a.phase === 'work');
      const warn = busy ? `\n${c.yellow(`${busy.name} is still working: lgih hold ${busy.name} first, so you and the office don't both write to that conversation.`)}` : '';
      return out(flags, list, list.length ? `${resumeLines(list)}${warn}` : c.dim('Nobody has a conversation yet.'));
    }
    case 'approve':
    case 'deny': {
      const r = await call(cmd, { agent: rest[0] });
      return out(flags, r, `${r.approved ? c.green('✓ Approved') : c.red('✗ Turned down')} for ${who(r.name)}: ${r.what}`);
    }
    case 'answer': {
      const agent = need(rest[0], 'whose question');
      const given = rest.slice(1);
      // 1=2 2="text" for several questions; anything else answers the first
      const pairs = given.filter((g) => /^\d+=/.test(g));
      const answers = pairs.length ? Object.fromEntries(pairs.map((g) => [g.slice(0, g.indexOf('=')), g.slice(g.indexOf('=') + 1)])) : { 1: need(given.join(' '), 'the answer') };
      const r = await call('answer', { agent, answers });
      return out(flags, r, `${c.green('✓')} Answered ${who(r.name)}.`);
    }
    case 'pitch': {
      const [decision, ...text] = rest;
      if (!decision) {
        const s = await call('status');
        if (!s.pitch) return out(flags, null, c.dim('Nobody is pitching right now.'));
        return out(flags, s.pitch, `${who(s.pitch.name)} pitches ${pitchText(s.pitch.idea, { full: true })}\n${c.dim('lgih pitch approve | reject | instead <what to do>')}`);
      }
      const r = await call('pitch', { agent: flags.agent, decision, text: text.join(' ') });
      return out(flags, r, `${c.green('✓')} ${{ approve: 'Approved', reject: 'Turned down', instead: 'Redirected' }[decision]} ${who(r.name)}’s pitch.`);
    }
    case 'team': {
      const [sub, ...args] = rest;
      if (sub === 'new' || sub === 'create') {
        const s = await call('status');
        // --seats opus,sonnet,codex/gpt-5.5: someone new for each seat, on that engine and model, the first leading
        if (flags.seats) {
          const engines = await call('engines');
          const seats = String(flags.seats).split(',').map((x) => x.trim()).filter(Boolean).map((x) => seatOf(engines, x));
          if (seats.length < 2) throw new Said('A team is a lead and at least one more: --seats opus,sonnet');
          const people = [];
          for (const seat of seats) people.push((await call('hire', seat)).name);
          const r = await call('team.create', { name: args.join(' ') || flags.name, manager: people[0], workers: people.slice(1), task: flags.task, project: flags.task ? projectOf(flags, s.projectsRoot) : undefined });
          return out(flags, r, `${c.green('✓')} ${c.bold(r.team)}: ${who(r.manager)} leads ${r.workers.map(who).join(', ')}.`);
        }
        const workers = String(need(flags.workers, '--workers')).split(',').map((w) => w.trim()).filter(Boolean);
        const r = await call('team.create', { name: args.join(' ') || flags.name, manager: need(flags.manager, '--manager'), workers, task: flags.task, project: flags.task ? projectOf(flags, s.projectsRoot) : undefined });
        return out(flags, r, `${c.green('✓')} ${c.bold(r.team)}: ${who(r.manager)} leads ${r.workers.map(who).join(', ')}.`);
      }
      if (['delete', 'remove', 'rm', 'disband'].includes(sub)) {
        const r = await call('team.delete', { team: need(args.join(' '), 'which team'), people: !!flags.people });
        const back = r.left.filter((x) => x.command);
        return out(flags, r, `${c.green('✓')} ${c.bold(r.team)} is deleted. ${r.left.length ? `${r.left.map((x) => who(x.name)).join(', ')} left with it.` : `Its people stay: ${r.stayed.map(who).join(', ')}.`}${back.length ? `\n${resumeLines(back)}` : ''}`);
      }
      if (sub === 'join') return out(flags, await call('team.join', { agent: need(args[0], 'who'), team: need(args[1], 'which team'), role: flags.role }), `${c.green('✓')} Joined.`);
      if (sub === 'leave') return out(flags, await call('team.leave', { agent: need(args[0], 'who') }), `${c.green('✓')} Left the team.`);
      const s = await call('status');
      return out(flags, s.teams, s.teams.length ? s.teams.map((t) => `${c.bold(t.name)}: ${who(t.manager)} leads ${t.workers.map(who).join(', ')}`).join('\n') : c.dim('No teams. lgih team new <name> --manager <agent> --workers <a,b>'));
    }
    case 'engines': {
      if (rest[0] === 'refresh') {
        const r = await call('engines.refresh');
        if (!r.ok) throw new Said(r.text);
        return out(flags, r, c.green(r.text));
      }
      if (rest[0] === 'add') {
        const which = String(rest[1] ?? '').toLowerCase();
        const runner = /^(gpt|codex|openai|chatgpt)$/.test(which) ? 'codex' : /^(gemini|antigravity|agy|google)$/.test(which) ? 'antigravity' : null;
        if (!runner) throw new Said('lgih engines add gpt (Codex) or lgih engines add gemini (Antigravity)');
        let r = await call('engines.add', { runner });
        if (!r.ok && r.why === 'signin') {
          const code = !!(flags.code || flags['device-auth']);
          print(c.dim(`${r.text} ${code ? 'Open the page below in any browser and type the code. If the page doesn’t ask for the code: turn on device code authorization in ChatGPT’s security settings (an admin does it for a workspace), then open the page again.' : 'A sign-in page opens in your browser: approve it there (or open the page below)…'}`));
          const stop = await office.listen((event, data) => event === 'signin' && print(/https?:\/\//.test(data.line) ? c.cyan(data.line) : data.line));
          const s = await call('engines.signin', { runner, device: code }).finally(stop);
          if (s.ok) r = await call('engines.add', { runner });
          else if (runner === 'codex' && !code) print(c.dim('If the browser’s answer didn’t come back: lgih engines add gpt --code'));
        }
        if (!r.ok) throw new Said(r.text);
        return out(flags, r, `${c.green('✓')} ${r.engine} ${r.added ? 'is added' : 'is up to date'}: ${r.models.join(', ')}`);
      }
      const list = await call('engines');
      return out(flags, list, list.map((e) => `${c.bold(e.name)}${e.default ? c.green(' (new hires)') : ''}${e.account ? ` ${c.cyan(e.account)}` : ''} ${c.dim(`${e.harness} · id ${e.id}${e.models.length ? ` · ${e.models.join(', ')}` : ''}`)}`).join('\n'));
    }
    case 'model':
      return out(flags, await call('model', { agent: need(rest[0], 'who'), model: need(rest[1], 'which model') }), `${c.green('✓')} Switched.`);
    case 'engine':
      return out(flags, await call('engine', { agent: need(rest[0], 'who'), engine: need(rest[1], 'which engine') }), `${c.green('✓')} Switched.`);
    case 'ideas':
      return out(flags, await call('ideas', { agent: need(rest[0], 'who'), on: rest[1] !== 'off' }), `${c.green('✓')} Done.`);
    case 'pitches': {
      if (!['on', 'off'].includes(rest[0])) {
        const st = await call('status');
        return out(flags, { pitches: st.pitches }, st.pitches ? 'Pitches are on: what they’d start on waits for your OK. lgih pitches off to stop that.' : 'Pitches are off: they start on things straight away. lgih pitches on to approve first.');
      }
      return out(flags, await call('pitches', { on: rest[0] === 'on' }), `${c.green('✓')} ${rest[0] === 'on' ? 'Pitches are on: what they’d start on waits for your OK.' : 'Pitches are off: they start straight away (anything waiting starts now).'}`);
    }
    case 'warm': {
      const told = ['on', 'off'].includes(rest[0]) || flags.minutes !== undefined || flags.hours !== undefined;
      const said = (w) => (w.on ? `Keep-warm is on: an idle agent's cache is refreshed ${w.minutes} minutes after their last step, for up to ${w.hours} hours idle (from the next time their Claude Code starts).` : 'Keep-warm is off: an idle agent\'s cache runs out after the hour.');
      if (!told) {
        const st = await call('status');
        return out(flags, { keepWarm: st.keepWarm }, `${said(st.keepWarm)}\n${c.dim(st.keepWarm.on ? 'lgih warm off to stop.' : 'lgih warm on to keep it.')}`);
      }
      const r = await call('warm', { on: rest[0] === 'on' ? true : rest[0] === 'off' ? false : undefined, minutes: flags.minutes, hours: flags.hours });
      return out(flags, r, `${c.green('✓')} ${said(r.keepWarm)}`);
    }
    case 'auto':
      return out(flags, await call('autoapprove', { on: rest[0] !== 'off' }), `${c.green('✓')} ${rest[0] === 'off' ? 'What they ask for is yours to approve.' : 'They approve what they ask for by themselves.'}`);
    case 'show':
      return out(flags, await call('show'), `${c.green('✓')} The office is up.`);
    case 'version':
      return out(flags, { app: office.version }, `The app is ${office.version}.`);
    default:
      throw new Said(`No command “${cmd}”. (lgih help)`);
  }
}

/**
 * A message (a job) to someone or a team; with --wait, stay until it's done (or
 * they need you), showing their work as it happens, and end with what they said.
 * The exit code says how it went: 0 done, 2 waiting for you, 3 still working.
 */
async function deliver(office, s, msg, flags, print) {
  const out = (value, text) => print(flags.json ? JSON.stringify(value, null, 2) : text);
  if (!(flags.wait || flags.w)) {
    const r = await office.call('say', msg);
    return out(r, `${c.green('✓')} ${r.team ? `The team ${c.bold(r.to)} has` : `${who(r.to)} has`} it.${msg.project ? c.dim(` (about ${msg.project})`) : ''}`);
  }
  // whose work to wait for: the person, or everyone on the team
  const key = String(msg.to).toLowerCase();
  const team = s.teams.find((t) => t.id === key || t.name.toLowerCase() === key);
  const ids = team ? s.agents.filter((a) => a.team === team.name).map((a) => a.id) : [s.agents.find((a) => a.id === key || a.name.toLowerCase() === key || a.name.toLowerCase().startsWith(key))?.id].filter(Boolean);
  const after = Object.fromEntries(s.agents.map((a) => [a.id, a.lastLine]));
  const minutes = Number(flags.timeout) || 30;
  const w = await startWait(office, ids, {
    after,
    timeoutMs: minutes * 60_000,
    onLine: flags.json ? undefined : (data) => print(`${who(data.name)}  ${termLine(data.entry).split('\n').join('\n          ')}`),
  });
  const named = team ? `The team ${team.name}` : (s.agents.find((x) => x.id === ids[0])?.name ?? msg.to);
  if (!flags.json) print(c.dim(`${named} has it. Waiting till it’s done (up to ${minutes} min; Ctrl+C stops waiting, not the work)...`));
  const r = await office.call('say', msg);
  if (!ids.length) ids.push(r.agent);
  const done = await w.result;
  const said = lastWords(done.lines);
  const value = { state: done.state, to: r.to, said, needs: done.needs ?? null };
  process.exitCode = { done: 0, 'needs-you': 2, 'still-working': 3, gone: 1 }[done.state] ?? 0;
  if (flags.json) return print(JSON.stringify(value, null, 2));
  if (done.state === 'done') print(`${c.green('✔ Done.')}${said.length ? `\n${said.map((x) => `${who(x.agent)}: ${x.text}`).join('\n')}` : ''}`);
  else if (done.state === 'needs-you') print(`${c.yellow('▲ Waiting for you:')}\n${needsYou({ approvals: done.needs.approvals, pitch: done.needs.pitch, queue: [] }).join('\n').replace(/^\n/, '')}`);
  else if (done.state === 'still-working') print(c.yellow(`Still working after ${minutes} min: lgih watch ${r.to.toLowerCase()} follows it.`));
  else print(c.red(`${r.to} isn’t here any more.`));
}

/** Stay connected, showing one agent's new lines, until Ctrl+C or the app closes. */
async function keepFollowing(office, ids, flags, show, print) {
  office.following = true;
  await office.listen((event, data) => {
    if (event !== 'line' || !ids.includes(data.agent)) return;
    if (flags.json) print(JSON.stringify(data.entry));
    else show(data);
  });
  office.onClose(() => process.exit(0));
}

/** Someone free for a job, when nobody was named: idle first, then whoever's on break. */
export function pickFree(s) {
  const free = s.agents.find((a) => a.phase === 'idle') ?? s.agents.find((a) => a.phase === 'break' || a.phase === 'standby');
  if (!free) throw new Said(`Everyone is busy: say who with --to, or --new to hire someone.\n${statusTable(s)}`);
  return free.id;
}


/** A typed line as words, the way a shell splits them: quotes keep spaces in. */
export function words(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  return out;
}
