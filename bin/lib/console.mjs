// `lgih` on its own: the office in your terminal. Everyone's work streams past
// above where you type, in their own colours and kept short (what they say, one
// line of steps, errors); a status bar sits at the bottom, F2 opens People
// (engines, models, hiring), F3 Skills and F6 Settings. What you type goes to them:
//   @dana fix the login bug        to Dana (or to a team, by its name)
//   @dana @rick look at this        to both
//   just text                       to whoever you last talked to (/to changes it)
//   /approve, /pitch approve, ...   the same commands as lgih's, with a slash
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { HOME, Said } from './client.mjs';
import { folderHere, pickFree, parse, run, words } from './commands.mjs';
import { c, modelText, needsYou, resumeLines, who } from './render.mjs';
import { deleteTeamPanel, newTeamPanel, peoplePanel, settingsPanel, skillsPanel } from './panels.mjs';
import { createBand } from './tiles.mjs';
import { createLive } from './live.mjs';
import { createScreen, fit, visible } from './screen.mjs';
import { follow } from './watch.mjs';

/** The office's own notes worth a place in a tile's preview. */
const WORTH = /ready for review|merged|shipped|hold|stopped|signed out|limit|failed|error|couldn/i;

const BUSY = new Set(['thinking', 'reading', 'writing', 'running', 'talking', 'done', 'collecting']);

const HISTORY = path.join(HOME, 'history');
const HELP = `${c.bold('Talking')}
  @<agent> <message>        to someone (a team's name: the whole team; @all: everyone)
  <message>                 to whoever you last talked to       /to <agent>  to someone else
  /task <message>           a job for whoever is free (or someone new)
${c.bold('Seeing')}
  /status   /log <agent> [-n 40]   /watch <agent|team|all>   /detail (everything, or short again)
  ctrl+o or /more [agent]   the last thing cut short (a very long message, an error), in full
${c.bold('Teams')}
  The tiles at the top: the whole office, each team, and + new team. Click one (or F4 / shift+F4,
  alt+1..9) to switch to that terminal: you see that team's work, and what you type goes to the team.
  F5 or /team new          a new team in a few keys: name, how many, engine and model
  F7, the × on its tile, or /team delete   delete a team; its people stay, or go too
  /view <team|office>      switch without the mouse (shift+drag selects text while the mouse is on)
${c.bold('Panels')}
  F2 or /people    who works here: engines, models, ideas, hire, let go
  F3 or /skills [agent]    what someone may use
  F6 or /settings  every setting: engines and accounts (+ GPT, + Gemini, another account, API keys),
                   new hires, approvals, theme, pace and usage, the terminal, closing
${c.bold('Deciding')}
  /approve [agent]   /deny [agent]   /answer <agent> <answer>   /pitch [approve|reject|instead ...]
${c.bold('People')}
  /hire [--engine e] [--model m]   /hold /reopen /stop /fire <agent>   /team (or /teams) ...   /engines   /auto on|off
  /resume [agent]   the command that picks their conversation up in a terminal
  /pitches on|off   on: what they'd start on waits for your OK; off (the default): they start straight away
  /warm on|off [--minutes 55] [--hours 12]   keep idle agents' Claude caches warm (off by default)
  /show (the window)   /clear   /help   /quit (or Ctrl+D)`;

/** Other words for a command. */
const ALIAS = { teams: 'team', go: 'view' };

/** The console's own commands, and lgih's (which it runs with a slash). */
const OWN = ['help', 'quit', 'exit', 'to', 'watch', 'detail', 'quiet', 'clear', 'task', 'people', 'skills', 'settings', 'more', 'view'];
const LGIH = ['status', 'log', 'approve', 'deny', 'answer', 'pitch', 'pitches', 'hire', 'hold', 'reopen', 'stop', 'fire', 'team', 'engines', 'model', 'engine', 'ideas', 'auto', 'warm', 'show', 'tell', 'resume'];

export async function startConsole(office) {
  let target = null;
  let only = [];
  let brief = true;
  /** What the status bar shows, kept up to date from the office's events. */
  const first = await office.call('status');
  const state = { agents: first.agents, teams: first.teams, approvals: first.approvals, pitch: first.pitch, shipped: first.shipped, pace: first.pacer, autoApprove: first.autoApprove };
  /** The terminal being shown: null for the whole office, or a team's name. */
  let view = null;
  /** The last person talked to, for when the office's terminal is shown again. */
  let person = null;
  /** Each terminal's last couple of lines, for its tile ('' is the whole office's). */
  const previews = new Map();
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
  const band = createBand({
    current: () => view,
    tiles: () => tilesOf(state, previews),
    left: (hidden) => {
      const t = view && state.teams.find((x) => x.name === view);
      return [
        `${c.bold('Letting Go Is Hard')} ${c.dim(office.version)}`,
        t ? `${c.cyan('▸')} ${c.bold(t.name)} ${c.dim(`${t.manager} leads ${t.workers.join(', ')}`)}` : `${c.cyan('▸')} ${c.bold('Office')} ${c.dim('everyone')}`,
        c.dim(t ? 'typing goes to the team' : '@name to talk · /help'),
        c.dim(`click a tile · F4 · F5 new · F7 delete${hidden ? ` · ${hidden} more` : ''}`),
      ];
    },
  });
  const screen = createScreen({ bar: (w) => statusBar(state, w), live: () => live.lines(), band });

  const names = () => [...(latest?.agents() ?? []).map((a) => a.name.toLowerCase()), ...(latest?.teams() ?? []).map((t) => t.name.toLowerCase()), 'all'];

  // ---- the mouse: clicks on the tiles. What's typed goes to readline through `input`, with the
  // mouse's own reports taken out first (readline would type them into the line)
  const input = new PassThrough();
  const keys = process.stdin;
  Object.assign(input, {
    isTTY: !!keys.isTTY,
    setRawMode(on) {
      keys.setRawMode?.(on);
      return input;
    },
  });
  let carry = '';
  keys.on('data', (chunk) => {
    let s = carry + chunk.toString('utf8');
    carry = '';
    s = s.replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, kind) => {
      onMouse(Number(b), Number(x), Number(y), kind === 'M');
      return '';
    });
    // a report cut in two by the read: the rest comes with the next one
    const cut = /\x1b\[<[\d;]*$/.exec(s);
    if (cut) {
      carry = cut[0];
      s = s.slice(0, cut.index);
    }
    if (s) input.write(s);
  });
  keys.on('end', () => input.end());
  const mouseOn = screen.tty && !process.env.LGIH_NO_MOUSE;
  let mouseIs = false;
  let mouseTimer = null;
  /** Report clicks (and the wheel) to the console, or give the mouse back to the terminal. */
  const mouse = (on) => {
    if (!mouseOn || on === mouseIs) return;
    mouseIs = on;
    process.stdout.write(on ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  };
  /** After the wheel, the terminal scrolls its own history until a key is pressed (or a while has passed). */
  const mouseBack = () => {
    clearTimeout(mouseTimer);
    mouseTimer = null;
    mouse(true);
  };
  function onMouse(button, x, y, press) {
    // the wheel: let the terminal scroll back, the way it would without the console
    if (button >= 64) {
      mouse(false);
      clearTimeout(mouseTimer);
      mouseTimer = setTimeout(mouseBack, 15_000);
      return;
    }
    if (!press || (button & 3) !== 0) return;
    const key = band.hit(x, y);
    if (key === undefined) return;
    if (band.closeAt(x, y)) return openDeleteTeam(key);
    if (key === 'new') return openNewTeam();
    void setView(key);
  }

  const rl = readline.createInterface({
    input,
    terminal: !!keys.isTTY,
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
    const room = (process.stdout.rows || 24) - screen.top - 4;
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
    teams: () => state.teams,
    view: (name) => void setView(name),
    /** Off a team's terminal (it's about to go), if that's the one being shown. */
    leave: (name) => (view === name ? setView(null) : undefined),
    get engines() {
      return engines;
    },
    print,
    refresh: () => screen.refresh(),
    /** The engines again (one was just added): People and the new-team panel offer it. */
    reload: loadEngines,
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
  function openSettings() {
    open(settingsPanel(ui));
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
    // what a sign-in prints (the page to open, a code to type): to the settings panel, or into the stream
    if (event === 'signin') {
      if (screen.panel?.signinLine) screen.panel.signinLine(data);
      else print(`${c.dim('sign-in:')} ${/https?:\/\//.test(data.line) ? c.cyan(data.line) : data.line}`);
      return;
    }
    if (event === 'line') {
      const said = previewOf(data);
      if (!said) return;
      const team = state.agents.find((a) => a.id === data.agent)?.team ?? null;
      for (const key of team ? ['', team] : ['']) previews.set(key, [...(previews.get(key) ?? []), said].slice(-2));
      return screen.draw();
    }
    if (event === 'agents') state.agents = data;
    else if (event === 'teams') {
      state.teams = data;
      // a team that's gone: back to the whole office
      if (view && !data.some((t) => t.name === view)) void setView(null);
      screen.reband();
    } else if (event === 'approvals') state.approvals = data;
    else if (event === 'pitch') state.pitch = data;
    else if (event === 'shipped') state.shipped = data;
    else if (event === 'pace') state.pace = data;
    else if (event === 'autoapprove') state.autoApprove = data;
    else return;
    sync();
  });

  screen.start();
  // clicks on the tiles come to the console (shift+drag still selects text in most terminals)
  mouse(true);
  print(`${c.bold('Letting Go Is Hard')} ${c.dim(`${office.version} · @name to talk to someone · F2 people · F3 skills · F6 settings · /help · Ctrl+D to leave`)}`);
  print(peopleLines(first, engines));
  redraw();

  // the panels and their keys go before readline's: while one is open, readline doesn't hear a thing
  const theirs = input.listeners('keypress');
  input.removeAllListeners('keypress');
  input.on('keypress', (str, key) => {
    mouseBack();
    try {
      if (screen.panel) return screen.panel.key(str, key ?? {});
      if (key?.name === 'f2') return openPeople();
      if (key?.name === 'f3') return openSkills();
      if (key?.name === 'f4') return void step(key.shift ? -1 : 1);
      if (key?.name === 'f5') return openNewTeam();
      if (key?.name === 'f7') return openDeleteTeam();
      if (key?.name === 'f6') return openSettings();
      // alt+1..9: that tile
      if (key?.meta && /^[1-9]$/.test(key.name ?? str ?? '')) return void pick(Number(key.name ?? str) - 1);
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
  process.on('exit', () => {
    mouse(false);
    screen.end();
  });

  office.onClose(() => {
    if (screen.panel) screen.close();
    print(c.red('The office closed.'));
    screen.end();
    process.exit(0);
  });

  function openNewTeam(name) {
    void loadEngines().then(() => screen.refresh());
    open(newTeamPanel(ui, name));
  }

  /** Delete a team: the one named (or the start of its name), or the one being shown, or the first. */
  function openDeleteTeam(name) {
    if (!state.teams.length) return print(c.dim('There’s no team to delete. F5 makes one.'));
    const key = String(name ?? view ?? '').toLowerCase();
    const t = key ? state.teams.find((x) => x.name.toLowerCase() === key) ?? state.teams.find((x) => x.name.toLowerCase().startsWith(key)) : state.teams[0];
    if (!t) throw new Said(`No team called “${name}” (there’s ${state.teams.map((x) => x.name).join(', ')}).`);
    // a click can come while another panel is open: that one closes first
    if (screen.panel) ui.close();
    open(deleteTeamPanel(ui, t.name));
  }

  /** The last lines of everyone in a terminal (a team, or the whole office), oldest first, as the stream has them. */
  async function recent(key, n = 40) {
    const people = state.agents.filter((a) => !key || a.team === key);
    const logs = await Promise.all(people.map((a) => office.call('log', { agent: a.id, lines: n }).catch(() => null)));
    return logs
      .filter(Boolean)
      .flatMap((l) => l.term.map((entry) => ({ agent: l.agent, name: l.name, entry })))
      .sort((x, y) => x.entry.n - y.entry.n)
      .slice(-n);
  }

  /**
   * Show another terminal: the whole office (null) or a team's. Its recent lines
   * come back on a clean screen, the stream shows only its people from then on,
   * and plain text goes to the team (the office's: to whoever you last talked to).
   */
  async function setView(key) {
    if (screen.panel) ui.close();
    if (key !== view) {
      if (key) {
        if (target && !state.teams.some((x) => x.name === target)) person = target;
        target = key;
      } else target = person;
      view = key;
      only = key ? [key] : [];
    }
    await watchAgain();
    screen.wipe();
    keyed.clear();
    screen.draw();
    const t = key && state.teams.find((x) => x.name === key);
    print(c.dim(t ? `── ${t.name}: ${t.manager} leads ${t.workers.join(', ')}. What you type goes to the team. ──` : '── The whole office. @name to talk to someone. ──'));
    latest.replay(await recent(key));
    redraw();
  }
  /** The next terminal along (or the one before): the office, then each team. */
  const step = (d) => {
    const keys_ = [null, ...state.teams.map((x) => x.name)];
    return setView(keys_[(keys_.indexOf(view) + d + keys_.length) % keys_.length]);
  };
  /** The tile at a place (alt+1 is the first). */
  const pick = (i) => {
    const all = [null, ...state.teams.map((x) => x.name), 'new'];
    if (i >= all.length) return;
    return all[i] === 'new' ? openNewTeam() : setView(all[i]);
  };
  /** The tiles say what each terminal said last, from the start. */
  void recent(null, 60).then((list) => {
    for (const d of list) {
      const said = previewOf(d);
      if (!said) continue;
      const team = state.agents.find((a) => a.id === d.agent)?.team ?? null;
      for (const key of team ? ['', team] : ['']) previews.set(key, [...(previews.get(key) ?? []), said].slice(-2));
    }
    screen.draw();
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
        case 'view': {
          const key = (rest.join(' ') || 'office').replace(/^@/, '').toLowerCase();
          if (['office', 'all', 'everyone'].includes(key)) return setView(null);
          const t = state.teams.find((x) => x.name.toLowerCase() === key) ?? state.teams.find((x) => x.name.toLowerCase().startsWith(key));
          if (!t) throw new Said(`No team called “${rest.join(' ')}”${state.teams.length ? ` (there’s ${state.teams.map((x) => x.name).join(', ')})` : ': F5 makes one'}.`);
          return setView(t.name);
        }
        case 'people':
          return openPeople();
        case 'skills':
          return openSkills(rest[0]);
        case 'settings':
          return openSettings();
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
          // a new team with nothing said about it: the panel asks
          if (cmd === 'team' && ['new', 'create'].includes(rest[0]) && !rest.some((r) => r.startsWith('--'))) return openNewTeam(rest.slice(1).join(' '));
          // deleting one: the panel asks whether its people stay
          if (cmd === 'team' && ['delete', 'remove', 'rm'].includes(rest[0]) && !rest.some((r) => r.startsWith('--'))) return openDeleteTeam(rest.slice(1).join(' ').replace(/^@/, '') || undefined);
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
  mouse(false);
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


/** A terminal line as a tile shows it: one short line, or '' for nothing worth it. */
function previewOf({ name, entry: e }) {
  const one = (s) => String(s ?? '').replace(/^\(This is about the project at [^)]*\)\s*/, '').replace(/\s+/g, ' ').trim();
  switch (e.k) {
    case 'text':
      return `${who(name)} ${one(e.text)}`;
    case 'tool':
      return `${who(name)} ${c.green('●')} ${e.name}${e.arg ? c.dim(` ${one(e.arg)}`) : ''}`;
    case 'user':
      return e.from ? `${who(e.from)}${c.dim('→')}${who(name)} ${one(e.text)}` : `${c.dim('you→')}${who(name)} ${one(e.text)}`;
    case 'out':
      return e.error ? `${who(name)} ${c.red(`⎿ ${one(e.text)}`)}` : '';
    case 'note':
      return WORTH.test(e.text) ? `${who(name)} ${c.dim(one(e.text))}` : '';
    default:
      return '';
  }
}

/** The tiles: the whole office, each team, and the one that makes a new team. */
function tilesOf(st, previews) {
  const status = (people) => {
    const busy = people.filter((a) => BUSY.has(a.activity)).length;
    const needs = people.some((a) => a.needsYou);
    return {
      needs,
      status: needs ? c.yellow('▲ needs you') : busy ? c.green(`● ${busy} working`) : people.length ? c.dim(`${people.length} free`) : c.dim('nobody yet'),
    };
  };
  return [
    { key: null, title: 'Office', lines: previews.get('') ?? [], ...status(st.agents) },
    ...st.teams.map((t) => ({ key: t.name, title: t.name, lines: previews.get(t.name) ?? [], ...status(st.agents.filter((a) => a.team === t.name)) })),
    { key: 'new' },
  ];
}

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
  const right = `${c.dim('F2 people · F3 skills · F6 settings · /help')} `;
  const gap = w - visible(left) - visible(right);
  const line = gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : fit(left, w);
  // a strip of its own: a darker background, kept under every colour change
  if (!process.env.NO_COLOR && process.stdout.isTTY) {
    const bg = '\x1b[48;5;236m';
    return `${bg}${line.replaceAll('\x1b[0m', `\x1b[0m${bg}`)}${' '.repeat(Math.max(0, w - visible(line)))}\x1b[0m`;
  }
  return line;
}
