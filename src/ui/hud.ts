import { bus } from '../bus';
import { DEFAULT_SETTINGS, engineIn, type AgentUsage, type Limits } from '../agents/crew';
import { nextTeamName } from '../agents/roles';
import { describePace, spanName, windowName, type Paced, type PaceReading } from '../agents/pacer';
import { isOtherAccount, planKind, plansIn, poolName, poolOfEngine, usd, type Pool, type SpendStatus } from '../agents/pools';
import type { PacerMode } from '../agents/pace';
import type { AgentActivity, AgentStatus, Ask, Decision, Idea, Role, Settings, SkillInfo, Team, TermEntry } from '../agents/types';
import { Lofi } from '../audio/lofi';
import { OWNER } from '../owner';
import { byId, el } from './dom';
import { badge, initPanels, panels } from './panels';
import { acceptPictures } from './paste';
import { initDeck } from './deck';
import { initTerminals } from './terminal';
import { initWindows } from './windows';

export interface AgentView {
  id: string;
  name: string;
  activity: AgentActivity;
  detail: string;
  task: string;
  avatar: string;
  log: string[];
  /** Their terminal: messages, tool calls and results. */
  term: TermEntry[];
  model: string;
  /** The skills picked for them. */
  skills: string[];
  /** A real Claude Code session rather than a simulated one. */
  real: boolean;
  usage: AgentUsage | null;
  status: AgentStatus;
  team?: string;
  role?: Role;
}

/** The latest settings, for the panels that list engines and models. */
let settings: Settings = DEFAULT_SETTINGS;
bus.on('settings', (s: Settings) => (settings = s));

export interface ApprovalView { id: string; name: string; detail: string; ask?: Ask }

export interface PitchView { id: string; name: string; avatar: string; idea: Idea }

export const LABEL: Record<AgentActivity, string> = {
  idle: 'On break',
  thinking: 'Thinking',
  reading: 'Reading files',
  writing: 'Writing code',
  running: 'Running commands',
  awaiting: 'Needs your OK',
  talking: 'Talking',
  done: 'Shipping',
  queued: 'Waiting to pitch',
  pitching: 'Pitching an idea',
  standby: 'Waiting for a task',
  collecting: 'Collecting a package',
};

/** What they're doing, in a word: "Idle" rather than "On break" when they've simply nothing to do, "On hold" when they're held. */
export const labelOf = (a: AgentView) => (a.status.phase === 'idle' ? 'Idle' : a.status.phase === 'held' ? 'On hold' : LABEL[a.activity]);

export const DOT: Record<AgentActivity, string> = {
  idle: '#808080',
  thinking: '#8e5cc4',
  reading: '#3b6fc2',
  writing: '#2e9d4a',
  running: '#e08a1e',
  awaiting: '#d32f2f',
  talking: '#1fa3a3',
  done: '#c9a227',
  queued: '#b0703a',
  pitching: '#f0b020',
  standby: '#7a7aa0',
  collecting: '#a8743e',
};


/** A small >_ button that opens someone's (or a team's) terminal. */
export function termButton(event: 'term:open' | 'term:team', id: string, title: string, label = '') {
  const b = el('button', 'small term-btn', `>_${label}`);
  b.title = title;
  b.onclick = (e) => {
    e.stopPropagation();
    bus.emit(event, id);
  };
  return b;
}

let audio: AudioContext | null = null;

/** Elevator ding, played from the Hire click so the browser allows audio. */
function ding() {
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime;
    for (const [freq, delay] of [[1318.5, 0], [1046.5, 0.2]]) {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + delay);
      gain.gain.exponentialRampToValueAtTime(0.12, t + delay + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.7);
      osc.connect(gain).connect(audio.destination);
      osc.start(t + delay);
      osc.stop(t + delay + 0.75);
    }
  } catch {
    // no audio, no ding
  }
}

/** The owner's office panel: the pitch on the table, the decision buttons, and who's waiting outside. */
function initOffice() {
  const box = byId('pitch');
  const waiting = byId('waiting');
  let pitch: PitchView | null = null;
  byId('office-title').textContent = `${OWNER}'s Office`;

  const decide = (decision: Decision) => pitch && bus.emit('pitch:decide', { id: pitch.id, decision });

  /** "Not this, do this instead": the agent works out the project from the text and gets going. */
  const insteadForm = () => {
    const form = el('form', 'instead');
    const text = el('textarea');
    text.rows = 2;
    text.placeholder = pitch?.idea.handoff ? 'Change the plan? Say what to do differently... (or drop another package)' : 'Not this? Tell them what to do instead... (paste pictures, or drop files to hand over)';
    const pics = acceptPictures(text);
    const send = el('button', undefined, 'Send');
    send.type = 'submit';
    form.onsubmit = async (e) => {
      e.preventDefault();
      const t = text.value.trim();
      const id = pitch?.id;
      if (id && pics.hasPackage(t)) {
        const handoff = await pics.takeHandoff(t);
        if (handoff) bus.emit('handoff', { id, text: t, pictures: pics.take(), handoff });
        return;
      }
      if (t || pics.count) decide({ kind: 'instead', text: t || 'Do what the picture shows.', pictures: pics.take() });
    };
    const row = el('div', 'instead-row');
    row.append(text, send);
    form.append(pics.strip, row);
    return form;
  };

  const render = () => {
    if (!pitch) {
      box.replaceChildren(el('p', 'hint', `Nobody in ${OWNER}'s office right now.`));
      return;
    }
    const p = pitch;
    const who = el('div', 'who small');
    const img = el('img');
    img.src = p.avatar;
    img.alt = p.name;
    const info = el('div');
    info.append(
      el('b', undefined, p.idea.handoff ? `${p.name} has a plan for ${p.idea.handoff.name}` : p.idea.team ? `${p.name} has an idea for ${p.idea.team}` : `${p.name} has an idea`),
      el('div', 'task', p.idea.path ? p.idea.project : `${p.idea.project} (new)`),
    );
    who.append(img, info);
    const steps = el('ol', 'steps');
    steps.append(...p.idea.steps.map((t) => el('li', undefined, t)));
    const buttons = el('div', 'buttons');
    const yes = el('button', undefined, 'Approve');
    const no = el('button', undefined, "Don't approve");
    yes.onclick = () => decide({ kind: 'approve' });
    no.onclick = () => decide({ kind: 'reject' });
    buttons.append(yes, no);
    const card = el('div', 'card');
    const extra: HTMLElement[] = [];
    if (p.idea.untouched?.length) {
      const list = el('ul', 'steps untouched');
      list.append(...p.idea.untouched.map((t) => el('li', undefined, t)));
      extra.push(el('div', 'plan-head', "Won't touch"), list);
    }
    if (p.idea.decisions?.length) {
      const list = el('ul', 'steps decisions');
      list.append(...p.idea.decisions.map((t) => el('li', undefined, t)));
      extra.push(el('div', 'plan-head', 'Yours to decide (Approve takes the suggestions; type below to change them)'), list);
    }
    if (p.idea.handoff) yes.textContent = 'Approve the plan';
    card.append(who, el('h4', undefined, p.idea.title), el('p', undefined, p.idea.summary), ...(p.idea.handoff ? [el('div', 'plan-head', 'What will change')] : []), steps, ...extra, el('code', undefined, p.idea.branch), buttons, insteadForm());
    box.replaceChildren(card);
  };

  let inLine = 0;
  const flag = () => badge('office', inLine, !!pitch);
  bus.on('pitch', (view: PitchView | null) => {
    pitch = view;
    render();
    flag();
  });
  bus.on('queue', (names: string[]) => {
    const outside = names.slice(1); // the first in line is in the office or on the way in
    waiting.textContent = outside.length ? `Waiting: ${outside.join(', ')}` : 'Nobody waiting.';
    inLine = names.length;
    flag();
  });
  render();
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : `${n}`);
const dollars = (n: number) => `$${n < 10 ? n.toFixed(2) : n.toFixed(0)}`;

const WINDOW_NAMES: Record<string, string> = {
  five_hour: '5-hour', seven_day: 'Week', seven_day_opus: 'Week (Opus)', seven_day_sonnet: 'Week (Sonnet)', seven_day_fable: 'Week (Fable)',
};

function resetsAt(unix: number) {
  const d = new Date(unix * 1000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return time;
  // a week or more away (the month's spending cap): the date says more than a weekday
  return unix * 1000 - Date.now() > 6 * 86_400_000 ? d.toLocaleDateString([], { month: 'short', day: 'numeric' }) : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** A bar for how much of a limit is used (green to red), or with `share` a plain bar for a part of the whole. */
function meter(fraction: number, share = false) {
  const bar = el('span', 'meter');
  const fill = el('span');
  const pct = Math.max(0, Math.min(1, fraction));
  fill.style.width = `${pct * 100}%`;
  fill.style.background = share ? '#4a7fd0' : pct < 0.6 ? '#2e9d4a' : pct < 0.85 ? '#d8a020' : '#d32f2f';
  bar.append(fill);
  return bar;
}

const SPEND_NAMES: Record<string, string> = {
  work: 'Approved work', answers: 'Answers and plans', ideas: 'Looking for ideas', team: 'Talking to colleagues', handovers: 'Handover notes',
};
const SPENT_KEY = 'lgih.spent';
/** Tokens by day (YYYY-MM-DD), by kind and by model. */
type SpentLog = Record<string, { kinds: Record<string, number>; models: Record<string, number> }>;
function spentLog(): SpentLog {
  try {
    return JSON.parse(localStorage.getItem(SPENT_KEY) ?? '{}');
  } catch {
    return {};
  }
}
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
/** Count a turn's tokens, keeping two weeks of days. */
function addSpent(kind: string, model: string, n: number) {
  const log = spentLog();
  const day = (log[dayOf(Date.now())] ??= { kinds: {}, models: {} });
  day.kinds[kind] = (day.kinds[kind] ?? 0) + n;
  day.models[model] = (day.models[model] ?? 0) + n;
  const oldest = dayOf(Date.now() - 14 * 86_400_000);
  for (const d of Object.keys(log)) if (d < oldest) delete log[d];
  try {
    localStorage.setItem(SPENT_KEY, JSON.stringify(log));
  } catch {
    // not remembered: fine
  }
}
function spentWeek() {
  const from = dayOf(Date.now() - 6 * 86_400_000);
  const out = { kinds: {} as Record<string, number>, models: {} as Record<string, number> };
  for (const [d, v] of Object.entries(spentLog())) {
    if (d < from) continue;
    for (const [k, n] of Object.entries(v.kinds)) out.kinds[k] = (out.kinds[k] ?? 0) + n;
    for (const [k, n] of Object.entries(v.models)) out.models[k] = (out.models[k] ?? 0) + n;
  }
  return out;
}
const modelLabelOf = (id: string) => settings.engines.flatMap((e) => e.models).find((m) => m.id === id)?.label ?? id;

/**
 * Usage: the plan's windows (5-hour, weekly), fetched live from Claude like
 * Claude Code's /usage and also picked up from agents' turns, plus tokens per
 * agent. The rail tab carries a small meter; its panel has the details.
 */
function initUsage() {
  const tray = byId('usage-meter');
  const body = byId('usage-body');
  const KEY = 'lgih.limits';
  /** Each Claude plan the engines are on, live (the one on this computer, and any other account), by pool. */
  const live = (window as { office?: { usage?: { get(): Promise<(Limits & { pool: Pool } | { pool: Pool; error: string })[]> } } }).office?.usage;
  let limits: Limits | null = null;
  /** Why the last live check didn't work, if it didn't. */
  let problem = '';
  let lastFetch = 0;
  let real = false;
  let staff: AgentView[] = [];
  /** What the pacer makes of the numbers (see pacer.ts), for the plan and for spending. */
  let pace: { readings: Partial<Record<Paced, PaceReading>>; mode: PacerMode } | null = null;
  /** One pool's reading: go until the pacer says otherwise. */
  const reading = (pool: Paced): PaceReading => pace?.readings[pool] ?? { state: 'go' };
  /** Money spent on engines paid by the token (see electron/spend.mjs). */
  let spend: SpendStatus | null = null;
  /**
   * Every other plan's windows, by account: a ChatGPT plan's (from Codex), a
   * Google account's (from Antigravity), another Claude account's.
   */
  const others = new Map<Pool, Limits>();
  /** Why another Claude account's numbers couldn't be read, if they couldn't. */
  const otherProblems = new Map<Pool, string>();
  /** Anyone working on an engine paid by the token, or a cap set: the spending section is worth showing. */
  const spendMatters = () =>
    !!spend && (spend.cap.day > 0 || spend.cap.month > 0 || spend.month > 0 || settings.engines.some((e) => poolOfEngine(settings, e.id) === 'metered'));
  const RANKS = { go: 0, slow: 1, stop: 2 } as const;
  /** The worse of the two readings, for the tab. */
  const worst = () => (pace ? ((Object.values(pace.readings) as PaceReading[]).sort((a, b) => RANKS[b.state] - RANKS[a.state])[0] ?? { state: 'go' as const }) : null);
  try {
    limits = JSON.parse(localStorage.getItem(KEY) ?? 'null');
  } catch {
    // no saved numbers, they'll arrive with the first agent turn
  }

  const windows = () => Object.entries(limits?.windows ?? {}).sort(([a], [b]) => (a === 'five_hour' ? -1 : b === 'five_hour' ? 1 : a.localeCompare(b)));

  const renderTray = () => {
    const [first] = windows();
    tray.replaceChildren(...(first ? [meter(first[1].utilization)] : []));
    const paced = pace && pace.mode !== 'off' ? `\n${describePace(reading('plan'), pace.mode)}` : '';
    const spent = spendMatters() ? `\nSpent today ${usd(spend!.today)}${spend!.cap.day ? ` of ${usd(spend!.cap.day)}` : ''}${pace && pace.mode !== 'off' && reading('metered').state !== 'go' ? `. ${describePace(reading('metered'), pace.mode, 'metered')}` : ''}` : '';
    tray.title = `${first ? `${WINDOW_NAMES[first[0]] ?? spanName(first[0]) ?? first[0]}: ${Math.round(first[1].utilization * 100)}%` : ''}${paced}${spent}`.trim();
    // the pacer slowing down or pausing shows on the tab too
    tray.dataset.pace = pace && pace.mode !== 'off' ? worst()!.state : '';
  };

  const renderPop = () => {
    if (!panels.isOpen('usage')) return;
    const parts: HTMLElement[] = [];
    parts.push(el('b', undefined, 'Your Claude plan'));
    if (windows().length) {
      const table = el('table', 'usage-table');
      for (const [k, w] of windows()) {
        const tr = el('tr');
        const bar = el('td');
        bar.append(meter(w.utilization));
        tr.append(el('td', undefined, WINDOW_NAMES[k] ?? k), bar, el('td', undefined, `${Math.round(w.utilization * 100)}%`), el('td', 'hint', `resets ${resetsAt(w.resetsAt)}`));
        table.append(tr);
      }
      parts.push(table);
      const age = Math.round((Date.now() - limits!.at) / 60000);
      parts.push(el('p', 'hint', `Updated ${age < 1 ? 'just now' : `${age} min ago`}${limits!.status && limits!.status !== 'allowed' ? `, status: ${limits!.status}` : ''}.`));
    } else parts.push(el('p', 'hint', real ? 'No numbers yet.' : 'Simulated agents don’t use your plan.'));
    if (problem) parts.push(el('p', 'hint', problem));
    if (pace && real) {
      const p = el('p', `pace-line pace-${pace.mode === 'off' ? 'off' : reading('plan').state}`);
      p.append(el('b', undefined, pace.mode === 'steady' ? 'Pacer (24/7): ' : 'Pacer: '), describePace(reading('plan'), pace.mode));
      parts.push(p, el('p', 'hint', 'Settings → Pace & usage picks how the pacer works.'));
    }

    // every other plan an engine is on, each account on its own: a ChatGPT plan (Codex), a Google account (Antigravity), another Claude account
    for (const pool of plansIn(settings).filter((p) => p !== 'plan')) {
      const kind = planKind(pool)!;
      const via = kind === 'chatgpt' ? ' (Codex)' : kind === 'google' ? ' (Antigravity)' : '';
      // another account is named after the engines on it: "Another ChatGPT plan (Codex 2)"
      parts.push(el('b', undefined, isOtherAccount(pool) ? `Another ${poolName(pool, settings)}` : `Your ${poolName(pool, settings)}${via}`));
      const l = others.get(pool);
      const ws = Object.entries(l?.windows ?? {});
      if (ws.length) {
        const table = el('table', 'usage-table');
        for (const [k, w] of ws) {
          const tr = el('tr');
          const bar = el('td');
          bar.append(meter(w.utilization));
          tr.append(el('td', undefined, WINDOW_NAMES[k] ?? windowName(k)), bar, el('td', undefined, `${Math.round(w.utilization * 100)}%`), el('td', 'hint', `resets ${resetsAt(w.resetsAt)}`));
          table.append(tr);
        }
        parts.push(table);
        if (kind === 'google') parts.push(el('p', 'hint', 'The models in a group share it, used up in proportion to what the tokens cost.'));
      } else
        parts.push(
          el(
            'p',
            'hint',
            otherProblems.get(pool) ??
              (kind === 'chatgpt'
                ? 'Numbers come in once someone works on Codex.'
                : kind === 'google'
                  ? 'Numbers come in once someone works on Antigravity. (Gemini CLI doesn’t report them: if its quota runs out, whoever is on it is held until it starts over.)'
                  : 'No numbers yet.'),
          ),
        );
      if (pace && real && pace.mode !== 'off') {
        const p = el('p', `pace-line pace-${reading(pool as Paced).state}`);
        p.append(el('b', undefined, 'Pacer: '), describePace(reading(pool as Paced), pace.mode, pool as Paced));
        parts.push(p);
      }
    }

    // engines paid by the token: what's been spent, against the cap
    if (spendMatters()) {
      const sp = spend!;
      parts.push(el('b', undefined, 'Paid by the token'));
      const table = el('table', 'usage-table');
      const line = (label: string, spent: number, cap: number) => {
        const tr = el('tr');
        const bar = el('td');
        if (cap) bar.append(meter(spent / cap));
        tr.append(el('td', undefined, label), bar, el('td', undefined, cap ? `${usd(spent)} / ${usd(cap)}` : `${usd(spent)} (no cap)`));
        table.append(tr);
      };
      line('Today', sp.today, sp.cap.day);
      line('This month', sp.month, sp.cap.month);
      if (sp.byMonth.length) {
        const head = el('tr');
        head.append(el('th', undefined, 'This month by model'));
        table.append(head);
        for (const r of sp.byMonth.slice(0, 8)) {
          const tr = el('tr');
          const bar = el('td');
          bar.append(meter(sp.month ? r.usd / sp.month : 0, true));
          const eng = settings.engines.find((e) => e.id === r.engine);
          tr.append(el('td', undefined, `${modelLabelOf(r.model)}${eng ? ` (${eng.name})` : ''}`), bar, el('td', undefined, usd(r.usd)));
          table.append(tr);
        }
      }
      parts.push(table);
      const lifts = [sp.windows.spend_day && `the day’s at ${resetsAt(sp.windows.spend_day.resetsAt)}`, sp.windows.spend_month && `the month’s on ${resetsAt(sp.windows.spend_month.resetsAt)}`].filter(Boolean);
      if (lifts.length) parts.push(el('p', 'hint', `The cap starts over: ${lifts.join(', ')}.`));
      if (sp.unpriced.length)
        parts.push(el('p', 'hint error', `No price set for ${sp.unpriced.map((u) => u.model).join(', ')}: what they cost isn't counted, so the cap can't hold them back. Set it in Settings → engines.`));
      if (pace && real) {
        const p = el('p', `pace-line pace-${pace.mode === 'off' ? 'off' : reading('metered').state}`);
        p.append(el('b', undefined, 'Spending: '), sp.cap.day || sp.cap.month ? describePace(reading('metered'), pace.mode, 'metered') : 'No cap set. Settings → Pace & usage can set one for the day and the month.');
        parts.push(p);
      }
    }

    // where it went: by kind of work and by model, over the last 7 days
    const week = spentWeek();
    const total = Object.values(week.kinds).reduce((a, b) => a + b, 0);
    if (total) {
      parts.push(el('b', undefined, 'Where it went (last 7 days)'));
      const table = el('table', 'usage-table');
      const rows = (map: Record<string, number>, label: (k: string) => string) =>
        Object.entries(map).sort(([, a], [, b]) => b - a).forEach(([k, n]) => {
          const tr = el('tr');
          const bar = el('td');
          bar.append(meter(n / total, true));
          tr.append(el('td', undefined, label(k)), bar, el('td', undefined, `${Math.round((n / total) * 100)}%`), el('td', 'hint', tokens(n)));
          table.append(tr);
        });
      rows(week.kinds, (k) => SPEND_NAMES[k] ?? k);
      const byModel = el('tr');
      byModel.append(el('th', undefined, 'By model'));
      table.append(byModel);
      rows(week.models, (m) => (m ? modelLabelOf(m) : 'Claude Code default'));
      parts.push(table);
    }

    const used = staff.filter((a) => a.usage);
    parts.push(el('b', undefined, 'Per agent'));
    if (used.length) {
      const table = el('table', 'usage-table');
      const head = el('tr');
      head.append(el('th', undefined, 'Agent'), el('th', undefined, 'Tokens'), el('th', undefined, 'Cost'));
      table.append(head);
      let t = 0, c = 0;
      for (const a of used) {
        const tr = el('tr');
        tr.append(el('td', undefined, a.name), el('td', undefined, tokens(a.usage!.tokens)), el('td', undefined, dollars(a.usage!.cost)));
        table.append(tr);
        t += a.usage!.tokens;
        c += a.usage!.cost;
      }
      const total = el('tr', 'total');
      total.append(el('td', undefined, 'Total'), el('td', undefined, tokens(t)), el('td', undefined, dollars(c)));
      table.append(total);
      parts.push(table, el('p', 'hint', 'Tokens are what was really used: new input and what they wrote. Each step also reads the whole conversation back from the cache, which isn’t counted here, since it costs a small fraction (and the plan’s limits hardly count it). On your Claude plan the cost is what those tokens would cost on the API: the plan covers them, and the windows above are what count. On engines paid by the token it’s what was billed.'));
    } else parts.push(el('p', 'hint', 'Nobody has used anything yet.'));
    body.replaceChildren(...parts);
  };

  /** Ask Claude for the current numbers, for every Claude account; opening the panel asks again unless it just did. */
  const refresh = async (minAge = 0) => {
    if (!live || Date.now() - lastFetch < minAge) return;
    lastFetch = Date.now();
    for (const r of await live.get()) {
      const main = r.pool === 'plan';
      if ('error' in r) {
        if (main) problem = r.error;
        else otherProblems.set(r.pool, r.error);
        renderPop();
        continue;
      }
      if (main) problem = '';
      else otherProblems.delete(r.pool);
      bus.emit('usage:limits', r);
    }
  };
  void refresh();
  window.setInterval(() => void refresh(), 60_000);
  // coming back to the app (focused, restored, shown again): fresh numbers, unless they just came
  const back = () => {
    if (document.visibilityState === 'visible') void refresh(10_000);
  };
  window.addEventListener('focus', back);
  // a usage cap is set: check more often
  bus.on('usage:refresh', () => void refresh(20_000));
  document.addEventListener('visibilitychange', back);

  bus.on('panel', (name: string, on: boolean) => {
    if (name !== 'usage' || !on) return;
    renderPop();
    void refresh(15_000);
  });
  bus.on('usage:limits', (l: Limits) => {
    // every other plan (a ChatGPT plan, a Google account, another Claude account) has a section of its own
    if (l.pool && l.pool !== 'plan') {
      others.set(l.pool, l);
      renderPop();
      return;
    }
    limits = l;
    try {
      localStorage.setItem(KEY, JSON.stringify(l));
    } catch {
      // storage unavailable: fine, it just won't be remembered
    }
    renderTray();
    renderPop();
  });
  bus.on('crew', (isReal: boolean) => {
    real = isReal;
    renderPop();
  });
  bus.on('usage:spent', ({ kind, model, tokens: n }: { kind: string; model: string; tokens: number }) => {
    addSpent(kind, model, n);
    renderPop();
  });
  bus.on('spend', (s: SpendStatus) => {
    spend = s;
    renderTray();
    renderPop();
  });
  bus.on('pacer', (readings: Partial<Record<Paced, PaceReading>>, mode: PacerMode) => {
    pace = { readings, mode };
    renderTray();
    renderPop();
  });
  bus.on('agents', (views: AgentView[]) => {
    staff = views;
    renderPop();
  });
  renderTray();
}

/** The "New team" window: pick a manager and workers from the staff, optionally give them a task. */
function initTeams() {
  const pop = byId('team-pop');
  const body = byId('team-body');
  let agents: AgentView[] = [];
  let teams: Team[] = [];

  const open = () => {
    const taken = new Set(teams.flatMap((t) => [t.manager, ...t.workers]));
    const free = agents.filter((a) => !taken.has(a.id));
    const form = el('form', 'team-form');
    const name = el('input');
    name.value = nextTeamName(teams);
    const table = el('table', 'usage-table');
    const roles = new Map<string, HTMLSelectElement>();
    for (const a of free) {
      const tr = el('tr');
      const sel = el('select');
      for (const [v, l] of [['', '(not in team)'], ['manager', 'Manager'], ['worker', 'Worker']]) {
        const o = el('option', undefined, l);
        o.value = v;
        sel.append(o);
      }
      sel.onchange = () => {
        // only one manager
        if (sel.value === 'manager') for (const [id, other] of roles) if (id !== a.id && other.value === 'manager') other.value = 'worker';
      };
      roles.set(a.id, sel);
      const td = el('td');
      td.append(sel);
      tr.append(el('td', undefined, a.name), td);
      table.append(tr);
    }
    const task = el('textarea');
    task.rows = 3;
    task.placeholder = 'Optional. Leave empty and, if you give them nothing for a few minutes, the manager pitches an idea for the team. You can paste pictures here, or drop files or a folder to hand over.';
    const pics = acceptPictures(task);
    const error = el('p', 'error');
    const create = el('button', undefined, 'Create team');
    create.type = 'submit';
    const cancel = el('button', undefined, 'Cancel');
    cancel.type = 'button';
    cancel.onclick = () => (pop.hidden = true);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const picked = [...roles].filter(([, s]) => s.value);
      const manager = picked.find(([, s]) => s.value === 'manager')?.[0];
      const workers = picked.filter(([, s]) => s.value === 'worker').map(([id]) => id);
      if (!manager) {
        error.textContent = 'Pick a manager (workers can join later).';
        return;
      }
      const words = task.value.trim();
      const handoff = pics.hasPackage(words) ? await pics.takeHandoff(words) : null;
      if (pics.hasPackage(words) && !handoff) return; // the package's chip says what went wrong
      const pictures = pics.take();
      bus.emit('team:create', { name: name.value.trim() || 'Team', manager, workers, task: words || (handoff ? undefined : pictures.length ? 'Build what the pictures show.' : undefined), pictures, handoff });
      pop.hidden = true;
    };
    const buttons = el('div', 'buttons');
    buttons.append(create, cancel);
    if (!free.length) {
      body.replaceChildren(el('p', 'hint', 'Everyone is on a team already. Change roles from the Staff list, or say it in a terminal.'), cancel);
    } else {
      form.append(el('label', undefined, 'Name'), name, el('label', undefined, 'Who does what'), table, el('label', undefined, 'Task'), task, pics.strip, error, buttons);
      body.replaceChildren(form);
    }
    pop.hidden = false;
  };

  byId('new-team').onclick = open;
  bus.on('team:new', open);
  byId('team-close').onclick = () => (pop.hidden = true);
  bus.on('agents', (views: AgentView[]) => (agents = views));
  bus.on('teams', (list: Team[]) => (teams = list));
}

const SKILL_GROUPS: [string, (s: SkillInfo) => boolean][] = [
  ['Your skills', (s) => s.source === 'user'],
  ['From claude.ai', (s) => s.source === 'claude.ai sync'],
  ['From the projects folder', (s) => s.source === 'project'],
  ['From plugins', (s) => !['user', 'claude.ai sync', 'project'].includes(s.source)],
];

/** The Skills window: tick what this agent may use, from what's installed on this machine. */
function pickSkills(a: AgentView) {
  const pop = byId('skills-pop');
  const body = byId('skills-body');
  byId('skills-title').textContent = `Skills for ${a.name}`;
  byId('skills-close').onclick = () => (pop.hidden = true);
  body.replaceChildren(el('p', 'hint', 'Looking at what’s installed...'));
  pop.hidden = false;

  const office = (window as { office?: { skills?: { list(engine: string): Promise<{ skills: SkillInfo[]; error?: string }> } } }).office;
  void (office?.skills?.list(a.status.engine) ?? Promise.resolve({ skills: [] as SkillInfo[], error: undefined })).then(({ skills, error }) => {
    if (pop.hidden) return;
    const close = el('button', undefined, 'Close');
    close.onclick = () => (pop.hidden = true);
    if (!skills.length) {
      body.replaceChildren(el('p', 'hint', error ? `Couldn’t list the skills: ${error}` : 'No skills installed yet. Add some to Claude Code and they’ll show up here.'), close);
      return;
    }
    const chosen = new Set(a.skills);
    const search = el('input');
    search.placeholder = `Search ${skills.length} skills...`;
    const list = el('div', 'skills-list');
    const count = el('span', 'hint');
    const showCount = () => (count.textContent = chosen.size ? `${chosen.size} picked` : 'None picked: they still use any skill that fits');

    const row = (s: SkillInfo) => {
      const label = el('label', 'skill');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = chosen.has(s.id);
      box.onchange = () => {
        if (box.checked) chosen.add(s.id);
        else chosen.delete(s.id);
        showCount();
      };
      const about = el('span', 'hint', s.description);
      about.title = s.description;
      label.append(box, el('b', undefined, s.name), about);
      return label;
    };
    const fill = () => {
      const q = search.value.trim().toLowerCase();
      const shown = skills.filter((s) => `${s.id} ${s.description}`.toLowerCase().includes(q));
      const parts: HTMLElement[] = [];
      for (const [title, inGroup] of SKILL_GROUPS) {
        const group = shown.filter(inGroup);
        if (group.length) parts.push(el('h4', undefined, title), ...group.map(row));
      }
      list.replaceChildren(...(parts.length ? parts : [el('p', 'hint', 'Nothing matches.')]));
    };
    search.oninput = fill;
    fill();
    showCount();

    const forNew = el('input');
    forNew.type = 'checkbox';
    const newHires = el('label', 'check');
    newHires.append(forNew, 'Give new hires these skills too');
    const save = el('button', 'primary', 'Save');
    save.onclick = () => {
      const picked = [...chosen];
      bus.emit('agent:skills', { id: a.id, skills: picked });
      if (forNew.checked) bus.emit('settings:save', { ...settings, defaultSkills: picked });
      pop.hidden = true;
    };
    close.textContent = 'Cancel';
    const buttons = el('div', 'buttons');
    buttons.append(save, close);
    const foot = el('div', 'row');
    foot.append(count);
    body.replaceChildren(search, list, foot, newHires, buttons);
    search.focus();
  });
}

/** Lo-fi music: on/off and volume, remembered between runs. */
function initMusic() {
  const button = byId('music') as HTMLButtonElement;
  const slider = byId('volume') as HTMLInputElement;
  const note = byId('music-note');
  const tab = byId('tab-music');
  const KEY = 'lgih.music';
  let prefs = { on: true, volume: 0.5 };
  try {
    prefs = { ...prefs, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    // defaults it is
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      // not remembered, that's fine
    }
  };
  const music = new Lofi();
  music.setVolume(prefs.volume);
  slider.value = String(Math.round(prefs.volume * 100));
  let stalled = false;
  const show = () => {
    button.textContent = stalled ? '♪ Try again' : prefs.on ? '♪ Stop the music' : '♪ Play music';
    tab.classList.toggle('off', stalled || !prefs.on);
    note.textContent = stalled
      ? "The sound device stopped taking audio, so the music stopped. On WSL that's WSL's audio bridge to Windows: restarting WSL (wsl --shutdown in a Windows terminal) fixes it."
      : prefs.on ? 'Lo-fi beats for the night shift.' : 'The office is quiet.';
  };
  music.onStall = () => {
    stalled = true;
    show();
  };
  button.onclick = () => {
    if (stalled) {
      stalled = false;
      prefs.on = true;
      music.start();
    } else {
      prefs.on = !prefs.on;
      if (prefs.on) music.start();
      else music.stop();
    }
    save();
    show();
  };
  slider.oninput = () => {
    prefs.volume = Number(slider.value) / 100;
    music.setVolume(prefs.volume);
    save();
  };
  if (prefs.on) music.start();
  bus.on('shutdown', () => music.fadeOut());
  // browsers only let audio play after the first click or key press
  const wake = () => music.resume();
  window.addEventListener('pointerdown', wake);
  window.addEventListener('keydown', wake);
  show();
}

/** The last thing on screen when the app closes. */
function initGoodbye() {
  const box = byId('goodbye');
  byId('goodbye-name').textContent = `Goodbye, ${OWNER}.`;
  bus.on('shutdown', () => {
    document.body.classList.add('leaving');
    for (const m of document.querySelectorAll<HTMLElement>('.modal')) m.hidden = true;
  });
  bus.on('goodbye', () => {
    box.hidden = false;
    requestAnimationFrame(() => box.classList.add('shown'));
  });
  // Electron tells us when the window is closing; the office plays lights-out, then lets it go
  const office = (window as { office?: { app?: { onClosing(cb: (done: () => void) => void): void } } }).office;
  office?.app?.onClosing((done) => bus.emit('shutdown', done));
}

export function initHud() {
  initPanels();
  initGoodbye();
  initWindows();
  initMusic();
  initOffice();
  initUsage();
  initTeams();
  initTerminals();
  initDeck();
  const list = byId('agent-list');
  const requests = byId('requests');
  const inspect = byId('inspect');
  const shipped = byId('shipped');
  const hire = byId('hire') as HTMLButtonElement;
  const auto = byId('auto') as HTMLInputElement;
  const clock = byId('clock');

  let agents: AgentView[] = [];
  let approvals: ApprovalView[] = [];
  let selected: string | null = null;

  const decision = (id: string) => {
    const row = el('div', 'buttons');
    const yes = el('button', undefined, 'Approve');
    const no = el('button', undefined, 'Deny');
    yes.onclick = () => bus.emit('approval:resolve', { id, ok: true });
    no.onclick = () => bus.emit('approval:resolve', { id, ok: false });
    row.append(yes, no);
    return row;
  };

  let teams: Team[] = [];

  const row = (a: AgentView, role?: Role) => {
    const li = el('li', a.id === selected ? 'sel' : undefined);
    if (role) li.classList.add('member');
    const dot = el('span', 'dot');
    dot.style.background = DOT[a.activity];
    li.append(dot, el('b', undefined, a.name), rolePick(a, role), el('span', 'status', labelOf(a)), termButton('term:open', a.id, `Open ${a.name}'s terminal`));
    li.onclick = () => {
      bus.emit('select', a.id);
      bus.emit('focus', a.id);
    };
    return li;
  };

  /** Solo, manager or worker of any team, in one click. */
  const rolePick = (a: AgentView, role?: Role) => {
    const sel = el('select', `role-pick role ${role ?? 'solo'}`);
    sel.title = `${a.name}'s role. You can also say it in a terminal: "${a.name} you're the manager, ..."`;
    const add = (value: string, label: string) => {
      const o = el('option', undefined, label);
      o.value = value;
      sel.append(o);
    };
    add('solo', 'Solo');
    for (const t of teams) {
      add(`manager:${t.id}`, `Manager · ${t.name}`);
      add(`worker:${t.id}`, `Worker · ${t.name}`);
    }
    add('manager:new', 'Manager · new team');
    const mine = teams.find((t) => t.manager === a.id || t.workers.includes(a.id));
    sel.value = mine ? `${role}:${mine.id}` : 'solo';
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = () => {
      const [r, team] = sel.value.split(':') as [Role | 'solo', string];
      if (r === 'solo') bus.emit('team:leave', a.id);
      else if (team === 'new') bus.emit('team:create', { name: nextTeamName(teams), manager: a.id, workers: [] });
      else bus.emit('team:join', { id: a.id, team, role: r });
    };
    return sel;
  };

  const renderList = () => {
    if (!agents.length) {
      list.replaceChildren(el('li', 'empty', 'Nobody in yet...'));
      return;
    }
    const views = new Map(agents.map((a) => [a.id, a]));
    const rows: HTMLElement[] = [];
    const inTeam = new Set<string>();
    for (const t of teams) {
      const head = el('li', 'team-head');
      const disband = el('button', 'small', 'Disband');
      disband.onclick = (e) => {
        e.stopPropagation();
        bus.emit('team:disband', t.id);
      };
      head.title = `Open ${t.name}'s terminal: talk to the whole team`;
      head.onclick = () => bus.emit('term:team', t.id);
      const right = el('span', 'buttons');
      right.append(termButton('term:team', t.id, head.title, ' Team'), disband);
      head.append(el('b', undefined, t.name), right);
      rows.push(head);
      for (const [id, role] of [[t.manager, 'manager'], ...t.workers.map((w) => [w, 'worker'])] as [string, Role][]) {
        const a = views.get(id);
        if (a) rows.push(row(a, role));
        inTeam.add(id);
      }
    }
    const solo = agents.filter((a) => !inTeam.has(a.id));
    if (teams.length && solo.length) rows.push(el('li', 'team-head', 'On their own'));
    rows.push(...solo.map((a) => row(a)));
    list.replaceChildren(...rows);
  };

  bus.on('teams', (list: Team[]) => {
    teams = list;
    renderList();
  });

  const renderRequests = () => {
    badge('requests', approvals.length, approvals.length > 0);
    if (!approvals.length) {
      requests.replaceChildren(el('li', 'empty', 'No pending requests.'));
      return;
    }
    requests.replaceChildren(
      ...approvals.map((p) => {
        const li = el('li');
        if (p.ask?.kind === 'question') {
          // questions get answered in their terminal, where the options are
          const open = el('button', undefined, 'Answer in terminal');
          open.onclick = () => bus.emit('term:open', p.id);
          const row = el('div', 'buttons');
          row.append(open);
          li.append(el('b', undefined, `${p.name} has a question`), el('div', 'task', p.ask.questions.map((q) => q.question).join(' · ')), row);
        } else if (p.ask?.kind === 'install') {
          li.append(el('b', undefined, `${p.name} wants to install a plugin`), el('code', undefined, p.ask.plugin), ...(p.ask.why ? [el('div', 'task', p.ask.why)] : []), decision(p.id));
        } else li.append(el('b', undefined, `${p.name} wants to run`), el('code', undefined, p.detail.replace(/^\$ /, '')), decision(p.id));
        return li;
      }),
    );
  };

  /** Built once per selected agent, then updated in place so typing isn't wiped by refreshes. */
  let panel: { id: string; status: HTMLElement; task: HTMLElement; usage: HTMLElement; decision: HTMLElement; log: HTMLElement; model: HTMLSelectElement; ideas: HTMLInputElement; ideasRow: HTMLElement; skills: HTMLButtonElement; skillTags: HTMLElement; skillsShown: string; shown: string } | null = null;

  const buildInspect = (a: AgentView) => {
    const who = el('div', 'who');
    const img = el('img');
    img.src = a.avatar;
    img.alt = a.name;
    const info = el('div');
    const status = el('div');
    const task = el('div', 'task');
    const usage = el('div', 'hint');
    info.append(el('b', undefined, a.name), status, task, usage);
    who.append(img, info);

    const controls = el('div', 'row controls');
    const engine = el('select');
    for (const e of settings.engines) {
      const o = el('option', undefined, e.name);
      o.value = e.id;
      engine.append(o);
    }
    engine.value = a.status.engine;
    const model = el('select');
    const fillModels = () => model.replaceChildren(...engineIn(settings, engine.value).models.map((m) => {
      const o = el('option', undefined, m.label);
      o.value = m.id;
      return o;
    }));
    fillModels();
    model.value = a.model;
    engine.onchange = () => {
      bus.emit('agent:engine', { id: a.id, engine: engine.value });
      fillModels();
      model.value = '';
    };
    model.onchange = () => bus.emit('agent:model', { id: a.id, model: model.value });
    const stop = el('button', undefined, 'Stop');
    stop.title = 'Interrupt what they are doing right now';
    stop.onclick = () => bus.emit('agent:stop', a.id);
    const label = el('label', 'check', 'Model ');
    // only worth showing the engine when there's a choice
    if (settings.engines.length > 1) label.prepend(engine);
    label.append(model);
    const fire = el('button', 'danger', 'Fire');
    fire.title = `Let ${a.name} go for good`;
    fire.onclick = () => {
      // ask first, right here
      const sure = el('div', 'confirm');
      const yes = el('button', 'danger', `Yes, fire ${a.name}`);
      const no = el('button', undefined, 'Keep');
      yes.onclick = () => {
        bus.emit('agent:fire', a.id);
        panels.close('agent');
      };
      no.onclick = () => sure.replaceWith(controls);
      sure.append(el('span', undefined, `${a.name} stops, packs up and leaves. Their branches stay.`), yes, no);
      controls.replaceWith(sure);
    };
    const skills = el('button');
    skills.title = `${a.name}'s go-to skills (they can use every installed skill)`;
    skills.hidden = !a.real;
    skills.onclick = () => {
      const now = agents.find((x) => x.id === a.id);
      if (now) pickSkills(now);
    };
    const terminal = el('button', undefined, '>_ Terminal');
    terminal.title = `Talk to ${a.name} in a terminal`;
    terminal.onclick = () => bus.emit('term:open', a.id);
    const buttons = el('div', 'buttons');
    buttons.append(terminal, skills, stop, fire);
    controls.append(label, buttons);

    const ideasRow = el('label', 'check ideas');
    const ideas = el('input');
    ideas.type = 'checkbox';
    ideas.checked = a.status.ideas;
    ideas.onchange = () => bus.emit('agent:ideas', { id: a.id, on: ideas.checked });
    ideasRow.title = `Ticked: when ${a.name} is left with nothing to do for a few minutes (see Settings), they look through the projects and pitch an idea in their terminal. Unticked: they stay idle until you message them.`;
    ideasRow.append(ideas, el('span', undefined, 'Come up with ideas'));

    const skillTags = el('div', 'skill-tags');
    const decisionSlot = el('div');
    const log = el('pre', 'log');
    const chat = el('form', 'chat');
    const input = el('input');
    input.placeholder = `Message ${a.name}... (paste a picture, or drop files to hand over)`;
    const pics = acceptPictures(input);
    const send = el('button', undefined, 'Send');
    send.type = 'submit';
    chat.append(input, send);
    chat.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (pics.hasPackage(text)) {
        const handoff = await pics.takeHandoff(text);
        if (!handoff) return;
        bus.emit('handoff', { id: a.id, text, pictures: pics.take(), handoff });
        input.value = '';
        return;
      }
      if (!text && !pics.count) return;
      bus.emit('agent:say', { id: a.id, text: text || 'Have a look at this picture.', pictures: pics.take() });
      input.value = '';
    };
    inspect.replaceChildren(who, controls, ideasRow, skillTags, decisionSlot, log, pics.strip, chat);
    panel = { id: a.id, status, task, usage, decision: decisionSlot, log, model, ideas, ideasRow, skills, skillTags, skillsShown: '', shown: '' };
  };

  const renderInspect = () => {
    const a = agents.find((x) => x.id === selected);
    if (!a) {
      panel = null;
      inspect.replaceChildren(el('p', 'hint', 'Click an employee to see what they are up to.'));
      return;
    }
    if (panel?.id !== a.id) buildInspect(a);
    const p = panel!;
    if (document.activeElement !== p.ideas) p.ideas.checked = a.status.ideas;
    // workers take their tasks from the manager
    p.ideasRow.hidden = a.role === 'worker';
    p.status.textContent = a.team ? `${labelOf(a)} · ${a.role === 'manager' ? 'Manager' : 'Worker'}, ${a.team}` : labelOf(a);
    p.task.textContent = a.task || '—';
    p.usage.textContent = a.usage ? `${tokens(a.usage.tokens)} tokens · ${dollars(a.usage.cost)} at API prices` : '';
    if (document.activeElement !== p.model) p.model.value = a.model;
    p.skills.textContent = a.skills.length ? `Skills (${a.skills.length})` : 'Skills';
    if (p.skillsShown !== a.skills.join()) {
      p.skillsShown = a.skills.join();
      p.skillTags.replaceChildren(...a.skills.map((id) => {
        const tag = el('span', 'chip skill-tag', id.split(':').pop());
        tag.title = id;
        const remove = el('button', 'x', '×');
        remove.title = `Take ${id} away from ${a.name}`;
        remove.setAttribute('aria-label', remove.title);
        remove.onclick = () => bus.emit('agent:skills', { id: a.id, skills: a.skills.filter((s) => s !== id) });
        tag.append(remove);
        return tag;
      }));
    }
    const waiting = approvals.some((x) => x.id === a.id);
    if (waiting !== !!p.decision.firstChild) p.decision.replaceChildren(...(waiting ? [decision(a.id)] : []));
    const key = `${a.log.length}|${a.log[a.log.length - 1] ?? ''}`;
    if (p.shown !== key) {
      const atBottom = p.log.scrollHeight - p.log.scrollTop - p.log.clientHeight < 30;
      p.log.textContent = a.log.join('\n');
      p.shown = key;
      if (atBottom) p.log.scrollTop = p.log.scrollHeight;
    }
  };

  bus.on('agents', (views: AgentView[]) => {
    agents = views;
    renderList();
    renderInspect();
  });
  bus.on('approvals', (list: ApprovalView[]) => {
    approvals = list;
    renderRequests();
    renderInspect();
  });
  bus.on('select', (id: string, openPanel = true) => {
    selected = id;
    renderList();
    renderInspect();
    if (openPanel) panels.open('agent');
  });
  bus.on('shipped', (n: number) => (shipped.textContent = `Shipped: ${n}`));
  bus.on('hire:full', () => {
    hire.disabled = true;
    hire.textContent = 'Floor is full';
  });
  bus.on('hire:open', () => {
    hire.disabled = false;
    hire.textContent = 'Hire agent';
  });

  hire.onclick = () => {
    ding();
    bus.emit('hire');
  };
  auto.onchange = () => bus.emit('autoapprove', auto.checked);

  byId('zoom-in').onclick = () => bus.emit('zoom', 'in');
  byId('zoom-out').onclick = () => bus.emit('zoom', 'out');
  byId('zoom-fit').onclick = () => bus.emit('zoom', 'fit');
  bus.on('zoom:level', (z: number) => (byId('zoom-level').textContent = `${Math.round(z * 100)}%`));

  const tick = () => (clock.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  tick();
  setInterval(tick, 10_000);

  renderList();
  renderRequests();
  renderInspect();
}
