// The band across the top of the console: on the left where you are, on the
// right a tile for the whole office, one for each team (its last couple of
// lines and how it's doing), and one to make a new team. Clicking a tile (or
// F4, Alt+1..9) switches the console to that terminal; the last one opens the
// new-team panel, and the × in a team's corner deletes it.
import { c } from './render.mjs';
import { fit, pad, visible } from './screen.mjs';

/** Rows the band takes: a tile's height. */
export const BAND_ROWS = 4;
/** The room kept on the left, for where you are and the keys. */
const LEFT_MIN = 26;
/** A tile's width, at least and at most. */
const TILE_MIN = 18;
const TILE_MAX = 28;

/**
 * A tile: { key (null for the office, a team's name, or 'new'), title,
 * lines: [two short previews], status, busy, needs (something waits for you) }.
 * `tiles()` lists them, `current()` is the key being shown, `left()` gives the
 * left-hand lines (up to BAND_ROWS).
 */
export function createBand({ tiles, current, left }) {
  /** Where each tile was last drawn, to tell what a click hit: [{ x0, x1, key }] in columns from 1. */
  let hits = [];
  /** A team's tile has its × here: this many columns in from the right edge count as on it. */
  const CLOSE = 3;
  /** How many tiles were left out (too many for the width). */
  let hidden = 0;

  function box(t, w, here) {
    const inner = w - 2;
    const paint = here ? (s) => c.cyan(c.bold(s)) : t.needs ? c.yellow : c.gray;
    if (t.key === 'new') {
      const plus = c.dim('+ new team');
      const mid = ' '.repeat(Math.max(0, Math.floor((inner - visible(plus)) / 2)));
      return [
        c.gray(`╭${'─'.repeat(inner)}╮`),
        `${c.gray('│')}${pad(`${mid}${plus}`, inner)}${c.gray('│')}`,
        `${c.gray('│')}${pad(c.dim(`${mid}  click or F5`), inner)}${c.gray('│')}`,
        c.gray(`╰${'─'.repeat(inner)}╯`),
      ];
    }
    // the one being shown has a heavy border: it stands out without colours too
    const [tl, tr, bl, br, h, v] = here ? ['┏', '┓', '┗', '┛', '━', '┃'] : ['╭', '╮', '╰', '╯', '─', '│'];
    const name = fit(here ? c.bold(t.title) : t.title, inner - 4);
    const line = Math.max(0, inner - 3 - visible(name));
    // a team can be deleted from its tile: a × in the corner (the office can't)
    const end = t.key && line ? `${paint(` ${h.repeat(line - 1)}`)}${c.red('×')}${paint(tr)}` : paint(` ${h.repeat(line)}${tr}`);
    const top = `${paint(`${tl}${h} `)}${name}${end}`;
    const row = (s) => `${paint(v)}${pad(fit(s ?? '', inner - 1), inner - 1)} ${paint(v)}`;
    const status = fit(t.status, inner - 4);
    const bottom = `${paint(`${bl}${h} `)}${status}${paint(` ${h.repeat(Math.max(0, inner - 3 - visible(status)))}${br}`)}`;
    const [a, b] = t.lines.length ? [t.lines[0], t.lines[1]] : [c.dim('nothing yet'), ''];
    return [top, row(a ? ` ${a}` : ''), row(b ? ` ${b}` : ''), bottom];
  }

  return {
    height: () => BAND_ROWS,
    lines(w) {
      const all = tiles();
      // as wide as there's room for, from 18 to 28 columns: narrower before any is left out
      const tileW = Math.max(TILE_MIN, Math.min(TILE_MAX, Math.floor((w - LEFT_MIN + 1) / all.length) - 1));
      const fits = Math.max(1, Math.floor((w - LEFT_MIN + 1) / (tileW + 1)));
      // too many for the width: the one being shown and its neighbours, and "new team" always last
      let shown = all;
      if (all.length > fits) {
        const teams = all.filter((t) => t.key !== 'new');
        const room = Math.max(1, fits - 1);
        const at = Math.max(0, teams.findIndex((t) => t.key === current()));
        const from = Math.max(0, Math.min(at - Math.floor(room / 2), teams.length - room));
        shown = [...teams.slice(from, from + room), ...all.filter((t) => t.key === 'new')];
      }
      hidden = all.length - shown.length;
      const boxes = shown.map((t) => box(t, tileW, t.key === current()));
      const rightW = shown.length * (tileW + 1) - 1;
      const leftW = Math.max(0, w - rightW - 1);
      const x0 = leftW + 2;
      hits = shown.map((t, i) => ({ x0: x0 + i * (tileW + 1), x1: x0 + i * (tileW + 1) + tileW - 1, key: t.key }));
      const lefts = left(hidden);
      return Array.from({ length: BAND_ROWS }, (_, r) => `${pad(fit(lefts[r] ?? '', leftW), leftW)} ${boxes.map((b) => b[r]).join(' ')}`);
    },
    /** What's at a click (column and row from 1): a tile's key, or undefined. */
    hit(x, y) {
      if (y < 1 || y > BAND_ROWS) return undefined;
      return hits.find((h) => x >= h.x0 && x <= h.x1)?.key;
    },
    /** The team whose × is at a click, or undefined. */
    closeAt(x, y) {
      if (y !== 1) return undefined;
      const t = hits.find((h) => x > h.x1 - CLOSE && x <= h.x1);
      return t?.key && t.key !== 'new' ? t.key : undefined;
    },
  };
}
