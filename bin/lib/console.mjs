// `lgih` on its own: the office in your terminal. Everyone's work streams past
// above where you type, in their own colours and kept short (what they say, one
// line of steps, errors); a status bar sits at the bottom, F2 opens People
// (engines, models, hiring) and F3 Skills. What you type goes to them:
//   @dana fix the login bug        to Dana (or to a team, by its name)
//   @dana @rick look at this        to both
//   just text                       to whoever you last talked to (/to changes it)
//   /approve, /pitch approve, ...   the same commands as lgih's, with a slash
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { HOME, Said } from './client.mjs';
import { folderHere, pickFree, parse, run, words } from './commands.mjs';
import { c, modelText, needsYou, resumeLines, who } from './render.mjs';
import { peoplePanel, skillsPanel } from './panels.mjs';
import { createLive } from './live.mjs';
import { createScreen, fit, visible } from './screen.mjs';
import { follow } from './watch.mjs';

const BUSY = new Set(['thinking', 'reading', 'writing', 'running', 'talking', 'done', 'collecting']);

const HISTORY = path.join(HOME, 'history');
const HELP = `${c.bold('Talking')}
  @<agent> <message>        to someone (a team's name: the whole team; @all: everyone)
  <message>                 to whoever you last talked to       /to <agent>  to someone else
  /task <message>           a job for whoever is free (or someone new)
${c.bold('Seeing')}
  /status   /log <agent> [-n 40]   /watch <agent|team|all>   /detail (everything, or short again)
  ctrl+o or /more [agent]   the last thing cut short (a very long message, an error), in full
${c.bold('Panels')}
  F2 or /people    who works here: engines, models, ideas, hire, let go
  F3 or /skills [agent]    what someone may use
${c.bold('Deciding')}
  /approve [agent]   /deny [agent]   /answer <agent> <answer>   /pitch [approve|reject|instead ...]
${c.bold('People')}
  /hire [--engine e] [--model m]   /hold /reopen /stop /fire <agent>   /team (or /teams) ...   /engines   /auto on|off
  /resume [agent]   the command that picks their conversation up in a terminal
  /pitches on|off   on: what they'd start on waits for your OK; off (the default): they start straight away
  /warm on|off [--minutes 55] [--hours 12]   keep idle agents' Claude caches warm (off by default)
  /show (the window)   /clear   /help   /quit (or Ctrl+D)`;

/** Other words for a command. */
const ALIAS = { teams: 'team' };

/** The console's own commands, and lgih's (which it runs with a slash). */
const OWN = ['help', 'quit', 'exit', 'to', 'watch', 'detail', 'quiet', 'clear', 'task', 'people', 'skills', 'more'];
const LGIH = ['status', 'log', 'approve', 'deny', 'answer', 'pitch', 'pitches', 'hire', 'hold', 'reopen', 'stop', 'fire', 'team', 'engines', 'model', 'engine', 'ideas', 'auto', 'warm', 'show', 'tell', 'resume'];

export async function startConsole(office) {
  let target = null;
  let only = [];
  let brief = true;
  /** What the status bar shows, kept up to date from the office's events. */
  const first = await office.call('status');
  const state = { agents: first.agents, approvals: first.approvals, pitch: first.pitch, shipped: first.shipped, pace: first.pacer, autoApprove: first.autoApprove };
  let engines = [];
  const loadEngines = () =>
    office
      .call('engines')
      .then((list) => (engines = list))
      .catch(() => {});
  await loadEngines();

  try {
    mkdirSync(HOME, { recursive: true });
  } catch {
    // no history then
  }
  let history = [];
  try {
    history = readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean).reverse().slice(0, 500);
  } catch {
    // first time
  }

  /** This turn's tokens for each, as the office last said. */
  const turns = new Map(first.agents.map((a) => [a.id, a.turn ?? 0]));
  const live = createLive({ agents: () => state.agents, usage: () => turns });
  const screen = createScreen({ bar: (w) => statusBar(state, w), live: () => live.lines() });

  const names = () => [...(latest?.agents() ?? []).map((a) => a.name.toLowerCase()), ...(latest?.teams() ?? []).map((t) => t.name.toLowerCase()), 'all'];
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    history,
    historySize: 500,
    // Esc closes a panel: not half a second later
    escapeCodeTimeout: 50,
    completer(line) {
      const word = line.split(/\s+/).pop() ?? '';
      const pool = word.startsWith('@') ? names().map((n) => `@${n}`) : word.startsWith('/') ? [...OWN, ...LGIH, ...Object.keys(ALIAS)].map((x) => `/${x}`) : names();
      const hits = pool.filter((x) => x.startsWith(word.toLowerCase()));
      return [hits.length ? hits : pool, word];
    },
  });
  const prompt = () => rl.setPrompt(`${target ? who(target) : c.bold('office')}${c.dim('›')} `);

  /** Draw the prompt (with whatever they've typed so far) over the line it's on, never twice; not while a panel has the keys. */
  const redraw = () => {
    if (screen.panel) return;
    prompt();
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    rl.prompt(true);
    // (readline clears below the prompt as it draws it: the bar goes back)
    screen.draw();
  };
  /**
   * Lines a later one replaces where it stands (someone's line of steps), by
   * key: how many rows up from where the next line goes. Gone once scrolled
   * near the top, or after the screen is cleared.
   */
  const keyed = new Map();
  const rowsOf = (text) => String(text).split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(visible(l) / (process.stdout.columns || 80))), 0);
  /** Everything keyed moves up by what was just printed. */
  const moved = (rows) => {
    const room = (process.stdout.rows || 24) - 4;
    for (const [k, up] of keyed) up + rows >= room ? keyed.delete(k) : keyed.set(k, up + rows);
  };
  /** Show something above where they're typing, keeping what they've typed. */
  const print = (text, { key } = {}) => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    const up = key && screen.tty ? keyed.get(key) : undefined;
    if (up !== undefined) {
      // rewrite it where it is, and come back
      process.stdout.write(`\x1b[${up + 1}A\r\x1b[2K${fit(text, (process.stdout.columns || 80) - 1)}\x1b[${up + 1}B\r`);
      return redraw();
    }
    process.stdout.write(`${text}\n`);
    moved(rowsOf(text));
    if (key) keyed.set(key, 0);
    redraw();
  };

  // ---- panels: they take the keys while open; F2 and F3 open them
  const ui = {
    office,
    agents: () => state.agents,
    get engines() {
      return engines;
    },
    print,
    refresh: () => screen.refresh(),
    talkTo(name) {
      target = name;
    },
    skills(agent) {
      const eng = engines.find((e) => e.id === agent.engineId);
      if (eng && !eng.skills) {
        print(c.dim(`${agent.name} works in ${agent.harness}, which has no skills to pick (only Claude Code has).`));
        return ui.close();
      }
      open(skillsPanel(ui, agent));
    },
    close() {
      screen.panel?.done?.();
      screen.close();
      redraw();
    },
  };
  function open(panel) {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    // opening it moves the screen up by however much it needs: what was where isn't known any more
    keyed.clear();
    screen.open(panel);
  }
  function openPeople() {
    void loadEngines().then(() => screen.refresh());
    open(peoplePanel(ui));
  }
  /** Skills for someone: who's named, or who you're talking to, or the only one; otherwise pick in People. */
  function openSkills(name) {
    const key = String(name ?? target ?? '').replace(/^@/, '').toLowerCase();
    const a = key ? state.agents.find((x) => x.id === key || x.name.toLowerCase().startsWith(key)) : state.agents.length === 1 ? state.agents[0] : null;
    if (key && !a) throw new Said(`Nobody called “${name ?? target}”.`);
    if (!a) {
      openPeople();
      return print(c.dim('Whose skills? Choose someone and press s.'));
    }
    ui.skills(a);
  }

  let latest = null;
  const watchAgain = async () => {
    latest?.stop();
    latest = await follow(office, print, { only, brief });
  };
  await watchAgain();

  /** Keep the dock the size its lines need (someone started or stopped working), and the spinners turning. */
  let shown = -1;
  const sync = () => {
    const n = live.busy().length;
    if (n !== shown) {
      shown = n;
      screen.refresh();
      if (!screen.panel) redraw();
    } else screen.draw();
  };
  const spinner = setInterval(() => {
    if (shown > 0 || live.busy().length) sync();
  }, 120);
  spinner.unref?.();

  // the bar's figures, as they change
  await office.listen((event, data) => {
    if (event === 'usage') {
      for (const u of data) turns.set(u.agent, u.turn);
      return;
    }
    if (event === 'agents') state.agents = data;
    else if (event === 'approvals') state.approvals = data;
    else if (event === 'pitch') state.pitch = data;
    else if (event === 'shipped') state.shipped = data;
    else if (event === 'pace') state.pace = data;
    else if (event === 'autoapprove') state.autoApprove = data;
    else return;
    sync();
  });

  console.log(`${c.bold('Letting Go Is Hard')} ${c.dim(`${office.version} · @name to talk to someone · F2 people · F3 skills · /help · Ctrl+D to leave`)}`);
  console.log(peopleLines(first, engines));
  screen.start();
  redraw();

  // the panels and their keys go before readline's: while one is open, readline doesn't hear a thing
  const input = process.stdin;
  const theirs = input.listeners('keypress');
  input.removeAllListeners('keypress');
  input.on('keypress', (str, key) => {
    try {
      if (screen.panel) return screen.panel.key(str, key ?? {});
      if (key?.name === 'f2') return openPeople();
      if (key?.name === 'f3') return openSkills();
      if (key?.ctrl && key.name === 'o') return showMore();
    } catch (e) {
      return print(e instanceof Said ? c.red(e.message) : c.red(String(e?.stack ?? e)));
    }
    for (const l of theirs) l.call(input, str, key);
    screen.draw();
  });
  process.stdout.on('resize', () => {
    screen.resized();
    keyed.clear();
    redraw();
  });
  process.on('exit', () => screen.end());

  office.onClose(() => {
    if (screen.panel) screen.close();
    print(c.red('The office closed.'));
    screen.end();
    process.exit(0);
  });

  /** The last thing cut short (someone's, if named), whole. */
  function showMore(name) {
    const key = String(name ?? '').replace(/^@/, '').toLowerCase();
    const all = latest?.cut() ?? [];
    const item = [...all].reverse().find((x) => !key || x.name.toLowerCase().startsWith(key));
    if (!item) return print(c.dim(key ? `Nothing of ${name}’s was cut short.` : 'Nothing was cut short: everything’s on screen.'));
    print(`${who(item.name)} ${c.dim('(in full)')}\n${item.text.replace(/\r/g, '')}`);
  }

  /** A message to someone, a few people, a team or everyone. */
  async function tell(to, text) {
    const st = await office.call('status');
    const list = to.includes('all') ? st.agents.map((a) => a.id) : to;
    if (!list.length) throw new Said('Nobody works here yet: /hire someone.');
    for (const who_ of list) {
      const r = await office.call('say', { to: who_, text, project: projectHere(st) });
      print(c.dim(`→ ${r.to}`));
    }
    // who to keep talking to: one person (not a team, not several)
    if (list.length === 1 && !to.includes('all')) {
      const a = st.agents.find((x) => x.id === list[0] || x.name.toLowerCase() === String(list[0]).toLowerCase());
      if (a) target = a.name;
    }
  }

  async function handle(line) {
    // "lgih team new ..." typed here, as it would be in a shell: run it, don't send it to someone as a message
    const shell = /^lgih\s+(\S+)/.exec(line);
    if (shell && [...OWN, ...LGIH, ...Object.keys(ALIAS)].includes(shell[1])) line = `/${line.replace(/^lgih\s+/, '')}`;
    if (line.startsWith('/')) {
      const [typed, ...rest] = words(line.slice(1));
      const cmd = ALIAS[typed] ?? typed;
      switch (cmd) {
        case 'help':
        case '?':
          return print(HELP);
        case 'quit':
        case 'exit':
          return rl.close();
        case 'clear':
          process.stdout.write('\x1b[2J\x1b[H');
          keyed.clear();
          return screen.draw();
        case 'more':
          return showMore(rest[0]);
        case 'people':
          return openPeople();
        case 'skills':
          return openSkills(rest[0]);
        case 'to': {
          if (!rest[0]) {
            target = null;
            return print(c.dim('Plain text goes nowhere now: @someone to talk.'));
          }
          const st = await office.call('status');
          const key = rest[0].replace(/^@/, '').toLowerCase();
          const a = st.agents.find((x) => x.id === key || x.name.toLowerCase().startsWith(key));
          if (!a) throw new Said(`Nobody called “${rest[0]}”.`);
          target = a.name;
          return print(c.dim(`Plain text goes to ${a.name} now.`));
        }
        case 'watch':
          only = !rest.length || rest[0] === 'all' ? [] : rest.map((r) => r.replace(/^@/, ''));
          await watchAgain();
          return print(c.dim(`Showing ${only.length ? only.join(', ') : 'everyone'}.`));
        case 'detail':
        case 'quiet':
          brief = cmd === 'quiet' ? true : !brief;
          await watchAgain();
          return print(c.dim(brief ? 'Short: what they say, a line of steps, errors. /detail shows everything.' : 'Everything: every step and what it gave back. /detail again for short.'));
        case 'task': {
          const text = rest.join(' ');
          if (!text) throw new Said('/task <what to do>');
          const st = await office.call('status');
          let free = null;
          try {
            free = pickFree(st);
          } catch {
            // everyone busy: someone new
          }
          if (!free) {
            const r = await office.call('hire', { task: text, project: projectHere(st) });
            return print(`${c.green('✓')} Hired ${who(r.name)} for it.`);
          }
          return tell([free], text);
        }
        default: {
          if (!LGIH.includes(cmd)) throw new Said(`No command /${cmd}: /help says what there is.`);
          const { words: w, flags } = parse(rest);
          return run(office, cmd, w, flags, print);
        }
      }
    }
    // @someone (@more) message
    const to = [];
    let text = line;
    let m;
    while ((m = /^@(\S+)\s*/.exec(text))) {
      to.push(m[1].toLowerCase());
      text = text.slice(m[0].length);
    }
    if (to.length) {
      if (!text.trim()) throw new Said(`Say something to ${to.join(', ')}.`);
      return tell(to, text.trim());
    }
    if (!target) throw new Said('Who is that for? Start with @name (or /to name, then just type).');
    return tell([target.toLowerCase()], line);
  }

  // one thing at a time, in the order typed
  let queue = Promise.resolve();
  rl.on('line', (raw) => {
    const line = raw.trim();
    // what they typed stays on screen, a row (or more) of its own
    moved(rowsOf(`${target ?? 'office'}› ${raw}`));
    if (!line) return redraw();
    try {
      appendFileSync(HISTORY, `${line}\n`);
    } catch {
      // no history then
    }
    queue = queue
      .then(() => handle(line))
      .catch((e) => print(e instanceof Said ? c.red(e.message) : c.red(String(e?.stack ?? e))))
      .then(redraw);
  });
  rl.on('SIGINT', () => {
    // Ctrl+C clears what's typed; on an empty line it leaves
    if (rl.line) {
      rl.write(null, { ctrl: true, name: 'u' });
      return;
    }
    rl.close();
  });
  await new Promise((resolve) => rl.on('close', resolve));
  screen.end();
  // the way a harness says it when you leave: how to pick each conversation up yourself
  const resumes = await office.call('resume', {}).catch(() => []);
  // (Ctrl+D leaves the cursor after the prompt)
  console.log(`\n${resumes.length ? `${resumeLines(resumes)}\n` : ''}${c.dim('Bye. The office carries on.')}`);
  office.close();
  process.exit(0);
}

/**
 * The folder the console was started in: what messages are about, and where
 * the work happens. Not the home folder, the drive's root or the projects
 * folder itself: none of those is a project.
 */
const projectHere = (st) => folderHere(st.projectsRoot);


/** Who works here, a line each: the console's opening. */
function peopleLines(s, engines) {
  const modelName = (a) => engines.find((e) => e.id === a.engineId)?.labels?.[a.model] || a.model;
  const out = [];
  if (!s.agents.length) out.push(c.dim('Nobody works here yet: F2 (or /hire) brings someone in.'));
  for (const a of s.agents) {
    const model = modelText(a, modelName(a));
    out.push(`${who(a.name.padEnd(8))} ${c.dim(a.doing.padEnd(18))} ${c.dim(`${a.harness}${model ? ' · ' : ''}`)}${a.wrongModel ? model : c.dim(model)}${c.dim(a.team ? ` · ${a.team}` : '')}`);
  }
  out.push(...needsYou(s));
  return out.join('\n');
}

/** The status bar: how many, how many working, what's waiting for you, the plan's pace; the keys on the right. */
function statusBar(st, w) {
  const a = st.agents;
  const busy = a.filter((x) => BUSY.has(x.activity)).length;
  const parts = [a.length ? `${c.bold(String(a.length))} ${a.length === 1 ? 'person' : 'people'}` : c.dim('nobody yet')];
  if (a.length) parts.push(busy ? c.green(`${busy} working`) : c.dim('all free'));
  if (st.approvals.length) parts.push(c.yellow(`▲ ${st.approvals.length} need${st.approvals.length === 1 ? 's' : ''} you`));
  if (st.pitch) parts.push(c.magenta(`◆ ${st.pitch.name} pitching`));
  const worst = Object.values(st.pace?.pools ?? {})
    .filter(Boolean)
    .sort((x, y) => (y.used ?? 0) - (x.used ?? 0))[0];
  if (worst?.used !== undefined) {
    const pct = `plan ${Math.round(worst.used * 100)}%`;
    parts.push(worst.state === 'stop' ? c.red(`${pct} · paused`) : worst.state === 'slow' ? c.yellow(`${pct} · slowing`) : c.dim(pct));
  }
  if (st.autoApprove) parts.push(c.dim('auto-approve'));
  if (st.shipped) parts.push(c.dim(`✔ ${st.shipped} shipped`));
  const left = ` ${parts.join(c.dim(' · '))}`;
  const right = `${c.dim('F2 people · F3 skills · /help')} `;
  const gap = w - visible(left) - visible(right);
  const line = gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : fit(left, w);
  // a strip of its own: a darker background, kept under every colour change
  if (!process.env.NO_COLOR && process.stdout.isTTY) {
    const bg = '\x1b[48;5;236m';
    return `${bg}${line.replaceAll('\x1b[0m', `\x1b[0m${bg}`)}${' '.repeat(Math.max(0, w - visible(line)))}\x1b[0m`;
  }
  return line;
}
