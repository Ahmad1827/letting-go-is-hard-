// Checks that the email each engine is signed in with is read from where each
// harness keeps its login (electron/accounts.mjs), for this computer's login,
// another account, and a typed folder; and that a key or a provider has none.
// Every login here is a made-up one in a folder of its own. Inside Electron:
//   npx electron scripts/accounts-check.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-accounts-check-'));
app.setPath('userData', path.join(tmp, 'app'));

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok ? '' : `\n        got: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};
const json = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
/** A sign-in token with these claims (unsigned: only read, never checked). */
const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

app.whenReady().then(async () => {
  const { accountOf, accountsOf } = await import('../electron/accounts.mjs');
  const { accountHome } = await import('../electron/runners/shared.mjs');

  // Claude Code on a typed CLAUDE_CONFIG_DIR, and another account (its own login in the app's data)
  const work = path.join(tmp, 'claude-work');
  json(path.join(work, '.claude.json'), { oauthAccount: { emailAddress: 'work@example.com' } });
  const claudeWork = { id: 'cw', name: 'Claude (work)', command: 'claude', env: { CLAUDE_CONFIG_DIR: work }, models: [] };
  check((await accountOf(claudeWork)) === 'work@example.com', 'Claude Code on a CLAUDE_CONFIG_DIR: its .claude.json', await accountOf(claudeWork));
  const claudeOwn = { id: 'c2', name: 'Claude (2)', command: 'claude', env: {}, models: [], ownLogin: true };
  json(path.join(accountHome(claudeOwn), '.claude.json'), { oauthAccount: { emailAddress: 'second@example.com' } });
  check((await accountOf(claudeOwn)) === 'second@example.com', 'another Claude account: the .claude.json in its own login folder', await accountOf(claudeOwn));
  const claudeNone = { id: 'c3', name: 'Claude (3)', command: 'claude', env: {}, models: [], ownLogin: true };
  check((await accountOf(claudeNone)) === null, 'not signed in yet: no email', await accountOf(claudeNone));

  // Codex: the email in auth.json's sign-in token (and the profile claim some tokens carry instead)
  const codexOwn = { id: 'x2', name: 'Codex (2)', command: 'codex-not-here', env: {}, runner: 'codex', auth: 'plan', ownLogin: true, models: [] };
  json(path.join(accountHome(codexOwn), 'auth.json'), { tokens: { id_token: jwt({ email: 'gpt@example.com' }), access_token: 'secret' } });
  check((await accountOf(codexOwn)) === 'gpt@example.com', 'Codex: the email in auth.json’s sign-in token', await accountOf(codexOwn));
  const codexHome = path.join(tmp, 'codex-home');
  json(path.join(codexHome, 'auth.json'), { tokens: { id_token: jwt({ 'https://api.openai.com/profile': { email: 'profile@example.com' } }) } });
  const codexTyped = { id: 'x3', name: 'Codex (typed)', command: 'codex-not-here', env: { CODEX_HOME: codexHome }, runner: 'codex', auth: 'plan', models: [] };
  check((await accountOf(codexTyped)) === 'profile@example.com', 'Codex: or its profile claim, in a CODEX_HOME', await accountOf(codexTyped));

  // Codex keeping its login somewhere else (the system's keyring): `codex login status` says it's signed in, without an email
  const fakeCodex = path.join(tmp, 'codex-fake');
  writeFileSync(fakeCodex, '#!/bin/sh\necho "Logged in using ChatGPT"\n', { mode: 0o755 });
  const codexKeyring = { id: 'x4', name: 'Codex (keyring)', command: fakeCodex, env: { CODEX_HOME: path.join(tmp, 'no-codex-home') }, runner: 'codex', auth: 'plan', models: [] };
  if (process.platform !== 'win32') check((await accountOf(codexKeyring)) === true, 'Codex signed in with no email to read: signed in (true), not “not signed in”', await accountOf(codexKeyring));
  writeFileSync(fakeCodex, '#!/bin/sh\necho "Not logged in"\n', { mode: 0o755 });
  if (process.platform !== 'win32') check((await accountOf(codexKeyring)) === null, 'and “Not logged in” is not signed in', await accountOf(codexKeyring));

  // Antigravity and Gemini CLI on another Google account
  const agy = { id: 'g2', name: 'Antigravity (2)', command: 'agy', env: {}, runner: 'antigravity', auth: 'plan', ownLogin: true, models: [] };
  json(path.join(accountHome(agy), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), { token: { access_token: 'secret' }, id_token_email: 'google@example.com' });
  check((await accountOf(agy)) === 'google@example.com', 'Antigravity: id_token_email in its token file', await accountOf(agy));
  const gem = { id: 'm2', name: 'Gemini CLI (2)', command: 'gemini', env: {}, runner: 'gemini', auth: 'plan', ownLogin: true, models: [] };
  json(path.join(accountHome(gem), '.gemini', 'google_accounts.json'), { active: 'cli@example.com', old: [] });
  check((await accountOf(gem)) === 'cli@example.com', 'Gemini CLI: the active one in google_accounts.json', await accountOf(gem));

  // on a key, or a provider: no account
  const keyed = { id: 'k', name: 'Codex (key)', command: 'codex', env: {}, runner: 'codex', auth: 'key', models: [] };
  const provider = { id: 'p', name: 'OpenRouter', command: 'claude', env: {}, models: [], provider: { preset: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' } };
  check((await accountOf(keyed)) === null && (await accountOf(provider)) === null, 'an engine on an API key, or a provider, has no account');

  const all = await accountsOf([claudeWork, codexOwn, agy, keyed]);
  check(JSON.stringify(all) === JSON.stringify({ cw: 'work@example.com', x2: 'gpt@example.com', g2: 'google@example.com', k: null }), 'all of them at once, by engine', all);
  check(!JSON.stringify(all).includes('secret'), 'no token comes back, only emails');

  rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} failed` : '\nAll good');
  app.exit(failed ? 1 : 0);
});
