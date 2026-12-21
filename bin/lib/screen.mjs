// The console's screen: what the office says scrolls by in the middle, the
// last rows stay put for a status bar (and, above it, a panel when one is
// open), and the first few for a band across the top (the teams' tiles). The
// terminal's own scrolling region keeps them apart, so nothing that scrolls
// past ever writes over the bar or the band.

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
export function createScreen({ out = process.stdout, bar = () => '', live = () => [], band = null } = {}) {
  const tty = !!out.isTTY && process.env.TERM !== 'dumb' && !process.env.LGIH_PLAIN;
  let dock = 0;
  let panel = null;
  /** Rows kept at the top for the band: none on a screen too small for it. */
  let top = 0;
  const rows = () => out.rows || 24;
  const cols = () => out.columns || 80;
  const write = (s) => out.write(s);
  const bandRows = () => (band && rows() >= 18 && cols() >= 60 ? band.height() : 0);

  /** The rows that scroll: between the band and the dock (setting it moves the cursor home, so it's kept). */
  const region = () => write(`\x1b7\x1b[${top + 1};${Math.max(top + 1, rows() - dock)}r\x1b8`);

  /** Draw the band across the top. */
  function drawBand() {
    if (!tty || !top) return;
    const lines = band.lines(cols() - 1, top);
    let s = '\x1b7';
    for (let i = 0; i < top; i++) s += `\x1b[${i + 1};1H\x1b[2K${fit(lines[i] ?? '', cols() - 1)}\x1b[0m`;
    write(`${s}\x1b8`);
  }

  /** Keep `n` rows at the bottom, moving what's on screen up out of their way. */
  function reserve(n) {
    n = Math.max(0, Math.min(n, rows() - top - 3));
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

  /** Draw the dock (the panel, then the bar) and the band. */
  function draw() {
    if (!tty) return;
    drawBand();
    if (!dock) return;
    const w = cols() - 1;
    const lines = [...(panel ? panel.lines(w) : []), ...live(w).slice(0, liveRows()), bar(w)];
    let s = '\x1b7';
    for (let i = 0; i < dock; i++) s += `\x1b[${rows() - dock + 1 + i};1H\x1b[2K${fit(lines[i] ?? '', w)}\x1b[0m`;
    write(`${s}\x1b8`);
  }

  /** The live lines get what's left after the panel, and never more than a few. */
  const liveRows = () => Math.max(0, Math.min(live(cols() - 1).length, 6, rows() - top - 8 - (panel ? Math.min(panel.height(), rows() - top - 6) : 0)));
  const wanted = () => (panel ? Math.min(panel.height(), rows() - top - 6) : 0) + liveRows() + 1;

  /**
   * Make room for the band (or give its rows back), keeping the cursor where
   * the next line goes. `first`: the console is starting, so what the shell had
   * on screen goes up into the scrollback and the console starts on a clean one.
   */
  function setTop(first = false) {
    const want = bandRows();
    if (first) {
      write(`\x1b[${rows()};1H${'\n'.repeat(rows())}`);
      top = want;
      region();
      write(`\x1b[${top + 1};1H`);
      return;
    }
    if (want === top) return;
    if (want > top) {
      // what's on the rows it takes goes up into the scrollback first, and the cursor goes up with its line
      write(`\x1b7\x1b[1;${rows() - dock}r\x1b[${rows() - dock};1H${'\n'.repeat(want - top)}\x1b8\x1b[${want - top}A`);
    } else {
      let s = '\x1b7';
      for (let r = want + 1; r <= top; r++) s += `\x1b[${r};1H\x1b[2K`;
      write(`${s}\x1b8`);
    }
    top = want;
    region();
  }

  return {
    tty,
    start() {
      if (!tty) return;
      setTop(true);
      reserve(wanted());
    },
    draw,
    /** The rows the band has (0 when there's none). */
    get top() {
      return top;
    },
    /** The band's height may have changed. */
    reband() {
      if (!tty) return;
      setTop();
      draw();
    },
    /** Blank the rows that scroll and start again at their top (switching to another team's terminal). */
    wipe() {
      if (!tty) return;
      let s = '';
      for (let r = top + 1; r <= rows() - dock; r++) s += `\x1b[${r};1H\x1b[2K`;
      write(`${s}\x1b[${top + 1};1H`);
    },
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
      const want = bandRows();
      if (want !== top) {
        let s = '\x1b7';
        for (let r = 1; r <= Math.max(want, top); r++) s += `\x1b[${r};1H\x1b[2K`;
        write(`${s}\x1b8`);
        top = want;
      }
      dock = Math.min(dock, rows() - top - 3);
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
      for (let r = 1; r <= top; r++) s += `\x1b[${r};1H\x1b[2K`;
      top = 0;
      // (setting the region sends the cursor home: it's kept)
      write(`${s}\x1b[r\x1b8\x1b[?25h`);
      dock = 0;
    },
  };
}
