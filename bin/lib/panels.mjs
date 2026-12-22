// The console's panels, opened above the status bar and worked with the
// keyboard: People (who works here, on what engine and model; hire, let go),
// Skills (what one of them may use), New team, Delete team and Settings. Each is {height(), lines(width), key()}.
import { c, resumeLines, who } from './render.mjs';
import { fit, pad } from './screen.mjs';

const MAX_ROWS = 10;
const BUSY = new Set(['thinking', 'reading', 'writing', 'running', 'talking', 'done', 'collecting']);

/** A list's visible slice: `rows` of it, keeping `at` in view. */
function slice(list, at, rows) {
  const top = Math.max(0, Math.min(at - Math.floor(rows / 2), list.length - rows));
  return { top, items: list.slice(top, top + rows) };
}

const title = (text, right = '') => `${c.bold(text)}${right ? `  ${c.dim(right)}` : ''}`;
const keys = (...pairs) => c.dim(pairs.map(([k, what]) => `${c.bold(k)}${c.dim(` ${what}`)}`).join(c.dim('  ')));

/**
 * People: ↑↓ to choose, ←→ their model, e their engine, i ideas, s skills,
 * x (twice) to let them go, + to hire, Enter to talk to them.
 * `ui` is the console: {office, agents(), engines, print, close, skills(agent), talkTo(name), refresh}.
 */
export function peoplePanel(ui) {
  let at = 0;
  let confirm = null;
  let flash = '';
  /** Changes made here, shown at once and sent when the keys stop (one note in their terminal, not one a press). */
  const pending = new Map();
  let timer = null;

  const rows = () => [...ui.agents(), { hire: true }];
  const engineOf = (a) => ui.engines.find((e) => e.id === (pending.get(a.id)?.engine ?? a.engineId)) ?? ui.engines.find((e) => e.name === a.engine);
  const modelOf = (a) => pending.get(a.id)?.model ?? a.model ?? '';
  const modelName = (e, m) => (!m ? 'default model' : e?.labels?.[m] || m);

  function send() {
    clearTimeout(timer);
    timer = null;
    const all = [...pending];
    pending.clear();
    for (const [id, ch] of all) {
      // a new engine starts on its default model: the model goes after it
      if (ch.engine) ui.office.call('engine', { agent: id, engine: ch.engine }).catch((e) => ui.print(c.red(e.message)));
      if (ch.model !== undefined) ui.office.call('model', { agent: id, model: ch.model }).catch((e) => ui.print(c.red(e.message)));
    }
  }
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(send, 800);
  };

  function change(a, what) {
    const ch = pending.get(a.id) ?? {};
    pending.set(a.id, { ...ch, ...what });
    later();
  }

  return {
    height: () => Math.min(rows().length, MAX_ROWS) + 2,
    lines(w) {
      const list = rows();
      at = Math.min(at, list.length - 1);
      const agents = ui.agents();
      const busy = agents.filter((a) => BUSY.has(a.activity)).length;
      const out = [title('People', `${agents.length} here · ${busy} working`)];
      const { top, items } = slice(list, at, MAX_ROWS);
      items.forEach((a, i) => {
        const here = top + i === at;
        const mark = here ? c.cyan('›') : ' ';
        if (a.hire) return out.push(`${mark} ${here ? c.bold('+ hire someone') : c.dim('+ hire someone')}`);
        const e = engineOf(a);
        const m = modelOf(a);
        const changed = pending.has(a.id) ? c.yellow('•') : ' ';
        const extras = [a.ideas ? 'ideas' : '', a.skills?.length ? `${a.skills.length} skill${a.skills.length > 1 ? 's' : ''}` : '', a.team ? a.team : ''].filter(Boolean).join(' · ');
        const line = `${mark} ${pad(who(a.name), 9)} ${pad(c.dim(a.doing), 18)} ${pad(e?.name ?? a.engine, 14)} ${pad(here ? c.bold(`‹ ${modelName(e, m)} ›`) : modelName(e, m), 22)}${changed} ${c.dim([extras, here && e?.account ? e.account : ''].filter(Boolean).join(' · '))}`;
        out.push(fit(line, w));
      });
      const sel = list[at];
      let hint;
      if (flash) hint = flash;
      else if (confirm) hint = c.yellow(`x again lets ${confirm.name} go · any other key keeps them`);
      else if (sel?.hire) hint = keys(['enter', 'hire'], ['esc', 'close']);
      else hint = keys(['↑↓', 'choose'], ['←→', 'model'], ['e', 'engine'], ['i', 'ideas'], ['s', 'skills'], ['enter', 'talk'], ['x', 'let go'], ['+', 'hire'], ['esc', 'close']);
      out.push(hint);
      return out;
    },
    key(str, key = {}) {
      const list = rows();
      const sel = list[at];
      flash = '';
      const wasConfirm = confirm;
      confirm = null;
      const name = key.name;
      if (name === 'escape' || (key.ctrl && name === 'c') || name === 'q' || name === 'f2') {
        send();
        return ui.close();
      }
      if (name === 'up' || name === 'k') at = (at - 1 + list.length) % list.length;
      else if (name === 'down' || name === 'j' || name === 'tab') at = (at + 1) % list.length;
      else if (str === '+' || (sel?.hire && name === 'return')) {
        flash = c.dim('Hiring…');
        ui.office
          .call('hire', {})
          .then((r) => {
            flash = `${c.green('✓')} ${who(r.name)} is on the way up`;
            ui.refresh();
          })
          .catch((e) => {
            flash = c.red(e.message);
            ui.refresh();
          });
      } else if (sel && !sel.hire) {
        const e = engineOf(sel);
        if (name === 'left' || name === 'right' || name === 'h' || name === 'l') {
          const options = ['', ...(e?.models ?? [])];
          const now = Math.max(0, options.indexOf(modelOf(sel)));
          const step = name === 'left' || name === 'h' ? -1 : 1;
          change(sel, { model: options[(now + step + options.length) % options.length] });
        } else if (name === 'e') {
          if (ui.engines.length < 2) flash = c.dim('There’s one engine: F6 Settings adds GPT or Gemini in one key.');
          else {
            const i = ui.engines.indexOf(e);
            change(sel, { engine: ui.engines[(i + 1) % ui.engines.length].id, model: '' });
          }
        } else if (name === 'i') {
          ui.office.call('ideas', { agent: sel.id, on: !sel.ideas }).catch((er) => ui.print(c.red(er.message)));
          flash = sel.ideas ? `${who(sel.name)} waits to be told what to do` : `${who(sel.name)} comes up with ideas when there’s nothing to do`;
        } else if (name === 's') {
          send();
          return ui.skills(sel);
        } else if (name === 'return') {
          send();
          ui.talkTo(sel.name);
          return ui.close();
        } else if (name === 'x' || name === 'delete') {
          if (wasConfirm?.id === sel.id) {
            ui.office.call('fire', { agent: sel.id }).catch((er) => ui.print(c.red(er.message)));
            flash = `${who(sel.name)} is packing up`;
          } else confirm = sel;
        }
      }
      ui.refresh();
    },
    /** Closing some other way still sends what was changed. */
    done: send,
  };
}

/**
 * Skills for one agent: type to filter, ↑↓ to move, space to pick, Enter to
 * save, Esc to leave them as they were.
 */
export function skillsPanel(ui, agent) {
  let all = null;
  let error = null;
  let chosen = new Set(agent.skills ?? []);
  /** What they had when it opened: on top, and staying put while things are picked. */
  let had = new Set(chosen);
  let filter = '';
  let at = 0;

  ui.office
    .call('skills', { agent: agent.id })
    .then((r) => {
      all = r.skills;
      error = r.error;
      chosen = new Set(r.chosen);
      had = new Set(r.chosen);
      ui.refresh();
    })
    .catch((e) => {
      all = [];
      error = e.message;
      ui.refresh();
    });

  const shown = () => {
    const q = filter.toLowerCase();
    return (all ?? []).filter((s) => `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(q)).sort((a, b) => Number(had.has(b.id)) - Number(had.has(a.id)));
  };
  const listRows = () => (all?.length ? Math.min(MAX_ROWS, Math.max(shown().length, 1)) : 1);

  return {
    height: () => listRows() + 2,
    lines(w) {
      const picked = chosen.size ? `${chosen.size} picked` : 'none picked: any skill that fits';
      const out = [title(`Skills for ${agent.name}`, `${picked}${filter ? ` · filter: ${filter}` : ''}`)];
      if (!all) out.push(c.dim('Looking at what’s installed…'));
      else if (!all.length) out.push(error ? c.red(`Couldn’t list the skills: ${error}`) : c.dim('No skills installed yet: add some to Claude Code and they show up here.'));
      else {
        const list = shown();
        at = Math.max(0, Math.min(at, list.length - 1));
        if (!list.length) out.push(c.dim('Nothing matches.'));
        const { top, items } = slice(list, at, MAX_ROWS);
        items.forEach((s, i) => {
          const here = top + i === at;
          const box = chosen.has(s.id) ? c.green('[x]') : c.dim('[ ]');
          out.push(fit(`${here ? c.cyan('›') : ' '} ${box} ${pad(here ? c.bold(s.name) : s.name, 26)} ${c.dim(s.description.replace(/\s+/g, ' '))}`, w));
        });
      }
      out.push(all?.length ? keys(['type', 'filter'], ['↑↓', 'move'], ['space', 'pick'], ['enter', 'save'], ['esc', 'cancel']) : keys(['esc', 'close']));
      return out;
    },
    key(str, key = {}) {
      const name = key.name;
      if (name === 'escape' || (key.ctrl && name === 'c') || name === 'f3') return ui.close();
      if (!all?.length) {
        if (name === 'return') ui.close();
        return;
      }
      const list = shown();
      if (name === 'up') at = Math.max(0, at - 1);
      else if (name === 'down' || name === 'tab') at = Math.min(list.length - 1, at + 1);
      else if (name === 'pageup') at = Math.max(0, at - MAX_ROWS);
      else if (name === 'pagedown') at = Math.min(list.length - 1, at + MAX_ROWS);
      else if (name === 'space') {
        const s = list[at];
        if (s) chosen.has(s.id) ? chosen.delete(s.id) : chosen.add(s.id);
      } else if (name === 'backspace') {
        filter = filter.slice(0, -1);
        at = 0;
      } else if (name === 'return') {
        const skills = [...chosen];
        const names = skills.map((id) => all.find((s) => s.id === id)?.name ?? id);
        ui.office
          .call('skills.set', { agent: agent.id, skills })
          .then(() => ui.print(`${c.green('✓')} ${who(agent.name)}${c.dim(names.length ? ` uses ${names.join(', ')}` : ' uses any skill that fits')}`))
          .catch((e) => ui.print(c.red(e.message)));
        return ui.close();
      } else if (str && str.length === 1 && !key.ctrl && !key.meta && str >= ' ') {
        filter += str;
        at = 0;
      }
      ui.refresh();
    },
  };
}

/** Names a new team gets when it isn't given one: the first not taken. */
const TEAM_NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliett', 'Kilo', 'Lima'];

/**
 * A new team in a few keys: its name (type it), then a row for each seat (the
 * lead, then the workers), each with its own engine and model, so one team can
 * mix Opus, Sonnet, GPT and Gemini. ←→ changes a seat's model, e its engine, +
 * adds a seat (like the one before), x takes one away. A free person who isn't
 * on a team and already works on a seat's engine and model takes that seat;
 * anyone else is hired for it. Enter makes it, and the console switches to its
 * terminal (`ui.view(name)`).
 * `ui` is the console: {office, agents(), teams(), engines, print, close, refresh, view(name)}.
 */
export function newTeamPanel(ui, given = '') {
  const taken = new Set(ui.teams().map((t) => t.name.toLowerCase()));
  let name = given || TEAM_NAMES.find((n) => !taken.has(n.toLowerCase())) || `Team ${ui.teams().length + 1}`;
  /** Typed over the suggestion: the first key replaces it (a name given with /team new is kept). */
  let typed = !!given;
  const first = ui.engines.find((e) => e.default) ?? ui.engines[0];
  /** The seats: the lead first. A model of '' is the engine's own default. */
  const seats = [0, 1, 2].map(() => ({ engine: first?.id ?? '', model: '' }));
  let freeFirst = true;
  /** 0 is the name, then a row per seat, then who, then the button. */
  let field = 0;
  let flash = '';
  let making = false;
  const MAX_SEATS = 8;

  const engineOf = (id) => ui.engines.find((e) => e.id === id);
  const modelName = (e, m) => (!m ? 'default model' : e?.labels?.[m] || m);
  const seatRow = (i) => 1 + i;
  const whoRow = () => 1 + seats.length;
  const makeRow = () => 2 + seats.length;
  const rows = () => 3 + seats.length;
  const seatAt = () => (field >= 1 && field <= seats.length ? field - 1 : -1);

  /** Who takes each seat: a free person on that engine and model, or nobody (someone's hired). */
  function fill() {
    const pool = freeFirst ? ui.agents().filter((a) => !a.team && !BUSY.has(a.activity) && !a.needsYou) : [];
    return seats.map((s) => {
      const i = pool.findIndex((a) => (a.engineId ?? '') === s.engine && (a.model ?? '') === s.model);
      return i < 0 ? null : pool.splice(i, 1)[0];
    });
  }

  async function make() {
    if (making) return;
    const title = name.trim();
    if (!title) {
      flash = c.red('Give it a name.');
      return ui.refresh();
    }
    if (taken.has(title.toLowerCase())) {
      flash = c.red(`There’s already a team called ${title}.`);
      return ui.refresh();
    }
    making = true;
    const filled = fill();
    const toHire = filled.filter((x) => !x).length;
    const people = [];
    let hired = 0;
    try {
      for (const [i, s] of seats.entries()) {
        if (filled[i]) {
          people.push(filled[i].name);
          continue;
        }
        flash = c.dim(`Hiring ${++hired} of ${toHire}…`);
        ui.refresh();
        const r = await ui.office.call('hire', { engine: s.engine || undefined, model: s.model || undefined });
        people.push(r.name);
      }
    } catch (e) {
      // the floor is full: a team of whoever there is, if that's at least a lead and one more
      if (people.length < 2) {
        making = false;
        flash = c.red(e.message);
        return ui.refresh();
      }
      ui.print(c.yellow(`${e.message} The team is the ${people.length} there are.`));
    }
    try {
      const r = await ui.office.call('team.create', { name: title, manager: people[0], workers: people.slice(1) });
      ui.close();
      const reused = filled.filter(Boolean).length;
      ui.print(`${c.green('✓')} ${c.bold(r.team)}: ${who(r.manager)} leads ${r.workers.map(who).join(', ')}${reused ? c.dim(` (${reused} who ${reused === 1 ? 'was' : 'were'} free, the rest new)`) : ''}.`);
      ui.view(r.team);
    } catch (e) {
      making = false;
      flash = c.red(e.message);
      ui.refresh();
    }
  }

  return {
    height: () => Math.min(rows(), MAX_ROWS) + 2,
    lines(w) {
      const mark = (i) => (i === field ? c.cyan('›') : ' ');
      const filled = fill();
      const out = [title('New team', 'each seat its own engine and model; you talk to the whole team')];
      out.push(`${mark(0)} ${pad(c.dim('Name'), 10)} ${field === 0 ? `${c.bold(name)}${c.cyan('▏')}` : c.bold(name)}`);
      const list = seats.map((s, i) => {
        const e = engineOf(s.engine);
        const here = seatRow(i) === field;
        const model = here ? c.bold(`‹ ${modelName(e, s.model)} ›`) : modelName(e, s.model);
        const by = `${filled[i] ? c.dim(`→ ${filled[i].name} (free)`) : c.dim('→ someone new')}${here && e?.account ? c.dim(` · ${e.account}`) : ''}`;
        return `${mark(seatRow(i))} ${pad(c.dim(i ? `Worker ${i}` : 'Lead'), 10)} ${pad(e?.name ?? s.engine, 14)} ${pad(model, 24)} ${by}`;
      });
      // a long team: the seats around the one chosen
      const at = Math.max(0, seatAt());
      const room = Math.max(1, MAX_ROWS - 3);
      const { items } = slice(list, at, Math.min(room, list.length));
      out.push(...items);
      out.push(`${mark(whoRow())} ${pad(c.dim('Who'), 10)} ${whoRow() === field ? c.bold(`‹ ${freeFirst ? 'free people first, then new hires' : 'all new hires'} ›`) : freeFirst ? 'free people first, then new hires' : 'all new hires'}`);
      out.push(`${mark(makeRow())} ${makeRow() === field ? c.bold(c.green(`[ Make the team of ${seats.length} ]`)) : c.green(`[ Make the team of ${seats.length} ]`)}`);
      const one = ui.engines.length < 2 ? c.dim(' · one engine: F6 Settings adds GPT or Gemini in one key') : '';
      out.push(flash || `${seatAt() >= 0 ? keys(['←→', 'model'], ['e', 'engine'], ['+', 'add seat'], ['x', 'remove'], ['enter', 'make']) : keys(['↑↓', 'field'], ['type', 'name'], ['enter', 'make it'], ['esc', 'cancel'])}${one}`);
      return out.map((l) => fit(l, w));
    },
    key(str, key = {}) {
      const k = key.name;
      flash = '';
      if (k === 'escape' || (key.ctrl && k === 'c') || k === 'f5') return ui.close();
      if (making) return;
      if (k === 'return') return void make();
      if (k === 'up' || (k === 'tab' && key.shift)) field = (field - 1 + rows()) % rows();
      else if (k === 'down' || k === 'tab') field = (field + 1) % rows();
      else if (field === 0) {
        if (k === 'backspace') {
          name = typed ? name.slice(0, -1) : '';
          typed = true;
        } else if (str && str.length === 1 && !key.ctrl && !key.meta && str >= ' ') {
          name = typed ? name + str : str;
          typed = true;
        }
      } else if (seatAt() >= 0) {
        const s = seats[seatAt()];
        if (k === 'left' || k === 'right') {
          const options = ['', ...(engineOf(s.engine)?.models ?? [])];
          s.model = options[(Math.max(0, options.indexOf(s.model)) + (k === 'left' ? -1 : 1) + options.length) % options.length];
        } else if (k === 'e') {
          if (ui.engines.length < 2) flash = c.dim('There’s one engine: F6 Settings adds GPT or Gemini in one key.');
          else {
            const i = ui.engines.findIndex((e) => e.id === s.engine);
            s.engine = ui.engines[(i + 1) % ui.engines.length].id;
            s.model = '';
          }
        } else if (str === '+' || k === 'insert') {
          if (seats.length >= MAX_SEATS) flash = c.dim(`${MAX_SEATS} is the most.`);
          else {
            seats.splice(seatAt() + 1, 0, { ...s });
            field++;
          }
        } else if (k === 'x' || k === 'delete' || str === '-') {
          if (seats.length <= 2) flash = c.dim('A team is a lead and at least one more.');
          else {
            seats.splice(seatAt(), 1);
            field = Math.min(field, seats.length);
          }
        }
      } else if (field === whoRow() && (k === 'left' || k === 'right' || k === 'space')) freeFirst = !freeFirst;
      ui.refresh();
    },
  };
}

/**
 * Deleting a team (F7, the × on its tile, /team delete): Enter deletes it and
 * keeps its people, ↓ Enter lets them go too, Esc leaves it all as it is.
 * ←→ picks another team.
 * `ui` is the console: {office, agents(), teams(), print, close, refresh, leave(name)}.
 */
export function deleteTeamPanel(ui, given) {
  let name = given ?? ui.teams()[0]?.name;
  let at = 0;
  let going = false;
  const team = () => ui.teams().find((t) => t.name === name);

  async function go(people) {
    going = true;
    ui.close();
    try {
      // its terminal goes with it: back to the office's first, so what's said here stays on screen
      await ui.leave(name);
      const r = await ui.office.call('team.delete', { team: name, people });
      const rest = people ? `${r.left.map((x) => who(x.name)).join(', ')} ${r.left.length === 1 ? 'is' : 'are'} packing up` : `${r.stayed.map(who).join(', ')} ${r.stayed.length === 1 ? 'is' : 'are'} still here, on their own`;
      ui.print(`${c.green('✓')} ${c.bold(r.team)} is deleted. ${rest}.`);
      const back = r.left.filter((x) => x.command);
      if (back.length) ui.print(resumeLines(back));
    } catch (e) {
      ui.print(c.red(e.message));
    }
  }

  return {
    height: () => 5,
    lines(w) {
      const t = team();
      if (!t) return [title('Delete a team'), c.dim('That team is gone already.'), '', '', keys(['esc', 'close'])];
      const people = [t.manager, ...t.workers];
      const busy = ui.agents().filter((a) => a.team === t.name && BUSY.has(a.activity)).length;
      const many = ui.teams().length > 1;
      const row = (i, text) => `${at === i ? c.cyan('›') : ' '} ${at === i ? c.bold(text) : text}`;
      return [
        `${c.bold('Delete')} ${c.bold(many ? `‹ ${t.name} ›` : t.name)}  ${c.dim(people.join(', '))}`,
        busy ? c.yellow(`${busy} ${busy === 1 ? 'is' : 'are'} working: what they’re doing stops. Their branches stay.`) : c.dim('Their branches stay.'),
        row(0, 'Delete the team, keep its people'),
        row(1, `Delete the team and let ${people.length === 1 ? people[0] : people.length === 2 ? 'both people' : `all ${people.length} people`} go`),
        keys(['enter', 'delete'], ['↑↓', 'which way'], ...(many ? [['←→', 'team']] : []), ['esc', 'keep it']),
      ].map((l) => fit(l, w));
    },
    key(str, key = {}) {
      const k = key.name;
      if (k === 'escape' || (key.ctrl && k === 'c') || k === 'q' || k === 'f7') return ui.close();
      if (going) return;
      if (k === 'up' || k === 'down' || k === 'tab') at = 1 - at;
      else if (k === 'left' || k === 'right') {
        const all = ui.teams().map((t) => t.name);
        if (all.length) name = all[(Math.max(0, all.indexOf(name)) + (k === 'left' ? -1 : 1) + all.length) % all.length];
      } else if (k === 'return') return team() ? void go(at === 1) : ui.close();
      ui.refresh();
    },
  };
}

/**
 * Settings (F6): every setting the app's Settings window has, on pages the
 * office describes (src/settingsdesk.ts): the main page, and one for each
 * engine (Enter on it). ←→ steps a choice or a number, Enter types text (a
 * key is never shown), runs an action or opens a page; each change is kept at
 * once. Esc goes back, then closes.
 * `ui` is the console: {office, print, close, refresh, reload()}.
 */
export function settingsPanel(ui) {
  let view = null;
  let error = null;
  /** The pages opened, the main one first; where the cursor was on each. */
  const stack = ['main'];
  const places = new Map();
  let at = 0;
  let flash = '';
  /** An action going on, one that wants a second Enter, and what `s` signs in. */
  let busy = false;
  let confirm = null;
  let signIn = null;
  /** A sign-in waiting for the browser, and what it printed (the page to open, a code to type). */
  let signing = false;
  let said = [];
  /** Signing in with a code: what to do when the page doesn't ask for it. */
  let codeHint = false;
  const CODE_HINT = 'Page doesn’t ask for the code? Turn on device code authorization in ChatGPT’s security settings, then open it again.';
  /** Text being typed into a row: {key, buf}. */
  let editing = null;
  /** Choices and numbers stepped and not sent yet (sent when the keys stop); a pick's choice. */
  const pending = new Map();
  const picks = new Map();
  let timer = null;
  const ROWS = 16;
  const page = () => stack.at(-1);

  const show = (v) => {
    view = v;
    error = null;
    ui.refresh();
  };
  const load = (p = page()) =>
    ui.office
      .call('settings', { page: p })
      .then(show)
      .catch((e) => {
        error = e.message;
        ui.refresh();
      });
  void load();

  const rows = () => view?.rows ?? [];
  const choosable = (r) => !!r && !['head', 'line'].includes(r.kind);
  const valueOf = (r) => (pending.has(r.key) ? pending.get(r.key) : r.value);
  const labelOf = (r, v) => r.options.find(([x]) => x === v)?.[1] ?? (v === '' || v === null ? '—' : String(v));
  const numText = (r, v) => (v === null || v === undefined ? r.blank ?? '—' : `${r.step < 1 ? Number(v.toFixed(2)) : v}${r.unit ? ` ${r.unit}` : ''}`);
  const risky = (r, v) => r.risky !== undefined && v === r.risky && v !== r.value;
  const fail = (e) => {
    flash = c.red(e.message ?? String(e));
    busy = false;
    ui.refresh();
  };

  function set(key, value) {
    const p = page();
    return ui.office
      .call('settings.set', { page: p, key, value })
      .then((v) => {
        if (page() === p) view = v;
        const r = v.rows.find((x) => x.key === key);
        flash = `${c.green('✓')} ${r ? `${r.label}: ${r.kind === 'choice' ? labelOf(r, r.value) : r.kind === 'number' ? numText(r, r.value) : r.secret ? 'saved' : r.value || '—'}` : 'Kept'}`;
        void ui.reload?.();
        ui.refresh();
      })
      .catch(fail);
  }
  function send() {
    clearTimeout(timer);
    timer = null;
    for (const [key, value] of [...pending]) {
      const r = rows().find((x) => x.key === key);
      if (r && risky(r, value)) continue;
      pending.delete(key);
      void set(key, value);
    }
  }
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(send, 700);
  };

  function step(r, by) {
    if (r.kind === 'choice') {
      const now = r.options.findIndex(([v]) => v === valueOf(r));
      const v = r.options[(Math.max(0, now) + by + r.options.length) % r.options.length][0];
      if (v === r.value) pending.delete(r.key);
      else pending.set(r.key, v);
      if (risky(r, v)) flash = c.yellow(`${labelOf(r, v)}: Enter keeps it · ← goes back`);
      return later();
    }
    if (r.kind === 'number') {
      const now = valueOf(r) ?? (by > 0 ? r.min - r.step : r.min);
      let v = Math.round((now + by * r.step) * 100) / 100;
      // past the bottom of one that can be blank: blank (no cap)
      v = v < r.min ? (r.blank ? null : r.min) : Math.min(r.max, v);
      if (v === r.value) pending.delete(r.key);
      else pending.set(r.key, v);
      return later();
    }
    if (r.kind === 'pick') {
      const i = picks.get(r.key) ?? 0;
      picks.set(r.key, (i + by + r.options.length) % r.options.length);
    }
  }

  async function act(key, value) {
    if (busy) return;
    busy = true;
    confirm = null;
    signing = key.startsWith('signin');
    if (signing) said = [];
    codeHint = key === 'signin.device';
    const p = page();
    flash = c.dim(!signing ? 'Working on it…' : key === 'signin.device' ? 'Signing in: open the page below in any browser and type the code. Esc cancels.' : 'Signing in: approve it in the browser that opens, or open the page below. Esc cancels.');
    ui.refresh();
    try {
      const r = await ui.office.call('settings.act', { page: p, key, value });
      signIn = r.signIn ? { key: r.signIn, page: p } : null;
      flash = r.ok ? c.green(r.text) : signIn ? c.yellow(r.text) : c.red(r.text);
      if (r.view.page !== p) open(r.view.page, r.view);
      else view = r.view;
      void ui.reload?.();
    } catch (e) {
      signing = false;
      return fail(e);
    }
    busy = false;
    signing = false;
    // a sign-in that worked has nothing left to open; one that didn't keeps what it said, to see why
    if (/✓/.test(flash)) said = [];
    ui.refresh();
  }

  /** `s` after something needed signing in: the quick add's harness, or this engine. */
  async function doSignIn() {
    const s = signIn;
    signIn = null;
    if (s.key.startsWith('quick:')) {
      busy = true;
      signing = true;
      said = [];
      flash = c.dim('Signing in: approve it in the browser that opens, or open the page below. Esc cancels.');
      ui.refresh();
      const r = await ui.office.call('engines.signin', { runner: s.key.slice(6) }).catch((e) => ({ ok: false, error: e.message }));
      busy = false;
      signing = false;
      if (!r.ok) return fail(new Error(r.error === 'cancelled' ? 'Signing in is cancelled.' : `Signing in didn’t finish${r.error ? `: ${r.error}` : ''}. Its engine page has Sign in with a code too.`));
      said = [];
      return act(s.key);
    }
    flash = c.dim('A sign-in page opens in your browser: approve it there…');
    ui.refresh();
    await act('signin');
  }

  function open(p, v) {
    send();
    places.set(page(), at);
    if (p === 'main') stack.splice(1);
    else stack.push(p);
    at = places.get(p) ?? 0;
    pending.clear();
    if (v) show(v);
    else {
      view = null;
      void load(p);
    }
  }
  function back() {
    send();
    places.delete(page());
    stack.pop();
    at = places.get(page()) ?? 0;
    view = null;
    void load();
  }

  function moveTo(by) {
    const list = rows();
    if (!list.some(choosable)) return;
    let i = at;
    do i = (i + by + list.length) % list.length;
    while (!choosable(list[i]));
    at = i;
  }

  function rowLine(r, here) {
    const mark = here ? c.cyan('›') : ' ';
    const label = (w = 28) => pad(c.dim(r.label), w);
    switch (r.kind) {
      case 'head':
        return `  ${c.bold(r.label)}`;
      case 'line':
        return `    ${r.tone === 'ok' ? c.green(r.label) : r.tone === 'warn' ? c.yellow(r.label) : c.dim(r.label)}`;
      case 'choice': {
        const v = labelOf(r, valueOf(r));
        return `${mark}   ${label()} ${here ? c.bold(`‹ ${v} ›`) : v}${pending.has(r.key) ? c.yellow(' •') : ''}`;
      }
      case 'number': {
        const typing = editing?.key === r.key;
        const v = typing ? `${editing.buf}${c.cyan('▏')}` : numText(r, valueOf(r));
        return `${mark}   ${label()} ${here && !typing ? c.bold(`‹ ${v} ›`) : v}${pending.has(r.key) ? c.yellow(' •') : ''}`;
      }
      case 'text': {
        if (editing?.key === r.key) return `${mark}   ${label()} ${r.secret ? '•'.repeat(editing.buf.length) : editing.buf}${c.cyan('▏')}`;
        const v = r.secret ? c.dim(r.placeholder ?? '') : r.value ? r.value : c.dim(r.placeholder ?? '—');
        return `${mark}   ${label()} ${here ? c.bold(v) : v}`;
      }
      case 'action':
        return `${mark}   ${here ? c.bold(c.green(r.label)) : c.green(r.label)}`;
      case 'pick': {
        const [, what] = r.options[picks.get(r.key) ?? 0] ?? [];
        return `${mark}   ${c.green(`+ ${r.label}`)} ${here ? c.bold(`‹ ${what} ›`) : what}`;
      }
      case 'open':
        return `${mark}   ${here ? c.bold(r.label) : r.label} ${c.dim('▸')}`;
      default:
        return '';
    }
  }

  function legend(r) {
    const nav = ['↑↓', 'choose'];
    const out = stack.length > 1 ? ['esc', 'back'] : ['esc', 'close'];
    const extra = signIn ? [['s', 'sign in']] : [];
    if (editing) return keys(['type', ''], ['enter', 'keep'], ['esc', 'cancel']);
    if (!r) return keys(out);
    if (r.kind === 'choice') return keys(nav, ['←→', 'change'], ...(risky(r, valueOf(r)) ? [['enter', 'keep']] : []), ...extra, out);
    if (r.kind === 'number') return keys(nav, ['←→', 'change'], ['0-9', 'type'], ...extra, out);
    if (r.kind === 'text') return keys(nav, ['enter', r.secret ? 'paste a new one' : 'edit'], ...extra, out);
    if (r.kind === 'action') return keys(nav, ['enter', confirm === r.key ? 'again to be sure' : 'do it'], ...extra, out);
    if (r.kind === 'pick') return keys(nav, ['←→', 'which'], ['enter', 'add it'], ...extra, out);
    return keys(nav, ['enter', 'open'], ...extra, out);
  }

  return {
    height: () => (view ? Math.min(rows().length, ROWS) : 1) + 3 + said.length + (signing && codeHint ? 1 : 0),
    lines(w) {
      const where = stack.length > 1 ? `Settings › ${view?.title ?? '…'}` : 'Settings';
      const out = [title(where, 'kept as you change them')];
      if (!view) {
        out.push(error ? c.red(error) : c.dim('Asking the office…'), '', keys(stack.length > 1 ? ['esc', 'back'] : ['esc', 'close']));
        return out.map((l) => fit(l, w));
      }
      const list = rows();
      if (!choosable(list[at])) moveTo(1);
      const { top, items } = slice(list, at, ROWS);
      items.forEach((r, i) => out.push(rowLine(r, top + i === at)));
      const sel = list[at];
      // what the sign-in printed (in full in the stream above, where a long address can wrap)
      for (const l of said) out.push(/https?:\/\//.test(l) ? c.cyan(l) : c.bold(l));
      if (signing && codeHint) out.push(c.yellow(CODE_HINT));
      out.push(flash || (confirm && sel?.key === confirm ? c.yellow(sel.confirm) : c.dim(sel?.hint ?? '')));
      out.push(signing ? keys(['esc', 'cancel signing in']) : legend(sel));
      return out.map((l) => fit(l, w));
    },
    /** A line the sign-in printed: the page to open, a code to type. */
    signinLine({ line }) {
      said = [...said, line].slice(-4);
      ui.print(`${c.dim('sign-in:')} ${/https?:\/\//.test(line) ? c.cyan(line) : line}`);
      ui.refresh();
    },
    key(str, key = {}) {
      const k = key.name;
      if (key.ctrl && k === 'c') return ui.close();
      const sel = rows()[at];
      // typing into a row
      if (editing) {
        if (k === 'escape') editing = null;
        else if (k === 'return') {
          const { key: rk, buf, number } = editing;
          editing = null;
          void set(rk, number ? (buf.trim() === '' ? null : Number(buf)) : buf);
          flash = c.dim('Saving…');
        } else if (k === 'backspace') editing.buf = editing.buf.slice(0, -1);
        else if (str && !key.ctrl && !key.meta && str >= ' ') editing.buf += str.replace(/[\r\n]+/g, ' ');
        return ui.refresh();
      }
      if (signing && (k === 'escape' || k === 'f6')) {
        flash = c.dim('Cancelling…');
        void ui.office.call('signin.cancel', {}).catch(() => {});
        return ui.refresh();
      }
      if (k === 'escape' || k === 'f6') {
        if (k === 'escape' && stack.length > 1) return back();
        send();
        return ui.close();
      }
      if (!view) return;
      // while something's being done, moving still works; doing more waits
      if (busy && !['up', 'down', 'tab', 'pageup', 'pagedown'].includes(k)) return;
      if (!busy) flash = '';
      const was = confirm;
      if (k !== 'return') confirm = null;
      if (k === 'up' || (k === 'tab' && key.shift)) moveTo(-1);
      else if (k === 'down' || k === 'tab') moveTo(1);
      else if (k === 'pageup') for (let i = 0; i < ROWS; i++) moveTo(-1);
      else if (k === 'pagedown') for (let i = 0; i < ROWS; i++) moveTo(1);
      else if (str === 's' && signIn) void doSignIn();
      else if (sel && (k === 'left' || k === 'right')) step(sel, k === 'left' ? -1 : 1);
      else if (sel?.kind === 'number' && str && /^[0-9.]$/.test(str)) editing = { key: sel.key, buf: str, number: true };
      else if (k === 'return' || k === 'space') {
        if (!sel) return;
        if (sel.kind === 'choice') {
          if (k === 'space') step(sel, 1);
          else if (pending.has(sel.key)) {
            const v = pending.get(sel.key);
            pending.delete(sel.key);
            void set(sel.key, v);
          }
        } else if (sel.kind === 'number' && k === 'return') editing = { key: sel.key, buf: '', number: true };
        else if (sel.kind === 'text' && k === 'return') editing = { key: sel.key, buf: sel.secret ? '' : sel.value ?? '' };
        else if (sel.kind === 'open') open(sel.page);
        else if (sel.kind === 'pick') void act(sel.action, sel.options[picks.get(sel.key) ?? 0]?.[0]);
        else if (sel.kind === 'action') {
          if (sel.confirm && was !== sel.key) confirm = sel.key;
          else void act(sel.key);
        }
      }
      ui.refresh();
    },
    /** Closing sends what was stepped to (a risky choice only with Enter). */
    done: send,
  };
}
