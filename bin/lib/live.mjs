// Who's working right now, a line each above the status bar, the way Claude
// Code shows its own: a spinner, a word for what they're up to (a new one
// each time they get going), how long they've been at it and this turn's
// tokens climbing as they work.
import { c, who } from './render.mjs';

const SPIN = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
const BUSY = new Set(['thinking', 'reading', 'writing', 'running', 'talking']);

/** What they're up to, said a little sillier than "Thinking". */
export const WORDS = [
  'Dilly-dallying', 'Noodling', 'Pondering', 'Percolating', 'Mulling', 'Tinkering', 'Puttering', 'Ruminating',
  'Cogitating', 'Brewing', 'Simmering', 'Marinating', 'Doodling', 'Fiddling', 'Moseying', 'Wrangling',
  'Finagling', 'Hustling', 'Scheming', 'Musing', 'Whittling', 'Conjuring', 'Concocting', 'Mustering',
  'Jiggling', 'Rummaging', 'Sleuthing', 'Untangling', 'Herding cats', 'Shuffling papers', 'Sharpening pencils',
  'Refilling the coffee', 'Pushing pixels', 'Crunching', 'Churning', 'Spelunking', 'Clacking keys', 'Humming along',
  'Daydreaming', 'Contemplating', 'Deliberating', 'Gallivanting', 'Lollygagging', 'Bamboozling', 'Kerfuffling',
  'Flibbertigibbeting', 'Shenaniganing', 'Hobnobbing', 'Faffing about', 'Beavering away',
];

/** 1234 → 1.2k, 1234567 → 1.2M. */
export function shortTokens(n) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * The live lines for the console. `agents()` is who works here (as the office
 * said last); `usage()` each one's tokens this turn, by id.
 */
export function createLive({ agents, usage, now = () => Date.now() }) {
  /** When each started this stretch of work, and the word for it. */
  const going = new Map();

  function busy() {
    const list = agents().filter((a) => BUSY.has(a.activity));
    for (const id of [...going.keys()]) if (!list.some((a) => a.id === id)) going.delete(id);
    for (const a of list) if (!going.has(a.id)) going.set(a.id, { since: now(), word: WORDS[Math.floor(Math.random() * WORDS.length)] });
    return list;
  }

  return {
    busy,
    lines() {
      const list = busy();
      const frame = SPIN[Math.floor(now() / 120) % SPIN.length];
      return list.map((a) => {
        const g = going.get(a.id);
        const secs = Math.floor((now() - g.since) / 1000);
        const turn = usage().get(a.id) ?? a.turn ?? 0;
        const tokens = turn ? ` · ↓ ${shortTokens(turn)} tokens` : '';
        const doing = a.doing ? ` · ${a.doing.toLowerCase()}` : '';
        return ` ${c.yellow(frame)} ${who(a.name)} ${c.yellow(`${g.word}…`)} ${c.dim(`(${secs}s${tokens}${doing})`)}`;
      });
    },
  };
}
