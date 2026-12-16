// The office as it happens: every agent's terminal lines as they come, who
// starts or finishes what, and anything that's waiting for you, each agent in a
// colour of their own. `lgih watch` prints it; the console (console.mjs) prints
// it above where you type.
import { askText, c, pitchText, termLine, who } from './render.mjs';

/** The office's own notes worth seeing in a short stream. */
const WORTH = /ready for review|merged|shipped|hold|stopped|signed out|limit|failed|error|couldn/i;

/**
 * Follow the office. `print(text)` gets each thing to show; `only` limits it to
 * some people (names or ids, or a team's name: everyone on it). Returns a
 * function that stops following.
 */
export async function follow(office, print, { only = [], quiet = false } = {}) {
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

  const stop = await office.listen((event, data) => {
    switch (event) {
      case 'line': {
        if (!wanted(data.agent, data.name)) return;
        // the office's own notes are chatter in a live stream, except a few worth knowing
        if (quiet && data.entry.k === 'note' && !WORTH.test(data.entry.text)) return;
        const text = termLine(data.entry, { indent: '' });
        const pad = ' '.repeat(Math.max(0, 8 - data.name.length));
        print(text.split('\n').map((l, i) => `${i ? ' '.repeat(10) : `${who(data.name)}${pad}  `}${l}`).join('\n'));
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
  return { stop, status, teams: () => teams, agents: () => agents };
}
