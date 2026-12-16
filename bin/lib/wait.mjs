// Waiting for a job to be done: for `lgih task --wait` and the MCP server's
// office_wait. A job is done when whoever has it (one person, or everyone on a
// team) got going on it and is free again; it stops early when they need you
// (an OK, a question, a pitch), and gives up after a while, saying so.

/** Free again: not researching, pitching, working or in line. */
const FREE = new Set(['idle', 'break', 'standby', 'home', 'stopped', 'held']);

/**
 * Start following `ids` (agent ids) from terminal line `after` on; resolves
 * once it's listening (so the message can be sent then, without missing a
 * line), with `result`: { state, lines, needs } where state is 'done',
 * 'needs-you', 'gone' or 'still-working' (timed out). onLine(data) hears their
 * lines as they come.
 */
export async function startWait(office, ids, { after = {}, timeoutMs = 30 * 60_000, onLine } = {}) {
  const lines = [];
  const busy = new Set();
  let finish;
  const result = new Promise((resolve) => (finish = resolve));
  let settle = null;

  const check = (agents, approvals, pitch) => {
    // something only you can decide: stop here and say what
    const asks = approvals.filter((p) => ids.includes(p.agent));
    const pitching = pitch && ids.includes(pitch.agent) ? pitch : null;
    if (asks.length || pitching) return finish({ state: 'needs-you', lines, needs: { approvals: asks, pitch: pitching } });
    const mine = agents.filter((a) => ids.includes(a.id));
    if (!mine.length) return finish({ state: 'gone', lines });
    for (const a of mine) if (!FREE.has(a.phase)) busy.add(a.id);
    const allFree = mine.every((a) => FREE.has(a.phase));
    clearTimeout(settle);
    // free again after getting going: give the last lines a moment to arrive
    if (busy.size && allFree) settle = setTimeout(() => finish({ state: 'done', lines }), 1500);
  };

  let agents = [];
  let approvals = [];
  let pitch = null;
  const stop = await office.listen((event, data) => {
    if (event === 'line' && ids.includes(data.agent) && data.entry.n > (after[data.agent] ?? -1)) {
      lines.push({ agent: data.name, ...data.entry });
      // a line of theirs means they got going, even if the phase hasn't changed yet
      busy.add(data.agent);
      onLine?.(data);
      return;
    }
    if (event === 'agents') agents = data;
    else if (event === 'approvals') approvals = data;
    else if (event === 'pitch') pitch = data;
    else return;
    check(agents, approvals, pitch);
  });
  // where things stand now (they may already be waiting on you)
  const s = await office.call('status');
  agents = s.agents;
  approvals = s.approvals;
  pitch = s.pitch;
  check(agents, approvals, pitch);

  const timer = setTimeout(() => finish({ state: 'still-working', lines }), timeoutMs);
  return {
    result: result.then((r) => {
      clearTimeout(timer);
      clearTimeout(settle);
      stop();
      return r;
    }),
  };
}

/** What they said in the end: their last message (or messages, for a team), for a summary. */
export function lastWords(lines) {
  const said = lines.filter((l) => l.k === 'text');
  const byAgent = new Map();
  for (const l of said) byAgent.set(l.agent, l.text);
  return [...byAgent].map(([agent, text]) => ({ agent, text }));
}
