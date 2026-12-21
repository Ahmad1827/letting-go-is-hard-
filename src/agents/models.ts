/**
 * Whether the model that answered is the one that was asked for, said either
 * way: an id with a date or "[1m]" after it ("claude-opus-5-5-20261101"), a
 * provider's path in front ("models/gemini-3-pro"), or a family's alias
 * ("opus") for whichever version of it, a display name, or the effort or
 * preview tag a harness puts on the end. Different versions are different
 * models: Opus 5 isn't Opus 5.5.
 */
export function sameModel(asked: string, got: string): boolean {
  const norm = (m: string) =>
    m.trim().toLowerCase()
      .replace(/\[1m\]$/, '')
      .replace(/^.*\//, '')
      .replace(/@.*$/, '')
      // a display name ("Gemini Helium (Low)") the way its id says it
      .replace(/[\s()]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-\d{8}$/, '')
      // Antigravity's ids carry the effort ("gemini-helium-low"), which isn't another model
      .replace(/-(none|minimal|low|medium|high|xhigh|max)$/, '')
      // a preview or a pinned build of the same model
      .replace(/-(preview|latest|exp|\d{3})$/, '');
  const a = norm(asked);
  const g = norm(got);
  if (!a || !g || a === g) return true;
  // an alias names a family, not a version
  if (/^(opus|sonnet|haiku|fable)$/.test(a)) return g.includes(a);
  return false;
}

/** What a harness says for a reply it made up itself (an error, a limit notice), not a model's. */
export const notAModel = (m: string) => !m || m === '<synthetic>';
