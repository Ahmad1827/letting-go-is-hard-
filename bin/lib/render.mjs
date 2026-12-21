// How the office looks in a terminal: everyone in a colour of their own, their
// terminal lines the way the app (and Claude Code) shows them, and the status as
// a table that fits the window.

/** Colours only for a person at a terminal (asked each time: the MCP server turns them off once it starts). */
const on = () => !process.env.NO_COLOR && (process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== '0' : !!process.stdout.isTTY);
const sgr = (code) => (s) => (on() ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  bold: sgr('1'),
  dim: sgr('2'),
  italic: sgr('3'),
  red: sgr('31'),
  green: sgr('32'),
  yellow: sgr('33'),
  blue: sgr('34'),
  magenta: sgr('35'),
  cyan: sgr('36'),
  gray: sgr('90'),
};

/** Everyone keeps the same colour: picked from their name. */
const PALETTE = [sgr('36'), sgr('35'), sgr('33'), sgr('32'), sgr('34'), sgr('91'), sgr('96'), sgr('95'), sgr('93'), sgr('92')];
export function colorOf(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
export const who = (name) => c.bold(colorOf(name)(name));

/** The terminal's width, with something sensible when it isn't one. */
export const width = () => Math.max(40, Math.min(process.stdout.columns || 100, 160));

/** Cut to a length, on one line. */
export function clip(text, n) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, Math.max(0, n - 1))}…` : one;
}

/** "3m", "2h", "now". */
export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const ACTIVITY = { awaiting: c.yellow, pitching: c.magenta, queued: c.magenta, idle: c.gray, done: c.green };

/**
 * One line of someone's terminal, as the app shows it. `full` keeps all of a
 * message (a log); otherwise long text is cut to a few lines (a live stream).
 */
export function termLine(e, { full = false, indent = '' } = {}) {
  const w = width() - indent.length - 4;
  const lines = (text, max) => {
    const all = String(text ?? '').replace(/\r/g, '').split('\n');
    const keep = full ? all : all.slice(0, max);
    const out = keep.map((l) => (full ? l : clip(l, w)));
    if (!full && all.length > max) out.push(c.dim(`… ${all.length - max} more lines`));
    return out;
  };
  switch (e.k) {
    case 'user': {
      const from = e.from ? `${e.from}: ` : 'You: ';
      return lines(e.text, 4).map((l, i) => `${indent}${i ? '  ' : c.bold('› ')}${i ? l : c.bold(from) + l}`).join('\n');
    }
    case 'text':
      return lines(e.text, 6).map((l) => `${indent}${l}`).join('\n');
    case 'tool':
      return `${indent}${c.green('●')} ${c.bold(e.name)}${e.arg ? c.dim(`(${clip(e.arg, w - e.name.length - 4)})`) : ''}`;
    case 'out': {
      const paint = e.error ? c.red : c.dim;
      return lines(e.text, full ? 1e9 : 3).map((l, i) => `${indent}${paint(`${i ? '   ' : '  ⎿ '}${l}`)}`).join('\n');
    }
    case 'note':
      return `${indent}${c.dim(c.italic(String(e.text ?? '')))}`;
    default:
      return `${indent}${c.dim(JSON.stringify(e))}`;
  }
}

/** Who's doing what, as a table. */
/**
 * Someone's model: the one picked for them, or with none picked the one that
 * last answered; one that answered instead of the picked one stands out.
 */
export function modelText(a, name = a.model) {
  if (a.wrongModel) return c.red(`⚠ ${a.wrongModel} answered, not ${name}`);
  return a.model ? name : a.answeredBy ? `default (${a.answeredBy})` : '';
}

export function statusTable(s) {
  const out = [];
  if (!s.agents.length) out.push(c.dim('Nobody works here yet: `lgih hire` brings someone in.'));
  const w = width();
  for (const a of s.agents) {
    const paint = ACTIVITY[a.activity] ?? ((x) => x);
    const where = [a.project, a.branch && a.branch !== a.project ? a.branch : null].filter(Boolean).join(' @ ');
    const team = a.team ? c.dim(` ${a.role === 'manager' ? '★' : '·'} ${a.team}`) : '';
    const model = modelText(a);
    const head = `${who(a.name.padEnd(8))} ${paint(a.doing.padEnd(18))} ${c.dim(`${a.harness}${model ? ' · ' : ''}`)}${a.wrongModel ? model : c.dim(model)}${team}`;
    out.push(head);
    const what = a.task || a.detail;
    if (what) out.push(`         ${clip(what, w - 12)}`);
    if (where) out.push(c.dim(`         ${clip(where, w - 12)}`));
  }
  if (s.teams.length) {
    out.push('', c.bold('Teams'));
    for (const t of s.teams) out.push(`  ${c.bold(t.name)}: ${who(t.manager)} leads ${t.workers.map(who).join(', ')}${t.task ? c.dim(` (${clip(t.task, 60)})`) : ''}`);
  }
  out.push(...needsYou(s));
  return out.join('\n');
}

/** What's waiting on you: OKs, questions, the pitch. */
export function needsYou(s) {
  const out = [];
  if (s.approvals.length) {
    out.push('', c.yellow(c.bold('Waiting for you')));
    for (const p of s.approvals) out.push(`  ${who(p.name)} ${askText(p)}`);
  }
  if (s.pitch) out.push('', c.magenta(c.bold('Pitching')), `  ${who(s.pitch.name)}: ${pitchText(s.pitch.idea)}`);
  if (s.queue?.length) out.push(c.dim(`  In line to pitch: ${s.queue.join(', ')}`));
  return out;
}

/** What someone is waiting on you for, with how to answer it. */
export function askText(p) {
  const id = p.name.toLowerCase();
  if (p.ask?.kind === 'question')
    return [
      'asks:',
      ...p.ask.questions.map((q, i) => `\n    ${i + 1}. ${q.question}${q.options.length ? `\n       ${q.options.map((o, j) => `${c.bold(String(j + 1))}) ${o.label}`).join('   ')}` : ''}`),
      c.dim(`\n    answer: lgih answer ${id} ${p.ask.questions.length > 1 ? '1=<choice> 2=<choice>' : '<number or text>'}`),
    ].join('');
  if (p.ask?.kind === 'install') return `would like the plugin ${c.bold(p.ask.plugin)}: ${p.ask.why} ${c.dim(`(lgih approve ${id} / deny ${id})`)}`;
  return `wants to ${clip(p.detail, width() - 30)} ${c.dim(`(lgih approve ${id} / deny ${id})`)}`;
}

/** A pitch in a few lines. */
export function pitchText(idea, { full = false } = {}) {
  const head = `${c.bold(idea.title)} ${c.dim(`in ${idea.project}${idea.size ? `, ${idea.size}` : ''}`)}`;
  if (!full) return `${head}\n    ${clip(idea.summary, width() - 8)}`;
  return [head, idea.summary, ...(idea.steps ?? []).map((s, i) => `  ${i + 1}. ${s}`)].join('\n');
}

/**
 * Text wrapped at word boundaries to a width (a word longer than the line is
 * broken), keeping its own line breaks and blank lines: what a whole message
 * looks like in the terminal.
 */
export function wrap(text, width) {
  const w = Math.max(10, width);
  const out = [];
  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\t/g, '  ').replace(/\s+$/, '');
    if (!line) {
      out.push('');
      continue;
    }
    // keep the line's own indent (a list, code) on every row it wraps to
    const indent = /^\s*/.exec(line)[0].slice(0, Math.floor(w / 3));
    let row = '';
    for (const word of line.trimStart().split(/ +/)) {
      let rest = word;
      while (rest.length > w - indent.length) {
        if (row) out.push(indent + row);
        row = '';
        out.push(indent + rest.slice(0, w - indent.length));
        rest = rest.slice(w - indent.length);
      }
      if (!rest) continue;
      if (row && indent.length + row.length + 1 + rest.length > w) {
        out.push(indent + row);
        row = rest;
      } else row = row ? `${row} ${rest}` : rest;
    }
    if (row) out.push(indent + row);
  }
  // no blank lines at either end
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

/**
 * How to pick conversations up yourself, the way a harness says it when you
 * leave: "Resume Ann's session with: cd ... && claude --resume ...".
 */
export function resumeLines(list) {
  return list
    .filter((r) => r.command || r.note)
    .map((r) => (r.command ? `${c.dim(`Resume ${r.name}'s session with:`)} ${r.command}${r.note ? `\n  ${c.dim(r.note)}` : ''}` : c.dim(`${r.name}: ${r.note}`)))
    .join('\n');
}
