// Checks what a conversation picked back up is told when its standing
// instructions changed (electron/briefs.mjs): nothing when they didn't, only
// the new paragraphs when some did, everything when the office doesn't know
// what it was told; and going back to an earlier brief sends that again.
//   node scripts/briefs-check.mjs
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBriefs } from '../electron/briefs.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'lgih-briefs-'));
let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok ? '' : `\n        got: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};
const shared = 'How to talk to colleagues.\n\nKeep output short.\n\nApps on this PC.';
const research = `Look into it; change nothing.\n\n${shared}`;
const work = `Do the work here.\nCommit nothing.\n\n${shared}`;

let b = createBriefs(() => dir);
check(b.changes('s1', research).includes('Look into it') && b.changes('s1', research).includes('Apps on this PC'), 'a conversation the office knows nothing about is told everything', b.changes('s1', research));
b.remember('s1', research);
check(b.changes('s1', research) === '', 'the same brief again: nothing', b.changes('s1', research));
const w = b.changes('s1', work);
check(w.includes('Do the work here.') && !w.includes('Keep output short') && !w.includes('Apps on this PC'), 'from looking into it to doing it: only the new paragraph', w);
b.remember('s1', work);
const back = b.changes('s1', research);
check(back.includes('Look into it') && !back.includes('Keep output short'), 'back to looking into it: that is told again, only that', back);
b = createBriefs(() => dir);
check(b.changes('s1', work) === '', 'remembered across runs of the app', b.changes('s1', work));
writeFileSync(path.join(dir, 'briefs.json'), JSON.stringify({ old: 'abcdef0123456789' }));
b = createBriefs(() => dir);
check(b.changes('old', work).includes('Keep output short'), "last version's whole-brief hash: told everything once", b.changes('old', work));
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nAll good');
process.exit(failed ? 1 : 0);
