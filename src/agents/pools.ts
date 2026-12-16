import type { EngineConfig, Settings } from './types';

/**
 * Who pays for an engine's work, which decides what watches it:
 * - 'plan': the Claude subscription, watched through its usage windows
 * - 'chatgpt': Codex on a ChatGPT plan, watched through that plan's windows
 * - 'google': Antigravity (or Gemini CLI) on a Google account, watched through its quota's window
 * - 'metered': paid by the token (another provider, or Claude on an API key), watched by the spending cap
 * - 'free': a model on this computer, nothing to watch
 *
 * A plan is one account's: the login on this computer is the plain name
 * ('plan', 'chatgpt', 'google'), and another account is that name with which
 * login it is ('chatgpt@codex-2' for an engine on a login the app keeps for it,
 * 'plan@/home/me/.claude-work' for a Claude Code folder typed in), so each account
 * is watched and paced on its own, and engines on the same login share it.
 * electron/settings.mjs has the same rule (poolOf).
 */
export type PlanKind = 'plan' | 'chatgpt' | 'google';
export type Pool = PlanKind | `${PlanKind}@${string}` | 'metered' | 'free';

/** The plans, by name. */
export const PLAN_NAMES: Record<PlanKind, string> = { plan: 'Claude plan', chatgpt: 'ChatGPT plan', google: 'Google account' };

/** The harnesses agents can work in besides Claude Code, by name. */
export const HARNESS_NAMES = { codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini CLI' } as const;
export const harnessName = (eng: EngineConfig) => (eng.runner ? HARNESS_NAMES[eng.runner] : 'Claude Code');

/** Which kind of plan a pool is ('plan@...' is a Claude plan), or null for spending and free. */
export const planKind = (pool: Pool): PlanKind | null => (pool === 'metered' || pool === 'free' ? null : (pool.split('@')[0] as PlanKind));
/** Another account than the login on this computer. */
export const isOtherAccount = (pool: Pool) => pool.includes('@');

/** A Claude Code folder as written, so the same folder typed two ways is one account. */
const folder = (dir: string | undefined) => (dir ?? '').trim().replace(/[\\/]+$/, '');

export function poolOf(eng: EngineConfig | undefined, s: Settings): Pool {
  if (!eng) return s.plan === 'api' ? 'metered' : 'plan';
  if (eng.provider) return eng.provider.local ? 'free' : 'metered';
  if (eng.runner) {
    if (eng.auth === 'key') return 'metered';
    const kind = eng.runner === 'codex' ? 'chatgpt' : 'google';
    // its own login, kept by the app for this engine
    return eng.ownLogin ? `${kind}@${eng.id}` : kind;
  }
  const env = eng.env ?? {};
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return 'metered';
  if (s.plan === 'api') return 'metered';
  // its own login, kept by the app for this engine
  if (eng.ownLogin) return `plan@${eng.id}`;
  // the default engine's Claude Code folder is the plan's; another folder is another account
  const main = folder(s.engines.find((e) => e.id === s.defaultEngine)?.env?.CLAUDE_CONFIG_DIR);
  const dir = folder(env.CLAUDE_CONFIG_DIR);
  return dir === main ? 'plan' : `plan@${dir || '~'}`;
}

export const poolOfEngine = (s: Settings, engineId: string) => poolOf(s.engines.find((e) => e.id === engineId) ?? s.engines[0], s);

/** The plans the engines are on, the login on this computer first. */
export function plansIn(s: Settings): Pool[] {
  const pools = [...new Set(s.engines.map((e) => poolOf(e, s)))].filter((p) => planKind(p));
  return pools.sort((a, b) => Number(isOtherAccount(a)) - Number(isOtherAccount(b)) || a.localeCompare(b));
}

/** A plan by name: "ChatGPT plan", or for another account "ChatGPT plan (Codex 2)" after the engines on it. */
export function poolName(pool: Pool, s: Settings): string {
  if (pool === 'metered') return 'engines paid by the token';
  if (pool === 'free') return 'this computer';
  const base = PLAN_NAMES[planKind(pool)!];
  if (!isOtherAccount(pool)) return base;
  const names = s.engines.filter((e) => poolOf(e, s) === pool).map((e) => e.name);
  return `${base} (${names.join(', ') || pool.split('@')[1]})`;
}

/** Money spent on engines paid by the token, as electron/spend.mjs reports it. */
export interface SpendStatus {
  today: number;
  month: number;
  byToday: { engine: string; model: string; usd: number }[];
  byMonth: { engine: string; model: string; usd: number }[];
  cap: { day: number; month: number };
  /** The cap as windows the pacer reads like the plan's (spend_day, spend_month). */
  windows: Record<string, { utilization: number; resetsAt: number; startsAt: number }>;
  /** Models used today that have no price, so their spending isn't counted. */
  unpriced: { engine: string; model: string }[];
  at: number;
}

/** Dollars, with a third decimal under a dollar so a small cap doesn't read as already spent. */
export const usd = (n: number) => (n === 0 ? '$0' : n < 0.001 ? '<$0.001' : n < 1 ? `$${n.toFixed(3)}` : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n)}`);
