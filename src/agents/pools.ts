import type { EngineConfig, Settings } from './types';

/**
 * Who pays for an engine's work, which decides what watches it:
 * - 'plan': the Claude subscription, watched through its usage windows
 * - 'chatgpt': Codex on a ChatGPT plan, watched through that plan's windows
 * - 'google': Antigravity (or Gemini CLI) on a Google account, watched through its quota's window
 * - 'metered': paid by the token (another provider, or Claude on an API key), watched by the spending cap
 * - 'free': a model on this computer, nothing to watch
 * electron/settings.mjs has the same rule (poolOf).
 */
export type Pool = 'plan' | 'chatgpt' | 'google' | 'metered' | 'free';

/** The plans, by name. */
export const PLAN_NAMES: Record<'plan' | 'chatgpt' | 'google', string> = { plan: 'Claude plan', chatgpt: 'ChatGPT plan', google: 'Google account' };

/** The harnesses agents can work in besides Claude Code, by name. */
export const HARNESS_NAMES = { codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini CLI' } as const;
export const harnessName = (eng: EngineConfig) => (eng.runner ? HARNESS_NAMES[eng.runner] : 'Claude Code');

export function poolOf(eng: EngineConfig | undefined, s: Settings): Pool {
  if (!eng) return s.plan === 'api' ? 'metered' : 'plan';
  if (eng.provider) return eng.provider.local ? 'free' : 'metered';
  if (eng.runner) return eng.auth === 'key' ? 'metered' : eng.runner === 'codex' ? 'chatgpt' : 'google';
  const env = eng.env ?? {};
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return 'metered';
  return s.plan === 'api' ? 'metered' : 'plan';
}

export const poolOfEngine = (s: Settings, engineId: string) => poolOf(s.engines.find((e) => e.id === engineId) ?? s.engines[0], s);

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
