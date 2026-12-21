// The standing instructions each conversation is working to, by session id.
//
// A harness keeps a conversation's first instructions for good (Claude Code's
// system prompt, Antigravity's first message), even when it's picked up again
// with new ones; changing them would also throw away the prompt cache. So when
// someone's instructions change between one part of a job and the next
// (looking into it, then doing it), the change goes in as a message: only the
// paragraphs that are new, not the whole of it again, since most of it (how to
// talk to colleagues, how to keep output short, this PC's apps) stays the same.
//
// What's kept is a short hash of each paragraph, for the newest few hundred
// conversations, in the app's data (briefs.json).
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const KEEP = 400;
const hashOf = (text) => createHash('sha1').update(text).digest('hex').slice(0, 12);
/** A brief's paragraphs, each once. */
const partsOf = (brief) => [...new Set(String(brief).split(/\n{2,}/).map((p) => p.trim()).filter(Boolean))];

export function createBriefs(dir) {
  const file = () => path.join(dir(), 'briefs.json');
  let briefs = null;
  const load = () => {
    if (!briefs) {
      try {
        briefs = JSON.parse(readFileSync(file(), 'utf8'));
      } catch {
        briefs = {};
      }
    }
    return briefs;
  };

  return {
    /**
     * What to put in front of the next message of a conversation picked back up,
     * for it to be working to `brief`: '' if it already is, the new paragraphs if
     * it was told the rest, the whole brief if the office doesn't know what it was told.
     */
    changes(session, brief) {
      const was = load()[session];
      const parts = partsOf(brief);
      // what it was told isn't known by paragraph (or at all): all of it
      const told = Array.isArray(was) ? new Set(was) : null;
      const fresh = told ? parts.filter((p) => !told.has(hashOf(p))) : parts;
      if (!fresh.length) return '';
      return `(Your standing instructions have changed. ${told ? 'These are new; where they differ from what you were told before, follow these' : 'Where they differ from what you were told before, follow these'}:\n\n${fresh.join('\n\n')})`;
    },
    /** The conversation now works to `brief` (all of it, and nothing it was told before that isn't in it). */
    remember(session, brief) {
      const all = load();
      const hashes = partsOf(brief).map(hashOf);
      if (JSON.stringify(all[session]) === JSON.stringify(hashes)) return;
      delete all[session];
      all[session] = hashes;
      // the newest few hundred are plenty
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) delete all[k];
      try {
        const tmp = `${file()}.tmp`;
        writeFileSync(tmp, JSON.stringify(all));
        renameSync(tmp, file());
      } catch {
        // only means the instructions are sent again next time
      }
    },
  };
}
