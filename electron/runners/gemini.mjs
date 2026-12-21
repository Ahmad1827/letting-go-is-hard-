// Gemini CLI (`gemini --acp`) as a harness for agents: see acp.mjs. Google no
// longer lets personal accounts sign in to it (they moved to Antigravity, see
// antigravity.mjs), so it is for a Gemini API key, or a Google account that
// still has it (Code Assist Standard or Enterprise).
//
// On a Google account it uses the Gemini CLI login already on this machine
// (~/.gemini); on an API key it keeps its own home in the app's data, so
// choosing the key never signs that login out.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { askAcp, createAcpRunner } from './acp.mjs';
import { accountHome } from './shared.mjs';
import { rpc } from './rpc.mjs';

/** Where Gemini CLI keeps its Google login: the engine's own home (another account), or the one on this computer. */
const googleLogin = (eng) => path.join(accountHome(eng) || process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini', 'oauth_creds.json');

/** A key's own Gemini CLI home, in the app's data. */
export function keyHome(eng) {
  const dir = path.join(app.getPath('userData'), 'gemini-key', eng.id.replace(/[^\w.-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Google's free and plan quotas start over at midnight Pacific time, in unix seconds. */
function nextPacificMidnight(now = new Date()) {
  const la = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const offset = now.getTime() - la.getTime();
  const midnight = new Date(la);
  midnight.setHours(24, 0, 0, 0);
  return Math.round((midnight.getTime() + offset) / 1000);
}

export const GEMINI = {
  harness: 'Gemini CLI',
  install: 'npm install -g @google/gemini-cli',
  // --skip-trust: their folder is trusted for this session, so the project's own GEMINI.md and settings load
  args: () => ['--acp', '--skip-trust'],
  env: (eng, base, hooks) => (eng.auth === 'key' ? { ...base, GEMINI_CLI_HOME: keyHome(eng), GEMINI_API_KEY: hooks.key(eng.id) } : base),
  signedOut(eng, hooks) {
    if (eng.auth === 'key') return hooks.key(eng.id) ? '' : `${eng.name} has no API key yet. Add it in Settings → engines.`;
    return existsSync(googleLogin(eng)) ? '' : 'Gemini CLI is signed out';
  },
  authMethod: (eng) => (eng.auth === 'key' ? 'gemini-api-key' : 'oauth-personal'),
  /** The office's permission modes as Gemini CLI's approval modes. */
  modes: { bypassPermissions: 'yolo', auto: 'autoEdit', acceptEdits: 'autoEdit', default: 'default' },
  // it takes no extra system prompt
  instructions: 'brief',
  otherTool(u) {
    const mcp = u._meta?.['gemini-cli']?.mcp;
    return mcp ? { name: `mcp__${mcp.server_name}__${mcp.tool_name}`, input: { title: String(u.title ?? '') } } : null;
  },
  // a Google account's daily quota starts over at midnight Pacific
  quotaReset: () => nextPacificMidnight(),
};

export const createGeminiRunner = (opts) => createAcpRunner(GEMINI, opts);

/** Talk to Gemini CLI once (for Settings): its models, and whether it's signed in. */
export function askGemini(eng, launch, key) {
  if (eng.auth !== 'key' && !existsSync(googleLogin(eng))) return Promise.reject(new Error('Gemini CLI isn’t signed in to a Google account yet: use Sign in'));
  return askAcp(GEMINI, eng, launch, key);
}

/** Sign Gemini CLI in to a Google account: its own login opens the browser. */
export async function signInGemini(eng, launch, hooks = {}) {
  const p = spawn(launch.file, [...launch.pre, '--acp'], { cwd: launch.cwd, env: launch.env, windowsHide: true });
  hooks.onProc?.(p);
  if (hooks.lines) p.stderr?.on('data', hooks.lines());
  const conn = rpc(p, { jsonrpc: true, onRequest: () => ({}), onNotify: () => {} });
  try {
    await conn.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
    await conn.call('authenticate', { methodId: 'oauth-personal' }, 10 * 60_000);
    return { ok: existsSync(googleLogin(eng)) };
  } catch (x) {
    return { ok: false, error: x.message };
  } finally {
    p.kill();
  }
}
