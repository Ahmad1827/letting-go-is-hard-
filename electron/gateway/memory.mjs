// What a provider gave back that it wants to see again next time, but that
// Claude Code has nowhere to keep: Gemini's thought signatures and OpenAI's
// reasoning, by the tool call (or reply) they came with. Kept on disk, so a
// conversation picked up after a restart still has them.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

/** Encrypted reasoning runs to a few KB a step; this keeps the file to a few MB. */
const MAX_BYTES = 8 * 1024 * 1024;

export function createMemory(file) {
  /** Oldest first: a Map keeps insertion order, and a key used again moves to the end. */
  const map = new Map();
  let bytes = 0;
  let timer = null;
  try {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
      map.set(k, v);
      bytes += k.length + JSON.stringify(v).length;
    }
  } catch {
    // nothing kept yet
  }

  const save = () => {
    timer = null;
    if (!file) return;
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)));
      renameSync(tmp, file);
    } catch {
      // only means a resumed conversation does without them
    }
  };

  return {
    get: (key) => map.get(key),
    set(key, value) {
      if (map.has(key)) {
        bytes -= key.length + JSON.stringify(map.get(key)).length;
        map.delete(key);
      }
      map.set(key, value);
      bytes += key.length + JSON.stringify(value).length;
      for (const [k, v] of map) {
        if (bytes <= MAX_BYTES) break;
        bytes -= k.length + JSON.stringify(v).length;
        map.delete(k);
      }
      timer ??= setTimeout(save, 2000);
    },
    flush() {
      if (timer) clearTimeout(timer);
      save();
    },
  };
}
