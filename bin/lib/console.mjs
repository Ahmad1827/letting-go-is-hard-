// `lgih` on its own: the office in your terminal. Everyone's work streams past
// above where you type, in their own colours, and what you type goes to them:
//   @dana fix the login bug        to Dana (or to a team, by its name)
//   @dana @rick look at this        to both
//   just text                       to whoever you last talked to (/to changes it)
//   /approve, /pitch approve, ...   the same commands as lgih's, with a slash
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { HOME, Said } from './client.mjs';
import { pickFree, parse, run, words } from './commands.mjs';
import { c, statusTable, who } from './render.mjs';
import { follow } from './watch.mjs';

const HISTORY = path.join(HOME, 'history');
const HELP = `${c.bold('Talking')}
  @<agent> <message>        to someone (a team's name: the whole team; @all: everyone)
  <message>                 to whoever you last talked to       /to <agent>  to someone else
  /task <message>           a job for whoever is free (or someone new)
${c.bold('Seeing')}
  /status   /log <agent> [-n 40]   /watch <agent|team|all>   /quiet (less chatter)
${c.bold('Deciding')}
  /approve [agent]   /deny [agent]   /answer <agent> <answer>   /pitch [approve|reject|instead ...]
${c.bold('People')}
  /hire [--engine e] [--model m]   /hold /reopen /stop /fire <agent>   /team ...   /engines   /auto on|off
  /show (the window)   /clear   /help   /quit (or Ctrl+D)`;

/** The console's own commands, and lgih's (which it runs with a slash). */
const OWN = ['help', 'quit', 'exit', 'to', 'watch', 'quiet', 'clear', 'task'];
const LGIH = ['status', 'log', 'approve', 'deny', 'answer', 'pitch', 'hire', 'hold', 'reopen', 'stop', 'fire', 'team', 'engines', 'model', 'engine', 'ideas', 'auto', 'show', 'tell'];

export async function startConsole(office) {
  let target = null;
  let only = [];
  let quiet = false;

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

  const names = () => [...(latest?.agents() ?? []).map((a) => a.name.toLowerCase()), ...(latest?.teams() ?? []).map((t) => t.name.toLowerCase()), 'all'];
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    history,
    historySize: 500,
    completer(line) {
      const word = line.split(/\s+/).pop() ?? '';
      const pool = word.startsWith('@') ? names().map((n) => `@${n}`) : word.startsWith('/') ? [...OWN, ...LGIH].map((x) => `/${x}`) : names();
      const hits = pool.filter((x) => x.startsWith(word.toLowerCase()));
      return [hits.length ? hits : pool, word];
    },
  });
  const prompt = () => rl.setPrompt(`${target ? who(target) : c.bold('office')}${c.dim('›')} `);

  /** Draw the prompt (with whatever they've typed so far) over the line it's on, never twice. */
  const redraw = () => {
    prompt();
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    rl.prompt(true);
  };
  /** Show something above where they're typing, keeping what they've typed. */
  const print = (text) => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    process.stdout.write(`${text}\n`);
    redraw();
  };

  let latest = null;
  const watchAgain = async () => {
    latest?.stop();
    latest = await follow(office, print, { only, quiet });
  };
  await watchAgain();

  console.log(`${c.bold('Letting Go Is Hard')} ${c.dim(`(${office.version}) · @name to talk to someone · /help · Ctrl+D to leave`)}`);
  const s = await office.call('status');
  console.log(statusTable(s));
  redraw();

  office.onClose(() => {
    print(c.red('The office closed.'));
    process.exit(0);
  });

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
    if (line.startsWith('/')) {
      const [cmd, ...rest] = words(line.slice(1));
      switch (cmd) {
        case 'help':
        case '?':
          return print(HELP);
        case 'quit':
        case 'exit':
          return rl.close();
        case 'clear':
          return process.stdout.write('\x1b[2J\x1b[H');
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
        case 'quiet':
          quiet = !quiet;
          await watchAgain();
          return print(c.dim(quiet ? 'Less chatter: the office’s own notes are left out.' : 'Everything again.'));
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
  console.log(c.dim('Bye. The office carries on.'));
  office.close();
  process.exit(0);
}

/** The project the console was started in, when it looks like one: what messages are about. */
let here;
function projectHere(st) {
  if (here !== undefined) return here || undefined;
  const cwd = process.cwd();
  const root = st.projectsRoot;
  const inRoot = root && cwd !== root && cwd.startsWith(root + path.sep);
  // a repo's .git is a folder, or a file in a worktree
  here = inRoot || existsSync(path.join(cwd, '.git')) ? cwd : '';
  return here || undefined;
}

