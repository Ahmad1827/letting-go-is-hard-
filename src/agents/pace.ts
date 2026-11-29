import type { Settings } from './types';

/**
 * How hard and how fast everyone works, traded against how much of the plan
 * it uses. A preset sets all the knobs at once; changing one by hand makes it
 * 'custom'.
 */

export type Pace = 'thrifty' | 'balanced' | 'full' | 'custom';
/** Claude Code's --effort; '' keeps the model's own. */
export type Effort = '' | 'high' | 'medium' | 'low';

export type PaceKnobs = Pick<Settings, 'workEffort' | 'quickEffort' | 'contextCap' | 'tellLimit' | 'workerModel' | 'leanAll' | 'pitchAfterMin' | 'pitchModel'>;

export const PACES: Record<Exclude<Pace, 'custom'>, { label: string; hint: string; knobs: PaceKnobs }> = {
  thrifty: {
    label: 'Thrifty',
    hint: 'Lowest usage: lighter thinking, everyone works lean, short conversations, slow to pitch.',
    knobs: { workEffort: 'medium', quickEffort: 'low', contextCap: 60_000, tellLimit: 3, workerModel: 'claude-haiku-5-5', leanAll: true, pitchAfterMin: 30, pitchModel: 'claude-haiku-5-5' },
  },
  balanced: {
    label: 'Balanced',
    hint: 'Full effort on approved work, cheap everything else.',
    knobs: { workEffort: '', quickEffort: 'medium', contextCap: 100_000, tellLimit: 6, workerModel: 'claude-sonnet-5-5', leanAll: false, pitchAfterMin: 5, pitchModel: 'claude-haiku-5-5' },
  },
  full: {
    label: 'Full speed',
    hint: 'Best work, most usage: everyone thinks at full effort on their own model, long conversations, quick to pitch.',
    knobs: { workEffort: '', quickEffort: '', contextCap: 200_000, tellLimit: 12, workerModel: '', leanAll: false, pitchAfterMin: 2, pitchModel: '' },
  },
};

export const PACE_DEFAULTS: PaceKnobs & { pace: Pace } = { pace: 'balanced', ...PACES.balanced.knobs };

/** Which preset these knobs match, or 'custom'. */
export function paceOf(s: PaceKnobs): Pace {
  for (const [name, p] of Object.entries(PACES)) if ((Object.keys(p.knobs) as (keyof PaceKnobs)[]).every((k) => s[k] === p.knobs[k])) return name as Pace;
  return 'custom';
}
