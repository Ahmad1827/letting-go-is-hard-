// Google's own agent, Antigravity CLI (`agy acp`), as a harness for agents: see
// acp.mjs. Since June 2026 it is how a personal Google account (free, Plus, Pro,
// Ultra) uses Gemini in a terminal; Google's terms allow running the unmodified
// harness from another app this way. It also takes a Gemini API key.
//
// On a Google account it uses the agy login already on this machine
// (~/.gemini); on an API key it keeps its own home in the app's data
// (--gemini-dir), so choosing the key never signs that login out.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { askAcp, createAcpRunner } from './acp.mjs';
import { accountHome } from './shared.mjs';
import { rpc } from './rpc.mjs';
import { spawn } from 'node:child_process';

/** Its .gemini folder when not the one on this computer: a key's, or another account's. */
export const geminiDir = (eng) => (eng.auth === 'key' ? keyHome(eng) : accountHome(eng) ? path.join(accountHome(eng), '.gemini') : '');

/** A key's own Antigravity home (its .gemini folder), in the app's data. */
function keyHome(eng) {
  const dir = path.join(app.getPath('userData'), 'antigravity-key', eng.id.replace(/[^\w.-]/g, '_'), '.gemini');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The office's own settings for its sessions, in a folder of their own next to
 * agy's (--cli_dir_name), so they never touch the owner's settings or login.
 * Asked to, a session asks before writing any file: agy lets its default mode
 * write inside the project without asking, and before work is approved the office
 * is the one who says what may change (research happens in the owner's own folders).
 */
function settingsFor(eng, ask) {
  const name = ask ? 'letting-go-ask' : 'letting-go';
  const home = geminiDir(eng) || path.join(os.homedir(), '.gemini');
  const dir = path.join(home, 'antigravity-cli', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      // the documented way to make agy use a key instead of a Google account
      ...(eng.auth === 'key' ? { modelProvider: 'gemini' } : {}),
      ...(ask ? { permissions: { ask: ['write_file(*)'] } } : {}),
    }),
  );
  return name;
}

/** When a window named like 'weekly' or 'daily' started, from when it resets. */
const SPANS = { daily: 86_400, weekly: 7 * 86_400, monthly: 30 * 86_400 };

/**
 * A Google account's quota as agy reports it (`agy usage --json`): within each
 * group of models, a share of a window (weekly on Plus and up) that is used up in
 * proportion to what the tokens cost.
 */
export function windowsOf(report) {
  const windows = {};
  for (const g of report?.command?.data?.groups ?? []) {
    for (const b of g.buckets ?? []) {
      const resetsAt = Math.round(Date.parse(b.reset_time) / 1000);
      if (!Number.isFinite(resetsAt) || typeof b.remaining_fraction !== 'number') continue;
      const span = SPANS[b.window];
      // named so the pacer reads it as a long window: "weekly Gemini Models"
      const key = b.window === 'weekly' ? `seven_day_${g.name}` : `window_${(span ?? 86_400) / 60}m_${g.name}`;
      windows[key] = { utilization: Math.min(1, Math.max(0, 1 - b.remaining_fraction)), resetsAt, ...(span ? { startsAt: resetsAt - span } : {}) };
    }
  }
  return windows;
}

/** Ask agy how much of the account's quota is left (`agy usage` has no --gemini-dir: another account's home is its HOME). */
function usage(eng, launch) {
  const home = accountHome(eng);
  const env = home ? { ...launch.env, HOME: home, USERPROFILE: home } : launch.env;
  return new Promise((resolve) => {
    execFile(launch.file, [...launch.pre, 'usage', '--json'], { env, timeout: 30_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null); // signed out: it says so in plain text
      }
    });
  });
}

/** Its errors come as the turn's text, not as a failed request. */
const FAILED = /^\s*⚠\s*agent executor error:\s*/i;

export const ANTIGRAVITY = {
  harness: 'Antigravity',
  install:
    process.platform === 'win32'
      ? 'in PowerShell: irm https://antigravity.google/cli/install.ps1 | iex'
      : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  args: (eng, cfg) => [
    'acp',
    ...(geminiDir(eng) ? ['--gemini-dir', geminiDir(eng)] : []),
    // not yet approved to change anything: every file write is asked about
    '--cli_dir_name',
    settingsFor(eng, !cfg.mode || cfg.mode === 'default'),
    // full access is chosen at start: no mode turns every question off
    ...(cfg.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
  ],
  env: (eng, base, hooks) => (eng.auth === 'key' ? { ...base, GEMINI_API_KEY: hooks.key(eng.id) } : base),
  signedOut(eng, hooks) {
    if (eng.auth === 'key') return hooks.key(eng.id) ? '' : `${eng.name} has no API key yet. Add it in Settings → engines.`;
    // a Google account signed in or not shows when the conversation starts ("Authentication required")
    return '';
  },
  // on a Google account, asking to authenticate waits for a browser sign-in: the cached login is used without asking
  authMethod: (eng) => (eng.auth === 'key' ? 'gemini-api-key' : null),
  modes: { bypassPermissions: 'auto', auto: 'auto', acceptEdits: 'accept-edits', default: 'default' },
  instructions: 'meta',
  meta: (system) => ({ _meta: { antigravity: { systemPrompt: { append: system } } } }),
  resume: 'resume',
  commandOf: (u) => u.rawInput?.CommandLine ?? u.args?.CommandLine,
  otherTool(u) {
    const name = String(u.name ?? '');
    // its MCP tools are named mcp_<server>_<tool>
    const mcp = /^mcp_([^_]+)_(.+)$/.exec(name);
    if (mcp) return { name: `mcp__${mcp[1]}__${mcp[2]}`, input: u.rawInput ?? { title: String(u.title ?? '') } };
    return name ? { name, input: { title: String(u.title ?? '') } } : null;
  },
  // input without the cached part; thinking is in the output
  usageOf: (u) => ({ input: (u.inputTokens ?? 0) + (u.cachedReadTokens ?? 0), cached: u.cachedReadTokens ?? 0, output: u.outputTokens ?? 0 }),
  failure: (text) => (FAILED.test(text) ? text.replace(FAILED, '').trim() : ''),
  async quota(eng, launch) {
    const report = await usage(eng, launch);
    const windows = windowsOf(report);
    return Object.keys(windows).length ? { windows } : null;
  },
};

export const createAntigravityRunner = (opts) => createAcpRunner(ANTIGRAVITY, opts);

/** Talk to agy once (for Settings): its models, its tier, and whether it's signed in. */
export async function askAntigravity(eng, launch, key) {
  const r = await askAcp(ANTIGRAVITY, eng, launch, key).catch((x) => {
    throw /authentication required/i.test(x.message) ? new Error('Antigravity isn’t signed in to a Google account yet: use Sign in') : x;
  });
  if (eng.auth !== 'key') {
    const report = await usage(eng, launch);
    const windows = windowsOf(report);
    if (Object.keys(windows).length) r.windows = windows;
  }
  return r;
}

/** Sign agy in to a Google account (the one on this computer, or the engine's own): its own login opens the browser. */
export async function signInAntigravity(eng, launch, hooks = {}) {
  const dir = geminiDir(eng);
  const p = spawn(launch.file, [...launch.pre, 'acp', ...(dir ? ['--gemini-dir', dir] : [])], { cwd: launch.cwd, env: launch.env, windowsHide: true });
  hooks.onProc?.(p);
  // what it says while signing in (the page to open) goes to whoever asked
  if (hooks.lines) p.stderr?.on('data', hooks.lines());
  const conn = rpc(p, { jsonrpc: true, onRequest: () => ({}), onNotify: () => {} });
  try {
    await conn.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
    const r = await conn.call('authenticate', { methodId: 'oauth-personal' }, 10 * 60_000);
    return { ok: true, tier: r?._meta?.antigravity?.tier?.name };
  } catch (x) {
    return { ok: false, error: x.message };
  } finally {
    p.kill();
  }
}
