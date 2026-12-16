import { bus } from '../bus';
import type { Limits } from './crew';
import type { PacerMode } from './pace';
import { plansIn, poolName, poolOfEngine, usd, type Pool, type SpendStatus } from './pools';
import type { Settings } from './types';
import type { AgentView } from '../ui/hud';

/**
 * The pacer keeps the office from running into a limit. There are two kinds,
 * each watched on its own and each only stopping the agents it applies to
 * (see pools.ts):
 *
 * - the Claude plan's usage windows (5-hour, weekly, weekly per model), for
 *   agents on the plan; a ChatGPT plan's windows, for agents on Codex on it;
 *   a Google account's quota window (weekly on Plus and up), for agents on
 *   Antigravity on it; each account on its own, when there's more than one;
 * - the spending cap (USD a day, a month), for agents on engines paid by the
 *   token: other providers, or Claude on an API key.
 *
 * - 'guard' lets everyone work at full pace and only steps in just before a limit:
 *   nobody starts anything of their own, then whoever is working is put on hold
 *   until the window resets, keeping their job and conversation.
 * - 'steady' (24/7) spreads the usage evenly over each window: by halfway through
 *   the week (or the day, or the month), about half of it. Running ahead of that
 *   line slows the office down, and running well ahead pauses it until the line
 *   catches up, so the work never stops for hours at a hard limit.
 *
 * The state is go (nothing to do), slow (nobody starts anything of their own,
 * like looking for ideas) or stop (whoever is working goes on hold).
 */

export type PaceState = 'go' | 'slow' | 'stop';

/** The pools the pacer watches; a model on this computer ('free') has nothing to watch. */
export type Paced = Exclude<Pool, 'free'>;

export interface PaceReading {
  state: PaceState;
  /** The window that decided it (five_hour, seven_day, seven_day_sonnet, spend_day, spend_month...). */
  window?: string;
  /** How much of that window is used, and how much the pace allows by now (0..1). */
  used?: number;
  allowed?: number;
  /** When it's expected to be back to go (ms since epoch). */
  until?: number;
}

/** A window as the pacer reads it; spending windows say when they began (a month isn't always as long). */
interface Window { utilization: number; resetsAt: number; startsAt?: number }

const HOUR = 3_600_000;
const durationOf = (key: string, w: Window) =>
  w.startsAt ? (w.resetsAt - w.startsAt) * 1000 : key === 'five_hour' ? 5 * HOUR : key.startsWith('seven_day') ? 7 * 24 * HOUR : 0;

/** Never plan to use more than this much of a window. */
const CEILING = 0.95;
type Kind = 'short' | 'long';
/** The 5-hour window and a day are short stretches; a week and a month long ones. */
const kindOf = (key: string): Kind => (key === 'five_hour' || key === 'spend_day' ? 'short' : 'long');
/**
 * Steady: how far ahead of the even line a window may start (the first stretch
 * of a window would otherwise allow almost nothing), and how far past the line
 * it may get before everyone is paused rather than just slowed.
 */
const STEADY: Record<Kind, { burst: number; margin: number }> = { short: { burst: 0.1, margin: 0.05 }, long: { burst: 0.03, margin: 0.02 } };
/**
 * Guard: slow down here, pause here. Money stops a little earlier than the
 * plan: a paused agent still finishes its step and writes a handover note,
 * and past the cap nothing more is spent at all.
 */
const GUARD: Record<Kind, { slow: number; stop: number }> = { short: { slow: 0.85, stop: 0.92 }, long: { slow: 0.9, stop: 0.96 } };
const GUARD_SPEND = { slow: 0.8, stop: 0.9 };
/** Numbers older than this aren't acted on. */
const STALE = 20 * 60_000;

const RANK: Record<PaceState, number> = { go: 0, slow: 1, stop: 2 };

/** Where one window stands. */
function readWindow(key: string, w: Window, mode: PacerMode, now: number): PaceReading {
  const d = durationOf(key, w);
  const reset = w.resetsAt * 1000;
  const used = w.utilization;
  // a window that has already reset (or isn't running) has nothing used
  if (!d || reset <= now) return { state: 'go' };
  const start = reset - d;
  const kind = kindOf(key);
  if (mode === 'guard') {
    const g = key.startsWith('spend_') ? GUARD_SPEND : GUARD[kind];
    const state: PaceState = used >= g.stop ? 'stop' : used >= g.slow ? 'slow' : 'go';
    return { state, window: key, used, allowed: g.slow, until: reset };
  }
  const { burst, margin } = STEADY[kind];
  const elapsed = Math.min(1, Math.max(0, (now - start) / d));
  const allowed = Math.min(1, elapsed + burst) * CEILING;
  const state: PaceState = used <= allowed ? 'go' : used > allowed + margin ? 'stop' : 'slow';
  // when the line catches up with what's used, or the reset if it never does in this window
  const catchUp = used / CEILING - burst;
  const until = catchUp >= 1 ? reset : start + Math.max(0, catchUp) * d;
  return { state, window: key, used, allowed, until };
}

/** Where a set of windows stands: the worst of them. */
export function readPace(limits: { windows: Record<string, Window>; at: number } | null, mode: PacerMode, now = Date.now()): PaceReading {
  if (mode === 'off' || !limits || now - limits.at > STALE) return { state: 'go' };
  let worst: PaceReading = { state: 'go' };
  for (const [key, w] of Object.entries(limits.windows)) {
    const r = readWindow(key, w, mode, now);
    if (RANK[r.state] > RANK[worst.state] || (r.state === worst.state && r.state !== 'go' && (r.until ?? 0) > (worst.until ?? 0))) worst = r;
  }
  return worst;
}

const WINDOW_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly', spend_day: "today's spending", spend_month: "this month's spending" };
/** A window Claude Code or Codex names only by its length (window_43200m): 30-day, 12-hour. */
export function spanName(w: string): string | undefined {
  const m = /^window_(\d+)m$/.exec(w);
  if (!m) return undefined;
  const mins = Number(m[1]);
  return mins % 1440 === 0 ? `${mins / 1440}-day` : mins % 60 === 0 ? `${mins / 60}-hour` : `${mins}-minute`;
}
export const windowName = (w: string) => WINDOW_NAMES[w] ?? spanName(w) ?? `weekly ${w.replace(/^seven_day_/, '')}`;

const clock = (ms: number) => {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return time;
  // more than a week off (the month's cap): the date, not a weekday
  return ms - Date.now() > 6 * 86_400_000 ? `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}` : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
};

/** The reading in a line, for the usage panel and the terminals. `pool` says whose limit it is. */
export function describePace(r: PaceReading, mode: PacerMode, pool: Paced = 'plan'): string {
  if (mode === 'off') return 'Pacer off: nothing stops the work before a limit.';
  if (r.state === 'go') {
    if (pool === 'metered') return mode === 'steady' ? 'On pace: spending is spread evenly over the day and the month.' : 'Within the cap: the pacer steps in just before it.';
    return mode === 'steady' ? 'On pace: usage is spread evenly over each window.' : 'Plenty left: the pacer steps in just before a limit.';
  }
  const pct = (x?: number) => `${Math.round((x ?? 0) * 100)}%`;
  const where = `${windowName(r.window!)} ${r.window!.startsWith('spend_') ? `at ${pct(r.used)} of the cap` : `usage ${pct(r.used)}`}${mode === 'steady' ? `, ${pct(r.allowed)} allowed by now` : ''}`;
  const when = r.until ? ` until about ${clock(r.until)}` : '';
  // the Claude plan on this computer goes without saying
  const who = pool === 'plan' ? '' : pool === 'metered' ? 'on engines paid by the token ' : `on the ${settings ? poolName(pool, settings) : pool} `;
  return r.state === 'slow' ? `Slowing down (${where}): nobody ${who}starts anything of their own${when}.` : `Paused (${where}): whoever was working ${who}is on hold${when}.`;
}

// ---------------------------------------------------------------- the office side

let mode: PacerMode = 'guard';
let settings: Settings | null = null;
/** Each account's windows: Claude's, a ChatGPT plan's (from Codex), a Google account's (from Antigravity). */
const limits = new Map<Pool, Limits>();
let spend: SpendStatus | null = null;
let staff: AgentView[] = [];
const readings: Partial<Record<Paced, PaceReading>> = {};
/** Who the pacer put on hold, by pool, to bring back when that pool is go again. */
let held: Partial<Record<Paced, string[]>> = {};
/** Reopened by the owner during this pause: left alone until it's over. */
const overridden = new Set<string>();
/** Set while the pacer itself holds or reopens someone, so that isn't taken for the owner's doing. */
let acting = false;

const KEY = 'lgih.pacer';
try {
  const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]');
  // saved before the spending cap: everyone held was held for the plan
  held = Array.isArray(saved) ? { ...held, plan: saved } : { ...held, ...saved };
} catch {
  // nothing saved
}
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(held));
  } catch {
    // not remembered: fine
  }
};

/** Working, or about to: what a pause stops. */
const BUSY = new Set(['work', 'research', 'pitching', 'queued']);

export const paceReadings = () => readings;
/** What there is to pace: every plan an engine is on, and the spending. */
const pacedPools = (): Paced[] => [...new Set<Pool>([...(settings ? plansIn(settings) : ['plan' as const]), 'metered'])].filter((p): p is Paced => p !== 'free');

/** Everyone the pacer stopped for a pool goes back to work, a little apart. */
function release(pool: Paced) {
  const back = held[pool]?.splice(0) ?? [];
  if (!back.length) return;
  save();
  back.forEach((id, i) =>
    window.setTimeout(() => {
      acting = true;
      bus.emit('agent:hold', { id, on: false });
      acting = false;
    }, i * 1500),
  );
}
export const readingOf = (pool: Paced): PaceReading => readings[pool] ?? { state: 'go' };
export const pacerMode = () => mode;

const poolOfView = (a: AgentView) => (settings ? poolOfEngine(settings, a.status.engine) : 'plan');

function update() {
  const pools = pacedPools();
  for (const pool of pools) {
    const next = pool === 'metered' ? readPace(spend ? { windows: spend.windows, at: spend.at } : null, mode) : readPace(limits.get(pool) ?? null, mode);
    const was = readingOf(pool).state;
    readings[pool] = next;
    const now = next.state;
    const list = (held[pool] ??= []);
    if (now === 'stop' && was !== 'stop') {
      // the moment a pause starts: whoever is working on this pool goes on hold
      const why = `Pacing ${pool === 'metered' ? 'spending' : pool === 'plan' ? 'usage' : `the ${settings ? poolName(pool, settings) : pool}`}: {name} is on hold. ${describePace(next, mode, pool)}`;
      const ids = staff.filter((a) => a.real && !overridden.has(a.id) && BUSY.has(a.status.phase) && poolOfView(a) === pool).map((a) => a.id);
      acting = true;
      for (const id of ids) {
        if (!list.includes(id)) list.push(id);
        // soft: whoever is mid-job finishes the step they're on and writes a handover note first
        bus.emit('agent:hold', { id, on: true, why, soft: true });
      }
      acting = false;
      save();
    }
    // back on pace
    if (now !== 'stop') release(pool);
  }
  // an account no engine is on any more is forgotten: whoever was held for it works elsewhere now, and goes back to work
  for (const pool of Object.keys(readings) as Paced[]) if (!pools.includes(pool)) delete readings[pool];
  // (only once the settings are in: until then nothing says which accounts there are)
  for (const pool of settings ? (Object.keys(held) as Paced[]) : [])
    if (!pools.includes(pool)) {
      release(pool);
      delete held[pool];
    }
  if (pools.every((p) => readingOf(p).state === 'go')) overridden.clear();
  bus.emit('pacer:slow', pools.filter((p) => readingOf(p).state !== 'go'));
  bus.emit('pacer', { ...readings }, mode);
}

bus.on('usage:limits', (l: Limits) => {
  limits.set(l.pool ?? 'plan', l);
  update();
});
bus.on('spend', (s: SpendStatus) => {
  spend = s;
  update();
});
bus.on('settings', (s: Settings) => {
  settings = s;
  mode = s.pacer ?? 'guard';
  update();
});
bus.on('agents', (views: AgentView[]) => (staff = views));
// reopened (or held) by the owner: a reopen of someone the pacer stopped lets them carry on through this pause
bus.on('agent:hold', ({ id, on }: { id: string; on: boolean }) => {
  if (acting || on) return;
  for (const pool of Object.keys(held) as Paced[]) {
    if (!held[pool]?.includes(id)) continue;
    held[pool] = held[pool]!.filter((x) => x !== id);
    overridden.add(id);
    save();
  }
});
// the line moves with the clock, not only when new numbers come in
window.setInterval(update, 60_000);

// spending on engines paid by the token, from the app (none in a plain browser)
const spendBridge = (window as { office?: { spend?: { get(): Promise<SpendStatus>; onUpdate(cb: (s: SpendStatus) => void): void } } }).office?.spend;
if (spendBridge) {
  spendBridge.onUpdate((s) => bus.emit('spend', s));
  void spendBridge.get().then((s) => bus.emit('spend', s));
}

export { usd };
