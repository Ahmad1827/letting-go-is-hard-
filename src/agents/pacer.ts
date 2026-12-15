import { bus } from '../bus';
import type { Limits } from './crew';
import type { PacerMode } from './pace';
import type { Settings } from './types';
import type { AgentView } from '../ui/hud';

/**
 * The pacer: watches the plan's usage windows (5-hour, weekly, weekly per model)
 * and keeps the office from running into a limit.
 *
 * - 'guard' lets everyone work at full pace and only steps in just before a limit:
 *   nobody starts anything of their own, then whoever is working is put on hold
 *   until the window resets, keeping their job and conversation.
 * - 'steady' (24/7) spreads the usage evenly over each window: by halfway through
 *   the week, about half the week's usage. Running ahead of that line slows the
 *   office down, and running well ahead pauses it until the line catches up, so
 *   the work never stops for hours at a hard limit.
 *
 * The state is go (nothing to do), slow (nobody starts anything of their own,
 * like looking for ideas) or stop (whoever is working goes on hold).
 */

export type PaceState = 'go' | 'slow' | 'stop';

export interface PaceReading {
  state: PaceState;
  /** The window that decided it (five_hour, seven_day, seven_day_sonnet...). */
  window?: string;
  /** How much of that window is used, and how much the pace allows by now (0..1). */
  used?: number;
  allowed?: number;
  /** When it's expected to be back to go (ms since epoch). */
  until?: number;
}

const HOUR = 3_600_000;
const durationOf = (w: string) => (w === 'five_hour' ? 5 * HOUR : w.startsWith('seven_day') ? 7 * 24 * HOUR : 0);

/** Never plan to use more than this much of a window. */
const CEILING = 0.95;
/**
 * Steady: how far ahead of the even line a window may start (the first stretch
 * of a 5-hour window would otherwise allow almost nothing), and how far past the
 * line it may get before everyone is paused rather than just slowed.
 */
const STEADY = { five_hour: { burst: 0.1, margin: 0.05 }, week: { burst: 0.03, margin: 0.02 } };
/** Guard: slow down here, pause here. */
const GUARD = { five_hour: { slow: 0.85, stop: 0.92 }, week: { slow: 0.9, stop: 0.96 } };
/** Numbers older than this aren't acted on. */
const STALE = 20 * 60_000;

const RANK: Record<PaceState, number> = { go: 0, slow: 1, stop: 2 };

/** Where one window stands. */
function readWindow(key: string, used: number, resetsAt: number, mode: PacerMode, now: number): PaceReading {
  const d = durationOf(key);
  const reset = resetsAt * 1000;
  // a window that has already reset (or isn't running) has nothing used
  if (!d || reset <= now) return { state: 'go' };
  const start = reset - d;
  const kind = key === 'five_hour' ? 'five_hour' : 'week';
  if (mode === 'guard') {
    const g = GUARD[kind];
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

/** Where the office stands: the worst of the windows. */
export function readPace(limits: Limits | null, mode: PacerMode, now = Date.now()): PaceReading {
  if (mode === 'off' || !limits || now - limits.at > STALE) return { state: 'go' };
  let worst: PaceReading = { state: 'go' };
  for (const [key, w] of Object.entries(limits.windows)) {
    const r = readWindow(key, w.utilization, w.resetsAt, mode, now);
    if (RANK[r.state] > RANK[worst.state] || (r.state === worst.state && r.state !== 'go' && (r.until ?? 0) > (worst.until ?? 0))) worst = r;
  }
  return worst;
}

const WINDOW_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };
export const windowName = (w: string) => WINDOW_NAMES[w] ?? `weekly ${w.replace(/^seven_day_/, '')}`;

const clock = (ms: number) => {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
};

/** The reading in a line, for the usage panel and the terminals. */
export function describePace(r: PaceReading, mode: PacerMode): string {
  if (mode === 'off') return 'Pacer off: nothing stops the work before a limit.';
  if (r.state === 'go') return mode === 'steady' ? 'On pace: usage is spread evenly over each window.' : 'Plenty left: the pacer steps in just before a limit.';
  const pct = (x?: number) => `${Math.round((x ?? 0) * 100)}%`;
  const where = `${windowName(r.window!)} usage ${pct(r.used)}${mode === 'steady' ? `, ${pct(r.allowed)} allowed by now` : ''}`;
  const when = r.until ? ` until about ${clock(r.until)}` : '';
  return r.state === 'slow' ? `Slowing down (${where}): nobody starts anything of their own${when}.` : `Paused (${where}): whoever was working is on hold${when}.`;
}

// ---------------------------------------------------------------- the office side

let mode: PacerMode = 'guard';
let limits: Limits | null = null;
let staff: AgentView[] = [];
let reading: PaceReading = { state: 'go' };
/** Who the pacer put on hold, to bring back when it's go again. */
let held: string[] = [];
/** Reopened by the owner during this pause: left alone until it's over. */
const overridden = new Set<string>();
/** Set while the pacer itself holds or reopens someone, so that isn't taken for the owner's doing. */
let acting = false;

const KEY = 'lgih.pacer';
try {
  held = JSON.parse(localStorage.getItem(KEY) ?? '[]');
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

export const paceReading = () => reading;
export const pacerMode = () => mode;

function update() {
  const was = reading.state;
  reading = readPace(limits, mode);
  const now = reading.state;
  if (now === 'stop' && was !== 'stop') {
    // the moment a pause starts: whoever is working goes on hold
    const why = `Pacing usage: {name} is on hold. ${describePace(reading, mode)}`;
    const ids = staff.filter((a) => a.real && !overridden.has(a.id) && BUSY.has(a.status.phase)).map((a) => a.id);
    acting = true;
    for (const id of ids) {
      if (!held.includes(id)) held.push(id);
      // soft: whoever is mid-job finishes the step they're on and writes a handover note first
      bus.emit('agent:hold', { id, on: true, why, soft: true });
    }
    acting = false;
    save();
  }
  if (now !== 'stop' && held.length) {
    // back on pace: everyone the pacer stopped goes back to work, a little apart
    const back = held.splice(0);
    save();
    back.forEach((id, i) =>
      window.setTimeout(() => {
        acting = true;
        bus.emit('agent:hold', { id, on: false });
        acting = false;
      }, i * 1500),
    );
  }
  if (now === 'go') overridden.clear();
  bus.emit('pacer:slow', now !== 'go');
  bus.emit('pacer', reading, mode);
}

bus.on('usage:limits', (l: Limits) => {
  limits = l;
  update();
});
bus.on('settings', (s: Settings) => {
  mode = s.pacer ?? 'guard';
  update();
});
bus.on('agents', (views: AgentView[]) => (staff = views));
// reopened (or held) by the owner: a reopen of someone the pacer stopped lets them carry on through this pause
bus.on('agent:hold', ({ id, on }: { id: string; on: boolean }) => {
  if (acting) return;
  if (!on && held.includes(id)) {
    held = held.filter((x) => x !== id);
    overridden.add(id);
    save();
  }
});
// the line moves with the clock, not only when new numbers come in
window.setInterval(update, 60_000);
