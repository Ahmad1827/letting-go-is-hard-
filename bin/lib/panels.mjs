// The console's panels, opened above the status bar and worked with the
// keyboard: People (who works here, on what engine and model; hire, let go),
// Skills (what one of them may use), New team and Settings. Each is {height(), lines(width), key()}.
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
        const by = filled[i] ? c.dim(`→ ${filled[i].name} (free)`) : c.dim('→ someone new');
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
 * Settings (F6): the AI engines, with GPT (Codex) and Gemini (Antigravity) a
 * key away, and the settings that matter day to day, each stepped through with
 * ←→ and kept at once. The office says what the rows and their choices are
 * (src/remote.ts); the app's Settings window has everything else.
 * `ui` is the console: {office, print, close, refresh, reload()}.
 */
export function settingsPanel(ui) {
  let view = null;
  let error = null;
  let at = 0;
  let flash = '';
  /** A quick add going on (its runner), and one that needs signing in first. */
  let busy = null;
  let signIn = null;
  /** Values picked here and not sent yet: sent when the keys stop, so stepping through choices is one save. */
  const pending = new Map();
  let timer = null;
  const ROWS = 14;

  const load = () =>
    ui.office
      .call('settings')
      .then((v) => {
        view = v;
        ui.refresh();
      })
      .catch((e) => {
        error = e.message;
        ui.refresh();
      });
  void load();

  /** Everything shown, in order; only quick adds and rows can be chosen. */
  function items() {
    if (!view) return [];
    return [
      { head: 'AI engines' },
      ...view.engines.map((e) => ({ engine: e })),
      ...view.quick.map((q) => ({ quick: q })),
      { head: 'How they work' },
      ...view.rows.map((r) => ({ row: r })),
    ];
  }
  const choosable = (it) => !!(it.quick || it.row);
  const valueOf = (r) => (pending.has(r.key) ? pending.get(r.key) : r.value);
  const labelOf = (r, v) => r.options.find(([x]) => x === v)?.[1] ?? String(v);
  const risky = (key, v) => key === 'approvals' && v === 'full';

  function send() {
    clearTimeout(timer);
    timer = null;
    for (const [key, value] of [...pending]) {
      if (risky(key, value)) continue;
      pending.delete(key);
      ui.office
        .call('settings.set', { key, value })
        .then((v) => {
          view = v;
          const r = v.rows.find((x) => x.key === key);
          flash = `${c.green('✓')} ${r ? `${r.label}: ${labelOf(r, r.value)}` : 'Kept'}`;
          ui.refresh();
        })
        .catch((e) => {
          flash = c.red(e.message);
          ui.refresh();
        });
    }
  }
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(send, 700);
  };

  function step(r, by) {
    const now = r.options.findIndex(([v]) => v === valueOf(r));
    const v = r.options[(Math.max(0, now) + by + r.options.length) % r.options.length][0];
    if (v === r.value) pending.delete(r.key);
    else pending.set(r.key, v);
    if (risky(r.key, v)) flash = c.yellow('Full access: nothing is checked or asked, and agents can do anything on this PC, deleting files included. Enter keeps it · ← goes back');
    later();
  }

  async function add(q) {
    if (busy) return;
    busy = q.runner;
    signIn = null;
    flash = c.dim(`Asking ${q.label} on this computer for its models…`);
    ui.refresh();
    try {
      const r = await ui.office.call('engines.add', { runner: q.runner });
      if (!r.ok) {
        if (r.why === 'signin') signIn = q;
        flash = r.why === 'signin' ? c.yellow(`${r.text} Press s to sign in (a page opens in your browser).`) : c.red(r.text);
      } else {
        view = r.view;
        const names = r.models.slice(0, 4).join(', ');
        flash = `${c.green('✓')} ${q.label} ${r.added ? 'is added' : 'is up to date'}: ${names}${r.models.length > 4 ? ` and ${r.models.length - 4} more` : ''}. Pick it per person (F2) or per seat (F5).`;
        await ui.reload?.();
      }
    } catch (e) {
      flash = c.red(e.message);
    }
    busy = null;
    ui.refresh();
  }

  async function signInTo(q) {
    flash = c.dim(`A sign-in page opens in your browser: approve it there…`);
    ui.refresh();
    const r = await ui.office.call('engines.signin', { runner: q.runner }).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) return add(q);
    flash = c.red(r.error ?? 'Signing in didn’t finish. Press s to try again.');
    ui.refresh();
  }

  function moveTo(by) {
    const list = items();
    if (!list.some(choosable)) return;
    let i = at;
    do i = (i + by + list.length) % list.length;
    while (!choosable(list[i]));
    at = i;
  }

  return {
    height: () => (view ? Math.min(items().length, ROWS) : 1) + 3,
    lines(w) {
      const out = [title('Settings', 'kept as you change them · the app’s Settings window has the rest')];
      if (!view) {
        out.push(error ? c.red(error) : c.dim('Asking the office…'), '', keys(['esc', 'close']));
        return out.map((l) => fit(l, w));
      }
      const list = items();
      if (!choosable(list[at] ?? {})) moveTo(1);
      const { top, items: shown } = slice(list, at, ROWS);
      shown.forEach((it, i) => {
        const here = top + i === at;
        const mark = here ? c.cyan('›') : ' ';
        if (it.head) return out.push(`  ${c.bold(it.head)}`);
        if (it.engine) return out.push(`    ${it.engine.line}${it.engine.default ? c.dim('  (new hires)') : ''}`);
        if (it.quick) {
          const q = it.quick;
          const text = busy === q.runner ? `… ${q.label}` : q.has ? `↻ ${q.label}: bring its models up to date` : `+ ${q.label}`;
          return out.push(`${mark}   ${here ? c.bold(c.green(text)) : c.green(text)}`);
        }
        const r = it.row;
        const v = valueOf(r);
        const shownValue = here ? c.bold(`‹ ${labelOf(r, v)} ›`) : labelOf(r, v);
        out.push(`${mark}   ${pad(c.dim(r.label), 22)} ${shownValue}${pending.has(r.key) ? c.yellow(' •') : ''}`);
      });
      const sel = list[at];
      out.push(flash || c.dim(sel?.row?.hint ?? (sel?.quick ? 'Uses the one signed in on this computer, on its plan, with every model it offers.' : '')));
      out.push(sel?.quick ? keys(['↑↓', 'choose'], ['enter', sel.quick.has ? 'update' : 'add'], ...(signIn ? [['s', 'sign in']] : []), ['esc', 'close']) : keys(['↑↓', 'choose'], ['←→', 'change'], ['enter', 'keep'], ['esc', 'close']));
      return out.map((l) => fit(l, w));
    },
    key(str, key = {}) {
      const k = key.name;
      if (k === 'escape' || (key.ctrl && k === 'c') || k === 'f6' || k === 'q') return ui.close();
      if (!view) return;
      flash = '';
      const sel = items()[at];
      if (k === 'up' || k === 'k' || (k === 'tab' && key.shift)) moveTo(-1);
      else if (k === 'down' || k === 'j' || k === 'tab') moveTo(1);
      else if (k === 's' && signIn) void signInTo(signIn);
      else if (sel?.quick && (k === 'return' || k === 'space')) void add(sel.quick);
      else if (sel?.row && (k === 'left' || k === 'h')) step(sel.row, -1);
      else if (sel?.row && (k === 'right' || k === 'l' || k === 'space')) step(sel.row, 1);
      else if (sel?.row && k === 'return') {
        // Enter keeps what's picked now, full access included
        const v = valueOf(sel.row);
        if (risky(sel.row.key, v)) {
          pending.delete(sel.row.key);
          ui.office
            .call('settings.set', { key: sel.row.key, value: v })
            .then((nv) => {
              view = nv;
              flash = c.yellow('Full access is on: nothing is asked.');
              ui.refresh();
            })
            .catch((e) => {
              flash = c.red(e.message);
              ui.refresh();
            });
        }
        send();
      }
      ui.refresh();
    },
    /** Closing sends what was picked (full access only with Enter). */
    done: send,
  };
}
