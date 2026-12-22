// Checks Claude's list of models (what Claude Code says, merged with what's
// known; styles saved by an earlier version move to the new models), and how the office tells whether the model that answered is the one
// picked: dates, [1m], provider paths, aliases, display names and effort tags
// are the same model; another version or family isn't. No app, no models:
//   node scripts/models-check.mjs
import { CLAUDE_MODELS, mergeModels, parseModels } from '../electron/claude-models.mjs';
import { knobsFor, upgrade } from '../src/agents/pace.ts';
import { sameModel } from '../src/agents/models.ts';

const cases = [
  ['claude-opus-5-5', 'claude-opus-5-5', true, 'the same id'],
  ['claude-opus-5-5', 'claude-opus-5-5-20261101', true, 'a dated id'],
  ['claude-opus-5-5[1m]', 'claude-opus-5-5', true, 'the 1M-context name'],
  ['claude-opus-5', 'claude-opus-5-5', false, "Opus 5 isn't Opus 5.5"],
  ['claude-opus-5-5', 'claude-sonnet-5-5', false, 'another family'],
  ['opus', 'claude-opus-5-5', true, 'an alias, for any version of it'],
  ['opus', 'claude-sonnet-5-5', false, "an alias doesn't cover another family"],
  ['gemini-helium-low', 'gemini-helium', true, "Antigravity's effort tag"],
  ['gemini-helium-low', 'Gemini Helium (High)', true, 'a display name'],
  ['gemini-helium-low', 'gemini-4-hydrogen', false, 'another Gemini'],
  ['gemini-3-pro', 'models/gemini-3-pro-preview', true, 'a provider path and a preview tag'],
  ['gpt-5.5', 'gpt-5.5', true, 'GPT'],
  ['gpt-5.5', 'gpt-5.5-mini', false, 'the mini is another model'],
];
let failed = 0;
for (const [asked, got, want, what] of cases) {
  const ok = sameModel(asked, got) === want;
  if (!ok) failed++;
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what} (${asked} / ${got})`);
}
const is = (ok, what) => {
  if (!ok) failed++;
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}`);
};
const listed = parseModels([
  { value: 'default', resolvedModel: 'claude-opus-6', displayName: 'Default (recommended)' },
  { value: 'opus', resolvedModel: 'claude-opus-6', displayName: 'Opus 6' },
  { value: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
]);
is(listed.map((m) => m.id).join() === 'claude-opus-6,claude-opus-5-6,claude-haiku-4-5', 'Claude Code’s list: real ids, no “default”, no dates');
const merged = mergeModels([...CLAUDE_MODELS, { id: 'my-model', label: 'Mine' }], listed).map((m) => m.id);
is(merged[0] === '' && merged.find((id) => id.includes('opus')) === 'claude-opus-6' && merged.indexOf('claude-opus-5-6') < merged.indexOf('claude-opus-5-5') && merged.indexOf('claude-opus-5-5') < merged.indexOf('claude-opus-5'), 'merged: the default first, then each family, newest first');
is(merged.at(-1) === 'my-model' && new Set(merged).size === merged.length && CLAUDE_MODELS.every((m) => merged.includes(m.id)), 'nothing goes away or shows twice; a model of your own goes last');
const old = { plan: 'max20', pace: 'normal', ...knobsFor('max20', 'normal'), workerModel: 'claude-sonnet-5-5', largeModel: 'claude-opus-5-5' };
const up = upgrade(old, null);
is(up?.workerModel === 'claude-sonnet-5-6' && up.largeModel === 'claude-opus-5-6' && upgrade(up, null) === null, 'a style saved by an earlier version moves to the new models, once');
is(upgrade({ ...old, pace: 'custom' }, null) === null, 'a custom mix keeps the models picked');
console.log(failed ? `\n${failed} failed` : '\nAll good');
process.exit(failed ? 1 : 0);
