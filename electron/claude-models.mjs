// Claude's models: the ones this version knows, and the ones the installed
// Claude Code lists for its login. Claude Code says which models it offers when
// it starts, before anything goes to a model, so asking costs no tokens and a
// new model shows up without an update of the app.
import { startUp } from './skills.mjs';

/** What this version knows, for when Claude Code hasn't been asked yet. */
export const CLAUDE_MODELS = [
  { id: '', label: 'Claude Code default' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1' },
  { id: 'claude-opus-5-6', label: 'Opus 5.6' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];

const FAMILIES = ['mythos', 'fable', 'opus', 'sonnet', 'haiku'];

/** Where a model goes in the list: its family, then the newest first; a name that isn't Claude's goes last. */
function rank(id) {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  const family = m ? FAMILIES.indexOf(m[1]) : -1;
  if (family < 0) return [FAMILIES.length, 0, 0];
  return [family, -Number(m[2]), -Number(m[3] ?? 0)];
}

/** Two lists as one, in order, without repeats. Nothing already there goes away; `fresh` has the last word on names. */
export function mergeModels(had = [], fresh = []) {
  const byId = new Map();
  for (const m of [...had, ...fresh]) byId.set(m.id, { ...byId.get(m.id), ...m });
  const own = byId.get('') ?? CLAUDE_MODELS[0];
  byId.delete('');
  const order = [...byId.values()].map((m) => ({ m, r: rank(m.id) }));
  order.sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.r[2] - b.r[2]);
  return [own, ...order.map((x) => x.m)];
}

/**
 * Claude Code's list as the office keeps it: real ids ("opus" is the newest
 * Opus today and another one later, so it's kept as what it stands for now),
 * without the date some carry, and without "default", which the office has.
 */
export function parseModels(listed = []) {
  const out = new Map();
  for (const m of listed) {
    if (!m || m.value === 'default') continue;
    const id = String(m.resolvedModel || m.value || '').replace(/-20\d{6}$/, '');
    if (id && !out.has(id)) out.set(id, { id, label: m.displayName || id });
  }
  return [...out.values()];
}

/** The models the installed Claude Code offers on this engine's login. */
export async function askClaudeModels(launch) {
  const models = parseModels((await startUp(launch, 'models')).models);
  if (!models.length) throw new Error('This Claude Code doesn’t say which models it has: update it (claude update), then try again');
  return models;
}
