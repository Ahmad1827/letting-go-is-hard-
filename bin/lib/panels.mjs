// The console's two panels, opened above the status bar and worked with the
// keyboard: People (who works here, on what engine and model; hire, let go)
// and Skills (what one of them may use). Each is {height(), lines(width), key()}.
import { c, who } from './render.mjs';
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
        const line = `${mark} ${pad(who(a.name), 9)} ${pad(c.dim(a.doing), 18)} ${pad(e?.name ?? a.engine, 14)} ${pad(here ? c.bold(`‹ ${modelName(e, m)} ›`) : modelName(e, m), 22)}${changed} ${c.dim(extras)}`;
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
          if (ui.engines.length < 2) flash = c.dim('There’s one engine: add more in the app’s Settings → Engines.');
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
 * A new team in a few keys: its name (type it), how many people (a lead and
 * the rest), the engine and model new hires get, and whether free people who
 * aren't on a team go first. Enter makes it: hires whoever is needed, makes the
 * team, and the console switches to its terminal (`ui.view(name)`).
 * `ui` is the console: {office, agents(), teams(), engines, print, close, refresh, view(name)}.
 */
export function newTeamPanel(ui, given = '') {
  const taken = new Set(ui.teams().map((t) => t.name.toLowerCase()));
  let name = given || TEAM_NAMES.find((n) => !taken.has(n.toLowerCase())) || `Team ${ui.teams().length + 1}`;
  /** Typed over the suggestion: the first key replaces it (a name given with /team new is kept). */
  let typed = !!given;
  let size = 3;
  let engineAt = Math.max(0, ui.engines.findIndex((e) => e.default));
  let model = '';
  let freeFirst = true;
  let field = 0;
  let flash = '';
  let making = false;

  const FIELDS = ['name', 'size', 'engine', 'model', 'who', 'make'];
  const engine = () => ui.engines[engineAt];
  const modelName = (e, m) => (!m ? 'its default model' : e?.labels?.[m] || m);
  /** Free people who aren't on a team, and aren't waiting on you. */
  const free = () => ui.agents().filter((a) => !a.team && !BUSY.has(a.activity) && !a.needsYou);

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
    const people = freeFirst ? free().slice(0, size).map((a) => a.name) : [];
    const reused = people.length;
    try {
      while (people.length < size) {
        flash = c.dim(`Hiring ${people.length - reused + 1} of ${size - reused}…`);
        ui.refresh();
        const r = await ui.office.call('hire', { engine: engine()?.id, model: model || undefined });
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
      ui.print(`${c.green('✓')} ${c.bold(r.team)}: ${who(r.manager)} leads ${r.workers.map(who).join(', ')}${reused ? c.dim(` (${reused} who ${reused === 1 ? 'was' : 'were'} free, the rest new)`) : ''}.`);
      ui.view(r.team);
    } catch (e) {
      making = false;
      flash = c.red(e.message);
      ui.refresh();
    }
  }

  return {
    height: () => FIELDS.length + 2,
    lines(w) {
      const e = engine();
      const n = free().length;
      const mark = (i) => (i === field ? c.cyan('›') : ' ');
      const choice = (i, s) => (i === field ? c.bold(`‹ ${s} ›`) : s);
      const out = [title('New team', 'a lead and the rest work on it together; you talk to the whole team')];
      out.push(`${mark(0)} ${pad(c.dim('Name'), 10)} ${field === 0 ? `${c.bold(name)}${c.cyan('▏')}` : c.bold(name)}`);
      out.push(`${mark(1)} ${pad(c.dim('People'), 10)} ${choice(1, String(size))} ${c.dim(`a lead and ${size - 1} more`)}`);
      out.push(`${mark(2)} ${pad(c.dim('Engine'), 10)} ${choice(2, e?.name ?? 'Claude Code')} ${c.dim('for new hires')}`);
      out.push(`${mark(3)} ${pad(c.dim('Model'), 10)} ${choice(3, modelName(e, model))}`);
      out.push(`${mark(4)} ${pad(c.dim('Who'), 10)} ${choice(4, freeFirst ? `free people first (${n} free), then new hires` : 'all new hires')}`);
      out.push(`${mark(5)} ${field === 5 ? c.bold(c.green('[ Make the team ]')) : c.green('[ Make the team ]')}`);
      out.push(flash || keys(['↑↓', 'field'], ['←→', 'change'], ['type', 'name'], ['enter', 'make it'], ['esc', 'cancel']));
      return out.map((l) => fit(l, w));
    },
    key(str, key = {}) {
      const k = key.name;
      flash = '';
      if (k === 'escape' || (key.ctrl && k === 'c') || k === 'f5') return ui.close();
      if (making) return;
      if (k === 'return') return void make();
      if (k === 'up' || (k === 'tab' && key.shift)) field = (field - 1 + FIELDS.length) % FIELDS.length;
      else if (k === 'down' || k === 'tab') field = (field + 1) % FIELDS.length;
      else if (FIELDS[field] === 'name') {
        if (k === 'backspace') {
          name = typed ? name.slice(0, -1) : '';
          typed = true;
        } else if (str && str.length === 1 && !key.ctrl && !key.meta && str >= ' ') {
          name = typed ? name + str : str;
          typed = true;
        }
      } else if (k === 'left' || k === 'right') {
        const step = k === 'left' ? -1 : 1;
        if (FIELDS[field] === 'size') size = Math.min(8, Math.max(2, size + step));
        else if (FIELDS[field] === 'engine' && ui.engines.length) {
          engineAt = (engineAt + step + ui.engines.length) % ui.engines.length;
          model = '';
        } else if (FIELDS[field] === 'model') {
          const options = ['', ...(engine()?.models ?? [])];
          model = options[(Math.max(0, options.indexOf(model)) + step + options.length) % options.length];
        } else if (FIELDS[field] === 'who') freeFirst = !freeFirst;
      }
      ui.refresh();
    },
  };
}
