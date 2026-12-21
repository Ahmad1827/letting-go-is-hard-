// The office as it happens: every agent's terminal lines as they come, who
// starts or finishes what, and anything that's waiting for you, each agent in a
// colour of their own. `lgih watch` prints it; the console (console.mjs) prints
// it above where you type.
import { askText, c, clip, pitchText, termLine, who, width, wrap } from './render.mjs';

/** A message longer than this many rows is cut, with Ctrl+O for the rest. */
const MAX_ROWS = 30;

/** The office's own notes worth seeing in a short stream. */
const WORTH = /ready for review|merged|shipped|hold|stopped|signed out|limit|failed|error|couldn/i;

/**
 * Follow the office. `print(text)` gets each thing to show; `only` limits it to
 * some people (names or ids, or a team's name: everyone on it). `brief` shows
 * only what matters: what they say (a few lines), one line of steps that
 * updates as they go (print's `{key}` says it replaces the last one), errors,
 * and the notes worth knowing. Returns a function that stops following.
 */
export async function follow(office, print, { only = [], quiet = false, brief = false } = {}) {
  const status = await office.call('status');
  let agents = status.agents;
  let teams = status.teams;
  const wanted = (id, name) => {
    if (!only.length) return true;
    const keys = only.map((o) => String(o).toLowerCase());
    if (keys.includes(String(id)) || keys.includes(String(name).toLowerCase())) return true;
    // a team's name: whoever is on it
    const a = agents.find((x) => x.id === id);
    return !!a?.team && keys.includes(a.team.toLowerCase());
  };
  // what each was last doing, so only changes are said
  const doing = new Map(agents.map((a) => [a.id, a.activity]));
  const asked = new Set(status.approvals.map((p) => p.agent));
  let pitching = status.pitch?.agent ?? null;
  /** Steps since each last said something, for the one line of steps (a new line after they speak). */
  const steps = new Map();
  const turns = new Map();
  /** What was cut short, newest last, for Ctrl+O (and /more) to show in full. */
  const cut = [];
  const keepCut = (name, text) => {
    cut.push({ name, text: String(text ?? '') });
    if (cut.length > 50) cut.shift();
  };

  function short(data) {
    const e = data.entry;
    const head = `${who(data.name)}${' '.repeat(Math.max(0, 8 - data.name.length))}  `;
    const w = width() - 12;
    switch (e.k) {
      case 'user':
        // a new message starts a new line of steps
        steps.delete(data.agent);
        turns.set(data.agent, (turns.get(data.agent) ?? 0) + 1);
        // what you said, you know; a teammate's message in a line
        if (!e.from) return;
        {
          const rows = wrap(`${e.from} → ${e.text}`, w);
          const keep = rows.slice(0, 6).map((l, i) => (i ? l : `${c.dim(`${e.from} →`)}${l.slice(e.from.length + 2)}`));
          if (rows.length > 6) {
            keepCut(data.name, `${e.from} → ${e.text}`);
            keep.push(c.dim(`… ${rows.length - 6} more lines: ctrl+o shows it all`));
          }
          print(keep.map((l, i) => (i ? ' '.repeat(10) : head) + l).join('\n'));
        }
        return;
      case 'text': {
        steps.delete(data.agent);
        turns.set(data.agent, (turns.get(data.agent) ?? 0) + 1);
        // what they say, whole and wrapped (a very long one is cut, the rest a key away)
        const said = wrap(e.text, w);
        if (!said.length) return;
        const keep = said.slice(0, MAX_ROWS);
        if (said.length > MAX_ROWS) {
          keepCut(data.name, e.text);
          keep.push(c.dim(`… ${said.length - MAX_ROWS} more lines: ctrl+o shows it all`));
        }
        print(keep.map((l, i) => (i ? ' '.repeat(10) : head) + l).join('\n'));
        return;
      }
      case 'tool': {
        const n = (steps.get(data.agent) ?? 0) + 1;
        steps.set(data.agent, n);
        const count = n > 1 ? c.dim(` · ${n} steps`) : '';
        const arg = e.arg ? c.dim(` ${clip(e.arg, Math.max(10, w - e.name.length - 14))}`) : '';
        print(`${head}${c.green('●')} ${e.name}${arg}${count}`, { key: `steps:${data.agent}:${turns.get(data.agent) ?? 0}` });
        return;
      }
      case 'out': {
        if (!e.error) return;
        const text = String(e.text ?? '');
        const first = text.split('\n').find((l) => l.trim()) ?? 'failed';
        const more = text.trim() !== first.trim() || first.length > w - 2;
        if (more) keepCut(data.name, text);
        print(`${head}${c.red(`⎿ ${clip(first, w - 2)}`)}${more ? c.dim(' (ctrl+o)') : ''}`);
        return;
      }
      case 'note':
        if (WORTH.test(e.text)) print(`${head}${c.dim(c.italic(clip(e.text, w)))}`);
        return;
      default:
    }
  }

  /** One terminal line, as this stream shows it. */
  function show(data) {
    if (brief) return short(data);
    // the office's own notes are chatter in a live stream, except a few worth knowing
    if (quiet && data.entry.k === 'note' && !WORTH.test(data.entry.text)) return;
    const text = termLine(data.entry, { indent: '' });
    const pad = ' '.repeat(Math.max(0, 8 - data.name.length));
    print(text.split('\n').map((l, i) => `${i ? ' '.repeat(10) : `${who(data.name)}${pad}  `}${l}`).join('\n'));
  }

  const stop = await office.listen((event, data) => {
    switch (event) {
      case 'line': {
        if (!wanted(data.agent, data.name)) return;
        show(data);
        return;
      }
      case 'agents': {
        // (someone new says so in their own first line)
        for (const a of data) doing.set(a.id, a.activity);
        for (const id of doing.keys()) if (!data.some((a) => a.id === id)) doing.delete(id);
        agents = data;
        return;
      }
      case 'approvals': {
        const now = new Set(data.map((p) => p.agent));
        for (const p of data) if (!asked.has(p.agent) && wanted(p.agent, p.name)) print(`${c.yellow('▲')} ${who(p.name)} ${askText(p)}`);
        asked.clear();
        for (const id of now) asked.add(id);
        return;
      }
      case 'pitch': {
        if (data && data.agent !== pitching && wanted(data.agent, data.name)) print(`${c.magenta('◆')} ${who(data.name)} pitches ${pitchText(data.idea)}\n  ${c.dim('lgih pitch approve | reject | instead <what to do>')}`);
        pitching = data?.agent ?? null;
        return;
      }
      case 'teams':
        teams = data;
        return;
      case 'shipped':
        print(`${c.green('✔')} ${c.bold('Shipped')} ${c.dim(`(${data} so far)`)}`);
        return;
      default:
    }
  });
  /** Lines from before, shown the way they would have been as they came ({agent, name, entry}, oldest first). */
  const replay = (list) => list.forEach(show);
  return { stop, status, teams: () => teams, agents: () => agents, cut: () => cut, replay };
}
