// Money spent on engines paid by the token, by day, engine and model, and the
// owner's spending cap: a daily and a monthly limit in USD (0 = none).
//
// What's counted: every call through the gateway (priced from the engine's
// models, or by the provider itself), and Claude Code's own cost for Claude
// engines on an API key. Days are local days, months calendar months.
import { app } from 'electron';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

const file = () => path.join(app.getPath('userData'), 'spend.json');
/** Two months of days: enough for this month and last. */
const KEEP_DAYS = 62;

/** { 'YYYY-MM-DD': { [engine]: { [model]: usd } } } */
let days = null;
/** Calls nobody could price (a model with no price set), by engine and model, today. */
let unpriced = {};
let timer = null;
const listeners = new Set();

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function load() {
  if (days) return days;
  try {
    days = JSON.parse(readFileSync(file(), 'utf8')).days ?? {};
  } catch {
    days = {};
  }
  return days;
}

function save() {
  timer = null;
  try {
    const tmp = `${file()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ days }));
    renameSync(tmp, file());
  } catch {
    // counted for this run only
  }
}

/** Count a call's cost. `usd` undefined means it had no price: noted, so the owner can set one. */
export function addSpend(engine, model, usd) {
  load();
  const today = dayKey();
  if (usd === undefined) {
    const u = (unpriced[today] ??= {});
    u[`${engine}\u0000${model}`] = (u[`${engine}\u0000${model}`] ?? 0) + 1;
    for (const d of Object.keys(unpriced)) if (d !== today) delete unpriced[d];
  } else if (usd > 0) {
    const e = ((days[today] ??= {})[engine] ??= {});
    e[model] = (e[model] ?? 0) + usd;
    const oldest = dayKey(new Date(Date.now() - KEEP_DAYS * 86_400_000));
    for (const d of Object.keys(days)) if (d < oldest) delete days[d];
    timer ??= setTimeout(save, 1500);
  }
  for (const fn of listeners) fn();
}

export const onSpend = (fn) => listeners.add(fn);

/** Midnight tonight and the 1st of next month, in unix seconds; and when today and this month began. */
function bounds(now = new Date()) {
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const s = (d) => Math.round(d.getTime() / 1000);
  return { dayStart: s(dayStart), dayEnd: s(dayEnd), monthStart: s(monthStart), monthEnd: s(monthEnd) };
}

/**
 * Where spending stands: today and this month, by engine and model, and the
 * cap as usage windows the pacer reads like the plan's (spend_day, spend_month).
 */
export function spendStatus(cap = {}) {
  load();
  const now = new Date();
  const today = dayKey(now);
  const month = today.slice(0, 7);
  const sum = (filter) => {
    const by = {};
    let total = 0;
    for (const [d, engines] of Object.entries(days)) {
      if (!filter(d)) continue;
      for (const [e, models] of Object.entries(engines))
        for (const [m, usd] of Object.entries(models)) {
          total += usd;
          const k = `${e}\u0000${m}`;
          by[k] = (by[k] ?? 0) + usd;
        }
    }
    return { total, by: Object.entries(by).map(([k, usd]) => ({ engine: k.split('\u0000')[0], model: k.split('\u0000')[1], usd })).sort((a, b) => b.usd - a.usd) };
  };
  const d = sum((k) => k === today);
  const m = sum((k) => k.startsWith(month));
  const b = bounds(now);
  const windows = {};
  if (cap.day > 0) windows.spend_day = { utilization: d.total / cap.day, resetsAt: b.dayEnd, startsAt: b.dayStart };
  if (cap.month > 0) windows.spend_month = { utilization: m.total / cap.month, resetsAt: b.monthEnd, startsAt: b.monthStart };
  const missing = Object.keys(unpriced[today] ?? {}).map((k) => ({ engine: k.split('\u0000')[0], model: k.split('\u0000')[1] }));
  return { today: d.total, month: m.total, byToday: d.by, byMonth: m.by, cap: { day: cap.day || 0, month: cap.month || 0 }, windows, unpriced: missing, at: Date.now() };
}

/** Over the cap: which limit, and when it lifts (unix seconds); null if there's room. */
export function overCap(cap = {}) {
  const s = spendStatus(cap);
  const day = s.windows.spend_day;
  const month = s.windows.spend_month;
  if (month && month.utilization >= 1) return { message: `monthly spending (${usd(s.month)} of ${usd(cap.month)})`, resetsAt: month.resetsAt };
  if (day && day.utilization >= 1) return { message: `daily spending (${usd(s.today)} of ${usd(cap.day)})`, resetsAt: day.resetsAt };
  return null;
}

const usd = (n) => `$${n < 1 ? n.toFixed(3) : n < 100 ? n.toFixed(2) : Math.round(n)}`;

export function flushSpend() {
  if (timer) {
    clearTimeout(timer);
    save();
  }
}
