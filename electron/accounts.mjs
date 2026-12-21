// Which account an engine is signed in with: the email its harness keeps
// with its login, read from where each one keeps it (nothing is sent
// anywhere, and no token is ever passed on, only the email in it):
//   Claude Code   .claude.json (in CLAUDE_CONFIG_DIR, or the home folder): oauthAccount.emailAddress
//   Codex         auth.json in CODEX_HOME (~/.codex): the email in its sign-in token
//   Antigravity   .gemini/antigravity-cli/antigravity-oauth-token-unified: id_token_email
//   Gemini CLI    .gemini/google_accounts.json: active
// An engine on an API key, or a provider, has no account: its key's last four are shown instead.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountHome } from './runners/shared.mjs';

const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The claims in a sign-in token (a JWT): read, never checked or kept. */
function claims(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** Where an engine's harness keeps its login. */
function homes(eng) {
  const own = accountHome(eng);
  return {
    claude: own || eng.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || '',
    codex: own || eng.env?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    gemini: own ? path.join(own, '.gemini') : path.join(eng.env?.GEMINI_CLI_HOME || process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini'),
  };
}

async function claudeEmail(eng) {
  const dir = homes(eng).claude;
  const file = dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
  return (await readJson(file))?.oauthAccount?.emailAddress ?? null;
}

async function codexEmail(eng) {
  const home = homes(eng).codex;
  const auth = await readJson(path.join(home, 'auth.json'));
  const c = claims(auth?.tokens?.id_token);
  const found = c?.email ?? c?.['https://api.openai.com/profile']?.email;
  if (found) return found;
  // its login kept in the system's keyring instead: what `codex login status` says
  const said = await new Promise((resolve) =>
    execFile(eng.command || 'codex', ['login', 'status'], { env: { ...process.env, CODEX_HOME: home }, timeout: 10_000, windowsHide: true, shell: process.platform === 'win32' }, (err, out, errOut) => resolve(err ? '' : `${out}${errOut}`)),
  );
  // signed in, with the email somewhere this can't read: true
  return EMAIL.exec(said)?.[0] ?? (/logged in/i.test(said) && !/not logged in/i.test(said) ? true : null);
}

async function antigravityEmail(eng) {
  const file = path.join(homes(eng).gemini, 'antigravity-cli', 'antigravity-oauth-token-unified');
  const t = await readJson(file);
  return t?.id_token_email ?? claims(t?.token?.id_token)?.email ?? null;
}

async function geminiEmail(eng) {
  const g = homes(eng).gemini;
  return (await readJson(path.join(g, 'google_accounts.json')))?.active ?? claims((await readJson(path.join(g, 'oauth_creds.json')))?.id_token)?.email ?? null;
}

/**
 * The email an engine is signed in with; true when it's signed in but the email
 * can't be read; null when it isn't signed in. An engine on a key or a provider: null.
 */
export async function accountOf(eng) {
  if (!eng || eng.provider || eng.auth === 'key') return null;
  try {
    if (eng.runner === 'codex') return await codexEmail(eng);
    if (eng.runner === 'antigravity') return await antigravityEmail(eng);
    if (eng.runner === 'gemini') return await geminiEmail(eng);
    return await claudeEmail(eng);
  } catch {
    return null;
  }
}

/** Each engine's email, by id (asked side by side). */
export async function accountsOf(engines) {
  const list = await Promise.all((engines ?? []).map(async (e) => [e.id, await accountOf(e)]));
  return Object.fromEntries(list);
}
