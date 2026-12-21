// Checks the "resume this session with ..." command for every kind of engine:
// Claude Code (on this computer's login, another account, a typed
// CLAUDE_CONFIG_DIR), Codex, Gemini CLI and Antigravity (on a plan, another
// account, an API key), and another provider (which can't be resumed outside
// the office). No models are run. Inside Electron:
//   npx electron scripts/resume-check.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-resume-check-'));
app.setPath('userData', tmp);

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok ? '' : `\n        got: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};

app.whenReady().then(async () => {
  const { loadSettings, saveSettings } = await import('../electron/settings.mjs');
  const { resumeCommand, quote } = await import('../electron/resume.mjs');
  await loadSettings();
  const models = [{ id: '', label: 'default' }, { id: 'gpt-5.5', label: 'GPT-5.5' }, { id: 'gemini-3-pro', label: 'Gemini 3 Pro' }];
  await saveSettings({
    engines: [
      { id: 'claude', name: 'Claude Code', command: 'claude', env: {}, models: [] },
      { id: 'claude@work', name: 'Claude (work)', command: 'claude', env: { CLAUDE_CONFIG_DIR: '/home/me/.claude-work' }, models: [] },
      { id: 'claude-own', name: 'Claude (2nd)', command: 'claude', env: {}, models: [], ownLogin: true, auth: 'plan' },
      { id: 'codex', name: 'Codex', command: 'codex', env: {}, models, runner: 'codex', auth: 'plan' },
      { id: 'codex-key', name: 'Codex key', command: 'codex', env: {}, models, runner: 'codex', auth: 'key' },
      { id: 'gemini', name: 'Gemini CLI', command: 'gemini', env: {}, models, runner: 'gemini', auth: 'plan' },
      { id: 'gemini-key', name: 'Gemini key', command: 'gemini', env: {}, models, runner: 'gemini', auth: 'key' },
      { id: 'agy', name: 'Antigravity', command: 'agy', env: {}, models, runner: 'antigravity', auth: 'plan' },
      { id: 'agy-2', name: 'Antigravity 2', command: 'agy', env: {}, models, runner: 'antigravity', auth: 'plan', ownLogin: true },
      { id: 'or', name: 'OpenRouter', command: 'claude', env: {}, models: [], provider: { kind: 'openrouter' } },
    ],
  });
  const s = { id: '3102369d-70c0-4b62-bbf3-68037bfa041b', cwd: "/home/me/proj's x" };
  const sh = (eng, model) => resumeCommand(eng, s, model, false);
  const ps = (eng, model) => resumeCommand(eng, s, model, true);

  let r = sh('claude', 'claude-opus-5-5');
  check(r.command === `cd '/home/me/proj'\\''s x' && claude --resume ${s.id} --model claude-opus-5-5`, 'Claude Code: in its folder, on its model', r);
  r = sh('claude', '');
  check(r.command.endsWith(`claude --resume ${s.id}`), "Claude Code on its own default: no --model", r);
  r = sh('claude@work', 'claude-sonnet-5-5');
  check(r.command.includes('&& CLAUDE_CONFIG_DIR=/home/me/.claude-work claude --resume'), 'Claude Code on a typed CLAUDE_CONFIG_DIR keeps it', r);
  r = sh('claude-own', '');
  check(r.command.includes(`CLAUDE_CONFIG_DIR=${path.join(tmp, 'accounts', 'claude-own')} claude`), "Claude Code on another account: that account's home", r);
  r = sh('codex', 'gpt-5.5');
  check(r.command.endsWith(`codex resume ${s.id} --model gpt-5.5`) && !r.note, 'Codex on a plan', r);
  r = sh('codex-key', 'gpt-5.5');
  check(/API key/.test(r.note ?? '') && !/sk-/.test(r.command), 'Codex on a key says which key to use (never prints it)', r);
  r = sh('gemini', 'gemini-3-pro');
  check(r.command.endsWith(`gemini --resume ${s.id} --model gemini-3-pro`), 'Gemini CLI takes the session id', r);
  r = sh('gemini-key', '');
  check(r.command.includes(`GEMINI_CLI_HOME=${path.join(tmp, 'gemini-key', 'gemini-key')}`) && /GEMINI_API_KEY/.test(r.note ?? ''), "Gemini CLI on a key: the key's own home, and where the key goes", r);
  r = sh('agy', 'gemini-3-pro');
  check(r.command.endsWith(`agy --conversation ${s.id} --model gemini-3-pro`), 'Antigravity', r);
  r = sh('agy-2', '');
  check(r.command.includes(`agy --gemini-dir ${path.join(tmp, 'accounts', 'agy-2', '.gemini')} --conversation`), "Antigravity on another account: its --gemini-dir", r);
  r = sh('or', '');
  check(!r.command && /only go on in the office/.test(r.note ?? ''), 'another provider: no command, and why', r);
  r = resumeCommand('claude', null, '', false);
  check(!r.command && !!r.note, 'no conversation yet: no command', r);
  r = ps('claude-own', 'claude-opus-5-5');
  check(r.command.startsWith(`cd 'C:\\x'`) || r.command.startsWith(`cd '/home/me/proj''s x'; $env:CLAUDE_CONFIG_DIR=`), "PowerShell: ; between steps, $env: for the account, '' inside quotes", r);
  check(quote('C:\\Users\\me\\a b', true) === "'C:\\Users\\me\\a b'" && quote('C:\\Users\\me', true) === 'C:\\Users\\me', 'PowerShell quoting of Windows paths', quote('C:\\Users\\me\\a b', true));

  rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} failed` : '\nAll good');
  app.exit(failed ? 1 : 0);
});
