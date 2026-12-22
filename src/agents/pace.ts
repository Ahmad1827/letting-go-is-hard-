import type { Settings } from './types';

/**
 * How hard and how fast everyone works, traded against how much of the plan
 * it uses. Two picks set every knob at once: the plan (how much there is to
 * spend) and the style (how to spend it). Changing a knob by hand makes it
 * 'custom'.
 */

/** The Claude plan the knobs are sized for. */
export type Plan = 'pro' | 'max5' | 'max20' | 'api';
/** How to spend it. */
export type Style = 'minimize' | 'normal' | 'nonstop' | 'full';
export type Pace = Style | 'custom';
/** Claude Code's --effort; '' keeps the model's own. */
export type Effort = '' | 'high' | 'medium' | 'low';
/**
 * Watching the plan's usage windows: 'off'; 'guard' pauses everyone just before a
 * limit and carries on when it resets; 'steady' spreads the usage evenly over each
 * window so work never runs into a limit and stops for hours (see pacer.ts).
 */
export type PacerMode = 'off' | 'guard' | 'steady';

export type PaceKnobs = Pick<Settings, 'workEffort' | 'quickEffort' | 'contextCap' | 'tellLimit' | 'workerModel' | 'leanAll' | 'pitchAfterMin' | 'pitchModel' | 'subagents' | 'workMcp' | 'routing' | 'largeModel' | 'pacer'>;

export const PLANS: Record<Plan, { label: string; hint: string }> = {
  pro: { label: 'Pro', hint: 'The smallest plan: one or two agents at a time, Sonnet for real work, Haiku for the rest.' },
  max5: { label: 'Max 5x', hint: 'Room for a small team on Sonnet.' },
  max20: { label: 'Max 20x', hint: 'Room for whole teams, Opus included.' },
  api: { label: 'API key', hint: 'Paid by the token, with no usage windows: every token costs money. Set a spending cap below and the pacer keeps to it.' },
};

export const STYLES: Record<Style, { label: string; hint: string }> = {
  minimize: { label: 'Minimize', hint: 'Lowest usage: lighter thinking, Haiku workers, everyone works lean, short conversations, slow to pitch.' },
  normal: { label: 'Normal', hint: 'Full effort on approved work, cheap everything else. Pauses just before a limit and carries on when it resets.' },
  nonstop: { label: '24/7', hint: 'Spreads your usage evenly over each 5-hour window and the week, so the work never stops for hours at a limit. Slower, but it keeps going.' },
  full: { label: 'Full speed', hint: 'Best work, most usage: full effort on their own model, long conversations, quick to pitch.' },
};

const SONNET = 'claude-sonnet-5-6';
const HAIKU = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-6';

/** Each style as it suits a Max 5x plan; PLAN_TWEAKS adjusts it for the others. */
const BASE: Record<Style, PaceKnobs> = {
  minimize: { workEffort: 'medium', quickEffort: 'low', contextCap: 60_000, tellLimit: 3, workerModel: HAIKU, leanAll: true, pitchAfterMin: 30, pitchModel: HAIKU, subagents: false, workMcp: false, routing: true, largeModel: '', pacer: 'guard' },
  normal: { workEffort: '', quickEffort: 'medium', contextCap: 100_000, tellLimit: 6, workerModel: SONNET, leanAll: false, pitchAfterMin: 5, pitchModel: HAIKU, subagents: true, workMcp: true, routing: true, largeModel: '', pacer: 'guard' },
  nonstop: { workEffort: 'medium', quickEffort: 'low', contextCap: 60_000, tellLimit: 4, workerModel: SONNET, leanAll: false, pitchAfterMin: 15, pitchModel: HAIKU, subagents: false, workMcp: false, routing: true, largeModel: '', pacer: 'steady' },
  full: { workEffort: '', quickEffort: '', contextCap: 200_000, tellLimit: 12, workerModel: '', leanAll: false, pitchAfterMin: 2, pitchModel: '', subagents: true, workMcp: true, routing: false, largeModel: '', pacer: 'guard' },
};

const PLAN_TWEAKS: Record<Plan, Partial<Record<Style, Partial<PaceKnobs>>>> = {
  // little to spend: shorter conversations, fewer messages, no subagents
  pro: {
    normal: { contextCap: 80_000, tellLimit: 4, subagents: false },
    nonstop: { contextCap: 50_000, tellLimit: 3, pitchAfterMin: 30 },
    full: { contextCap: 150_000, tellLimit: 8 },
  },
  max5: {},
  // plenty: longer conversations, and 24/7 can afford full effort and everything on
  max20: {
    normal: { contextCap: 150_000, tellLimit: 8, pitchAfterMin: 3, largeModel: OPUS },
    nonstop: { workEffort: '', quickEffort: 'medium', contextCap: 100_000, tellLimit: 6, pitchAfterMin: 5, subagents: true, workMcp: true, largeModel: OPUS },
  },
  // no windows to watch, only the spending cap (when there is one): the same pacing, in dollars
  api: {},
};

/** Every knob for this plan and style. */
export function knobsFor(plan: Plan, style: Style): PaceKnobs {
  return { ...BASE[style], ...PLAN_TWEAKS[plan][style] };
}

/** What this plan and style come to, in a sentence. */
export function hintFor(plan: Plan, style: Style) {
  if (style === 'nonstop' && plan === 'pro') return `${STYLES.nonstop.hint} On Pro that means one agent working in short stretches around the clock, not a team at full speed.`;
  if (style === 'nonstop' && plan === 'api') return 'Spreads the spending cap evenly over the day and the month, so the money never runs out early. With no cap it runs as long as there is work, and every token is billed.';
  return STYLES[style].hint;
}

export const PACE_DEFAULTS: PaceKnobs & { pace: Pace; plan: Plan } = { plan: 'max5', pace: 'normal', ...knobsFor('max5', 'normal') };

const KNOBS = Object.keys(BASE.normal) as (keyof PaceKnobs)[];

/** Which style these knobs match for their plan, or 'custom'. */
export function paceOf(s: PaceKnobs & { plan: Plan }): Pace {
  for (const style of Object.keys(STYLES) as Style[]) {
    const k = knobsFor(s.plan, style);
    if (KNOBS.every((key) => s[key] === k[key])) return style;
  }
  return 'custom';
}

/** The presets before plans existed (and the styles themselves), and the style each becomes. */
const OLD: Record<string, Style> = { thrifty: 'minimize', balanced: 'normal', full: 'full', minimize: 'minimize', normal: 'normal', nonstop: 'nonstop' };

/**
 * Settings saved before plans and styles: pick the plan (the one Claude Code is
 * logged in on, if known) and move an old preset to its style, with the knobs
 * that style has for that plan. Custom knobs are kept as they are. Returns null
 * when there's nothing to change.
 */
export function upgrade(s: Settings, detected: Plan | null): Settings | null {
  if ((s.plan as string | undefined) && s.plan in PLANS) {
    // an API key's styles used to turn the pacer off (there was nothing to watch before the spending cap)
    if (s.plan === 'api' && s.pacer === 'off' && s.pace !== 'custom' && s.pace in STYLES) return { ...s, pacer: knobsFor('api', s.pace).pacer };
    // a style names this version's models: one saved by an earlier version moves to them (a custom mix is left alone)
    if (s.pace !== 'custom' && s.pace in STYLES) {
      const { workerModel, pitchModel, largeModel } = knobsFor(s.plan, s.pace);
      if (s.workerModel !== workerModel || s.pitchModel !== pitchModel || (s.largeModel ?? '') !== largeModel) return { ...s, workerModel, pitchModel, largeModel };
    }
    return null;
  }
  const plan = detected ?? 'max5';
  const style = OLD[s.pace as string];
  if (style) return { ...s, plan, pace: style, ...knobsFor(plan, style) };
  return { ...s, plan, pace: paceOf({ ...s, plan }) };
}
