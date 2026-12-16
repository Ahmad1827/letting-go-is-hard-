// The console's panels, opened above the status bar and worked with the
// keyboard: People (who works here, on what engine and model; hire, let go).
// Each is {height(), lines(width), key()}.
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
