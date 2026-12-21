// The office from the terminal, set up from Settings: the `lgih` command put on
// the PATH, and its MCP server (`lgih mcp`) added to the agents in your own
// terminal (Claude Code, Codex, Antigravity) with their own `mcp add` commands.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { REMOTE_DIR } from './remote.mjs';

const WIN = process.platform === 'win32';
/** Where lgih's own files go: next to the app's connection file. */
const HOME_BIN = path.join(REMOTE_DIR, 'bin');
/** The command on the PATH: a launcher that runs those files (LETTING_GO_SHIM puts it elsewhere, for a test). */
const SHIM = process.env.LETTING_GO_SHIM || (WIN ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WindowsApps', 'lgih.cmd') : path.join(os.homedir(), '.local', 'bin', 'lgih'));
/** lgih as it came with the app (inside app.asar when packaged: Electron reads it there). */
const SOURCE = path.join(app.getAppPath(), 'bin');

/** The app itself, which runs lgih when there's no Node: the AppImage, not its passing mount. */
const appBinary = () => process.env.APPIMAGE || process.execPath;

/** Copy lgih's files (a folder of them) to where the launcher finds them. */
function copyFiles(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    if (statSync(src).isDirectory()) copyFiles(src, dst);
    else {
      // whole or not at all: an lgih starting meanwhile never reads half a file
      writeFileSync(`${dst}.new`, readFileSync(src));
      renameSync(`${dst}.new`, dst);
    }
  }
}

function launcher() {
  const script = path.join(HOME_BIN, 'lgih.mjs');
  if (WIN)
    return [
      '@echo off',
      'rem Letting Go Is Hard: your office from the terminal (put here by the app)',
      'where node >nul 2>nul',
      `if %errorlevel%==0 (node "${script}" %*) else (set ELECTRON_RUN_AS_NODE=1& "${appBinary()}" "${script}" %*)`,
      '',
    ].join('\r\n');
  return [
    '#!/bin/sh',
    '# Letting Go Is Hard: your office from the terminal (put here by the app)',
    `if command -v node >/dev/null 2>&1; then exec node "${script}" "$@"; fi`,
    // no Node: the app's own runs it
    `ELECTRON_RUN_AS_NODE=1 exec "${appBinary()}" "${script}" "$@"`,
    '',
  ].join('\n');
}

/** Whether lgih is set up, where, and whether a terminal finds it by name. */
export function cliStatus() {
  const installed = existsSync(SHIM) && existsSync(path.join(HOME_BIN, 'lgih.mjs'));
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map((d) => d.replace(/[\\/]+$/, ''));
  return { installed, path: SHIM, onPath: dirs.includes(path.dirname(SHIM)), version: installed ? versionOf() : null };
}

function versionOf() {
  try {
    return JSON.parse(readFileSync(path.join(HOME_BIN, 'version.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/**
 * How lgih starts the office when it isn't running: this app, wherever it is now
 * (the AppImage or the installed app; started from its folder, Electron with it).
 */
function appLaunch() {
  if (app.isPackaged) return { command: appBinary(), args: [] };
  return { command: process.execPath, args: [app.getAppPath()] };
}
function writeAppLaunch() {
  const file = path.join(HOME_BIN, 'app.json');
  const now = JSON.stringify(appLaunch(), null, 2);
  try {
    if (readFileSync(file, 'utf8') === now) return;
  } catch {
    // not written yet
  }
  writeFileSync(file, now);
}

/** Put lgih on the PATH (or bring it up to this app's version). */
export function installCli() {
  copyFiles(SOURCE, HOME_BIN);
  // last: an lgih that started before sees the new version only once every file is in place (bin/lgih.mjs runs again then)
  writeFileSync(path.join(HOME_BIN, 'version.json'), JSON.stringify({ version: app.getVersion() }));
  writeAppLaunch();
  mkdirSync(path.dirname(SHIM), { recursive: true });
  writeFileSync(SHIM, launcher());
  if (!WIN) chmodSync(SHIM, 0o755);
  return cliStatus();
}

/** Once set up, keep lgih the same version as the app (it may have been updated since), and knowing where the app is. */
export function refreshCli() {
  try {
    if (!cliStatus().installed) return;
    if (versionOf() !== app.getVersion()) installCli();
    else writeAppLaunch();
  } catch {
    // the old one keeps working
  }
}

// ---------------------------------------------------------------- other agents

/**
 * How each agent adds an MCP server, and checks it has: their own commands.
 * On Windows the launcher is a .cmd, which they start through cmd.
 */
const SERVER = () => (WIN ? ['cmd', '/c', SHIM, 'mcp'] : [SHIM, 'mcp']);
const TOOLS = {
  claude: { name: 'Claude Code', add: () => ['mcp', 'add', '--scope', 'user', 'letting-go', '--', ...SERVER()], has: () => ['mcp', 'get', 'letting-go'] },
  codex: { name: 'Codex', add: () => ['mcp', 'add', 'letting-go', '--', ...SERVER()], has: () => ['mcp', 'get', 'letting-go'] },
  agy: { name: 'Antigravity', add: () => ['mcp', 'add', 'letting-go', ...SERVER()], has: () => ['mcp', 'list'], listed: true },
};

const run = (launch, args) =>
  new Promise((resolve) => {
    execFile(launch.file, [...launch.pre, ...args], { env: launch.env, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, missing: err?.code === 'ENOENT', out: `${stdout ?? ''}${stderr ?? ''}`.trim() }),
    );
  });

/** Which agents have the office's MCP server: { claude: true, codex: false, agy: null (not installed) }. */
export async function toolsStatus(launchOf) {
  const out = {};
  for (const [id, t] of Object.entries(TOOLS)) {
    const r = await run(launchOf(id), t.has());
    if (r.missing) out[id] = null;
    else out[id] = t.listed ? r.ok && /\bletting-go\b/.test(r.out) : r.ok;
  }
  return out;
}

/** Add the office's MCP server to one of them (installing lgih first if it isn't). */
export async function connectTool(id, launchOf) {
  const t = TOOLS[id];
  if (!t) return { ok: false, text: `Unknown: ${id}` };
  if (!cliStatus().installed) installCli();
  const r = await run(launchOf(id), t.add());
  if (r.ok) return { ok: true, text: `${t.name} can hand work to the office now (its tools start with office_).` };
  if (r.missing) return { ok: false, text: `${t.name} isn’t installed here.` };
  // already there: added before
  if (/already exists/i.test(r.out)) return { ok: true, text: `${t.name} already has it.` };
  return { ok: false, text: r.out.split('\n').pop() || `${t.name} didn’t take it.` };
}
