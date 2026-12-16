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
