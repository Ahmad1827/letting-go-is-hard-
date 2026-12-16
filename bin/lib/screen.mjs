// The console's screen: what the office says scrolls by at the top, and the
// last rows stay put for a status bar (and, above it, a panel when one is
// open). The terminal's own scrolling region keeps the two apart, so nothing
// that scrolls past ever writes over the bar.

/** How wide something prints: escape codes take no room. */
export const visible = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length;

/** Cut a line (colours and all) to a width, so it never wraps onto the next row. */
export function fit(s, n) {
  const str = String(s);
  if (visible(str) <= n) return str;
  let out = '';
  let seen = 0;
  for (let i = 0; i < str.length; ) {
    const esc = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(str.slice(i));
    if (esc) {
      out += esc[0];
      i += esc[0].length;
      continue;
    }
    if (seen >= n - 1) break;
    out += str[i];
    seen++;
    i++;
  }
  return `${out}…\x1b[0m`;
}

/** Pad a line (colours and all) to a width. */
export const pad = (s, n) => `${s}${' '.repeat(Math.max(0, n - visible(s)))}`;

/**
 * The screen. `bar()` gives the status bar's line; `live()` the lines just
 * above it (who's working, as it happens); a panel ({height(), lines(width)})
 * goes above those while open. On something that isn't a terminal it does
 * nothing, and the console prints as it always did.
 */
export function createScreen({ out = process.stdout, bar = () => '', live = () => [] } = {}) {
  const tty = !!out.isTTY && process.env.TERM !== 'dumb' && !process.env.LGIH_PLAIN;
  let dock = 0;
  let panel = null;
  const rows = () => out.rows || 24;
  const cols = () => out.columns || 80;
  const write = (s) => out.write(s);

  /** The rows that scroll: everything above the dock (setting it moves the cursor home, so it's kept). */
  const region = () => write(`\x1b7\x1b[1;${Math.max(1, rows() - dock)}r\x1b8`);

  /** Keep `n` rows at the bottom, moving what's on screen up out of their way. */
  function reserve(n) {
    n = Math.max(0, Math.min(n, rows() - 3));
    if (n === dock) return draw();
    if (n > dock) {
      // new lines push the screen up as far as needed, then the cursor goes back to its line
      const more = n - dock;
      write(`${'\n'.repeat(more)}\x1b[${more}A`);
    } else {
      // the rows given back are blank to write on
      let s = '\x1b7';
      for (let r = rows() - dock + 1; r <= rows() - n; r++) s += `\x1b[${r};1H\x1b[2K`;
      write(`${s}\x1b8`);
    }
    dock = n;
    region();
    draw();
  }

  /** Draw the dock: the panel, then the bar. */
  function draw() {
    if (!tty || !dock) return;
    const w = cols() - 1;
    const lines = [...(panel ? panel.lines(w) : []), ...live(w).slice(0, liveRows()), bar(w)];
    let s = '\x1b7';
    for (let i = 0; i < dock; i++) s += `\x1b[${rows() - dock + 1 + i};1H\x1b[2K${fit(lines[i] ?? '', w)}\x1b[0m`;
    write(`${s}\x1b8`);
  }

  /** The live lines get what's left after the panel, and never more than a few. */
  const liveRows = () => Math.max(0, Math.min(live(cols() - 1).length, 6, rows() - 8 - (panel ? Math.min(panel.height(), rows() - 6) : 0)));
  const wanted = () => (panel ? Math.min(panel.height(), rows() - 6) : 0) + liveRows() + 1;

  return {
    tty,
    start() {
      if (tty) reserve(wanted());
    },
    draw,
    /** The panel changed (or its height did). */
    refresh() {
      if (!tty) return;
      if (wanted() !== dock) reserve(wanted());
      else draw();
    },
    get panel() {
      return panel;
    },
    open(p) {
      panel = p;
      if (!tty) return;
      write('\x1b[?25l');
      reserve(wanted());
    },
    close() {
      panel = null;
      if (!tty) return;
      reserve(wanted());
      write('\x1b[?25h');
    },
    /** The window changed size: the scrolling region is measured from the bottom, so it's set again. */
    resized() {
      if (!tty) return;
      dock = Math.min(dock, rows() - 3);
      region();
      // whatever the terminal did with the old bar's rows, they're the dock's again
      let s = '\x1b7';
      for (let r = rows() - dock + 1; r <= rows(); r++) s += `\x1b[${r};1H\x1b[2K`;
      write(`${s}\x1b8`);
      draw();
    },
    /** Give the terminal back as it was: no dock, everything scrolls. */
    end() {
      if (!tty) return;
      let s = '\x1b7';
      for (let r = rows() - dock + 1; r <= rows(); r++) s += `\x1b[${r};1H\x1b[2K`;
      // (setting the region sends the cursor home: it's kept)
      write(`${s}\x1b[r\x1b8\x1b[?25h`);
      dock = 0;
    },
  };
}
