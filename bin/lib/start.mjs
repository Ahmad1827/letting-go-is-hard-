// Starting the office when it isn't running: lgih starts the app hidden (no
// window; `lgih show` brings it up) and waits until it answers. The app writes
// down how to start it (app.json, next to lgih) whenever it runs.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, HOME, Said } from './client.mjs';

const HERE = path.dirname(fileURLToPath(new URL('../lgih.mjs', import.meta.url)));

/** How to start the app: { command, args }, or null if lgih doesn't know. */
export function appLaunch() {
  // LETTING_GO_APP: another app to start, as JSON (for a test)
  if (process.env.LETTING_GO_APP) return JSON.parse(process.env.LETTING_GO_APP);
  for (const file of [path.join(HERE, 'app.json'), path.join(HOME, 'bin', 'app.json')]) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // try the next
    }
  }
  // run from the app's own folder (its source): Electron with it
  const root = path.dirname(HERE);
  const electron = path.join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (existsSync(path.join(root, 'package.json')) && existsSync(electron)) return { command: electron, args: [root] };
  return null;
}

/** Start the office hidden and connect to it once it answers. */
export async function startOffice(say = () => {}) {
  const l = appLaunch();
  if (!l) throw new Said('lgih doesn’t know where the app is yet: open Letting Go Is Hard once and it tells it (Settings → The terminal → Install lgih).');
  say('Starting the office in the background (lgih show opens its window)...');
  const env = { ...process.env };
  // lgih may itself run on the app's Node: the app must start as the app
  delete env.ELECTRON_RUN_AS_NODE;
  let failed = null;
  const p = spawn(l.command, [...(l.args ?? []), '--hidden'], { detached: true, stdio: 'ignore', env, windowsHide: true });
  p.on('error', (e) => (failed = e));
  p.unref();
  // the window, the office and its agents take a few seconds to come up
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 700));
    if (failed) throw new Said(`Couldn’t start the app (${l.command}): ${failed.message}`);
    let office = null;
    try {
      office = await connect();
      // the office in the window answers too, not just the app (its page takes a moment to load)
      await office.call('status', {}, { timeoutMs: 3000 });
      return office;
    } catch (e) {
      office?.close();
      if (!(e instanceof Said)) throw e;
    }
  }
  throw new Said('The app was started but the office didn’t answer within 90 seconds.');
}

/** Connect, starting the office first if it isn't running (unless asked not to). */
export async function reach({ start = true, say } = {}) {
  try {
    return await connect();
  } catch (e) {
    if (!(e instanceof Said) || !e.closed || !start || process.env.LETTING_GO_NO_START) throw e;
    return startOffice(say);
  }
}
