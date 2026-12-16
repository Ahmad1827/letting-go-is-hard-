#!/usr/bin/env node
// lgih: your Letting Go Is Hard office, from the terminal. The app has to be
// running; this talks to it (see lib/client.mjs). `lgih help` says what it does.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { connect, Said } from './lib/client.mjs';
import { c, needsYou, pitchText, statusTable, termLine, who } from './lib/render.mjs';
import { follow } from './lib/watch.mjs';

const HELP = `${c.bold('lgih')}: your Letting Go Is Hard office, from the terminal (the app must be running).

${c.bold('See')}
  lgih status                      who's doing what, and what's waiting for you
  lgih watch [<agent|team>...]     everyone's work as it happens (--quiet: less chatter)
  lgih log <agent> [-n 40] [-f]    their terminal (-f: and follow it)

${c.bold('Give work')}
  lgih tell <agent|team> <message>     say something to someone, or to a team
  lgih task <message> [--to <agent|team>] [--new [--engine <e>] [--model <m>]]
                                   a job: for someone, a team, or someone new
  lgih hire [--engine <e>] [--model <m>] [--task <message>]
  lgih team new <name> --manager <agent> --workers <a,b> [--task <message>]
  lgih team disband|join|leave ...

${c.bold('Decide')}
  lgih approve|deny [<agent>]      what someone is waiting for your OK on
  lgih answer <agent> <answer>     their question (1=2 2="text" for several)
  lgih pitch [approve|reject|instead <what to do>] [--agent <agent>]

${c.bold('People')}
  lgih hold|reopen|stop|fire <agent>
  lgih model <agent> <model>   lgih engine <agent> <engine>   lgih ideas <agent> on|off
  lgih engines                     the engines they can work on
  lgih auto on|off                 approve pitches by themselves (let go)
  lgih show                        bring the office window up

${c.bold('Options')}
  --project <dir>   what a message is about (default: this folder, if it's a project)
  --no-project      don't say which project
  --json            answers as JSON, for scripts
`;

/** Arguments: words, and --flags (with a value unless they're switches). */
const SWITCHES = new Set(['json', 'new', 'no-project', 'help', 'h', 'f', 'follow', 'quiet', 'q']);
function parse(argv) {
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

/** The project a message is about: --project, or the folder this is run in when it looks like one. */
function projectOf(flags, root) {
  if (flags['no-project']) return undefined;
  if (flags.project) return path.resolve(String(flags.project));
  const here = process.cwd();
  const inRoot = root && (here === root || here.startsWith(root + path.sep)) && here !== root;
  return inRoot || existsSync(path.join(here, '.git')) ? here : undefined;
}

const out = (flags, value, text) => console.log(flags.json ? JSON.stringify(value, null, 2) : text);
const need = (v, what) => {
  if (v === undefined || v === '') throw new Said(`Say ${what}. (lgih help)`);
  return v;
};

async function main() {
  const { words, flags } = parse(process.argv.slice(2));
  const [cmd = '', ...rest] = words;
  if (flags.help || flags.h || cmd === 'help') return console.log(HELP);
  if (!cmd) return console.log(HELP);

  const office = await connect();
  try {
    await run(office, cmd, rest, flags);
  } finally {
    // following goes on until Ctrl+C (or the app closes)
    if (!office.following) office.close();
  }
}

async function run(office, cmd, rest, flags) {
  const call = (m, p) => office.call(m, p);
  switch (cmd) {
    case 'status':
    case 'ls': {
      const s = await call('status');
      return out(flags, s, statusTable(s));
    }
    case 'log': {
      const r = await call('log', { agent: need(rest[0], 'whose log'), lines: flags.lines ?? 40 });
      out(flags, r, [`${who(r.name)} ${c.dim(`· ${r.status.doing}${r.status.project ? ` · ${r.status.project}` : ''}`)}`, ...r.term.map((e) => termLine(e, { full: true, indent: '  ' }))].join('\n'));
      if (flags.f || flags.follow) return keepFollowing(office, [r.agent], flags, (data) => console.log(termLine(data.entry, { full: true, indent: '  ' })));
      return;
    }
    case 'watch': {
      const f = await follow(office, (text) => console.log(text), { only: rest, quiet: !!(flags.quiet || flags.q) });
      if (!flags.json) {
        console.log(c.dim(`Watching ${rest.length ? rest.join(', ') : 'the office'}. Ctrl+C to stop.`));
        const waiting = needsYou(f.status);
        if (waiting.length) console.log(waiting.join('\n').replace(/^\n/, ''));
      }
      office.following = true;
      office.onClose(() => {
        console.log(c.dim('The office closed.'));
        process.exit(0);
      });
      return;
    }
    case 'tell':
    case 'say': {
      const s = await call('status');
      const r = await call('say', { to: need(rest[0], 'who to tell'), text: need(rest.slice(1).join(' '), 'what to tell them'), project: projectOf(flags, s.projectsRoot) });
      return out(flags, r, `${c.green('✓')} Told ${r.team ? c.bold(r.to) : who(r.to)}.`);
    }
    case 'task': {
      const s = await call('status');
      const text = need(rest.join(' '), 'the job');
      const project = projectOf(flags, s.projectsRoot);
      if (flags.new || (!flags.to && !s.agents.length)) {
        const r = await call('hire', { engine: flags.engine, model: flags.model, task: text, project });
        return out(flags, r, `${c.green('✓')} Hired ${who(r.name)} for it.`);
      }
      const to = flags.to ?? pickFree(s);
      const r = await call('say', { to, text, project });
      return out(flags, r, `${c.green('✓')} ${r.team ? `The team ${c.bold(r.to)} has` : `${who(r.to)} has`} it.${project ? c.dim(` (about ${project})`) : ''}`);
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
      return out(flags, r, `${c.green('✓')} ${who(r.name)} ${said}.`);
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
        const workers = String(need(flags.workers, '--workers')).split(',').map((w) => w.trim()).filter(Boolean);
        const r = await call('team.create', { name: args.join(' ') || flags.name, manager: need(flags.manager, '--manager'), workers, task: flags.task, project: flags.task ? projectOf(flags, s.projectsRoot) : undefined });
        return out(flags, r, `${c.green('✓')} ${c.bold(r.team)}: ${who(r.manager)} leads ${r.workers.map(who).join(', ')}.`);
      }
      if (sub === 'disband') return out(flags, await call('team.disband', { team: need(args.join(' '), 'which team') }), `${c.green('✓')} Disbanded.`);
      if (sub === 'join') return out(flags, await call('team.join', { agent: need(args[0], 'who'), team: need(args[1], 'which team'), role: flags.role }), `${c.green('✓')} Joined.`);
      if (sub === 'leave') return out(flags, await call('team.leave', { agent: need(args[0], 'who') }), `${c.green('✓')} Left the team.`);
      const s = await call('status');
      return out(flags, s.teams, s.teams.length ? s.teams.map((t) => `${c.bold(t.name)}: ${who(t.manager)} leads ${t.workers.map(who).join(', ')}`).join('\n') : c.dim('No teams. lgih team new <name> --manager <agent> --workers <a,b>'));
    }
    case 'engines': {
      const list = await call('engines');
      return out(flags, list, list.map((e) => `${c.bold(e.name)}${e.default ? c.green(' (new hires)') : ''} ${c.dim(`${e.harness} · id ${e.id}${e.models.length ? ` · ${e.models.join(', ')}` : ''}`)}`).join('\n'));
    }
    case 'model':
      return out(flags, await call('model', { agent: need(rest[0], 'who'), model: need(rest[1], 'which model') }), `${c.green('✓')} Switched.`);
    case 'engine':
      return out(flags, await call('engine', { agent: need(rest[0], 'who'), engine: need(rest[1], 'which engine') }), `${c.green('✓')} Switched.`);
    case 'ideas':
      return out(flags, await call('ideas', { agent: need(rest[0], 'who'), on: rest[1] !== 'off' }), `${c.green('✓')} Done.`);
    case 'auto':
      return out(flags, await call('autoapprove', { on: rest[0] !== 'off' }), `${c.green('✓')} Pitches are ${rest[0] === 'off' ? 'yours to approve' : 'approved by themselves'}.`);
    case 'show':
      return out(flags, await call('show'), `${c.green('✓')} The office is up.`);
    case 'version':
      return out(flags, { app: office.version }, `The app is ${office.version}.`);
    default:
      throw new Said(`No command “${cmd}”. (lgih help)`);
  }
}

/** Stay connected, showing one agent's new lines, until Ctrl+C or the app closes. */
async function keepFollowing(office, ids, flags, show) {
  office.following = true;
  await office.listen((event, data) => {
    if (event !== 'line' || !ids.includes(data.agent)) return;
    if (flags.json) console.log(JSON.stringify(data.entry));
    else show(data);
  });
  office.onClose(() => process.exit(0));
}

/** Someone free for a job, when nobody was named: idle first, then whoever's on break. */
function pickFree(s) {
  const free = s.agents.find((a) => a.phase === 'idle') ?? s.agents.find((a) => a.phase === 'break' || a.phase === 'standby');
  if (!free) throw new Said(`Everyone is busy: say who with --to, or --new to hire someone.\n${statusTable(s)}`);
  return free.id;
}

main().catch((e) => {
  console.error(e instanceof Said ? c.red(e.message) : e);
  process.exitCode = 1;
});

