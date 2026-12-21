// Checks how the office tells whether the model that answered is the one
// picked: dates, [1m], provider paths, aliases, display names and effort tags
// are the same model; another version or family isn't. No app, no models:
//   node scripts/models-check.mjs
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
console.log(failed ? `\n${failed} failed` : '\nAll good');
process.exit(failed ? 1 : 0);
