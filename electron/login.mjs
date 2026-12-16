// Starting the office when you log in, hidden (Settings → The terminal), so it's
// always there for lgih and your own agents: the system's login items on Windows
// and macOS, an autostart entry (~/.config/autostart) on Linux.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const DESKTOP = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'letting-go-is-hard.desktop');

/** How the system starts this app: the AppImage or installed app (or, from the source, Electron with it). */
function launch() {
  if (app.isPackaged) return { command: process.env.APPIMAGE || process.execPath, args: [] };
  return { command: process.execPath, args: [app.getAppPath()] };
}

/** On (or off): start the office hidden at login. */
export function startAtLogin(on) {
  const l = launch();
  if (process.platform === 'linux') {
    if (!on) return void (existsSync(DESKTOP) && rmSync(DESKTOP));
    const q = (s) => `"${String(s).replace(/(["\\`$])/g, '\\$1')}"`;
    mkdirSync(path.dirname(DESKTOP), { recursive: true });
    writeFileSync(
      DESKTOP,
      ['[Desktop Entry]', 'Type=Application', 'Name=Letting Go Is Hard', 'Comment=Your office, running in the background', `Exec=${[l.command, ...l.args, '--hidden'].map(q).join(' ')}`, 'X-GNOME-Autostart-enabled=true', 'NoDisplay=true', ''].join('\n'),
    );
    return;
  }
  app.setLoginItemSettings({ openAtLogin: !!on, openAsHidden: true, path: l.command, args: [...l.args, '--hidden'] });
}
