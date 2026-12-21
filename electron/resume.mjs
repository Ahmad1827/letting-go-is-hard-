// How to pick an agent's conversation up yourself, in a terminal: the command
// for the harness it runs in, in its folder, on its account and its model, the
// way that harness's own "resume this session with ..." line would say it.
import { engine } from './settings.mjs';
import { accountHome, resolveModel } from './runners/shared.mjs';
import { geminiDir } from './runners/antigravity.mjs';
import { keyHome as geminiKeyHome } from './runners/gemini.mjs';

const win = process.platform === 'win32';

/** A word for the shell a terminal on this computer opens: PowerShell on Windows, sh elsewhere. */
export const quote = (s, ps = win) =>
  ps ? (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`) : /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The command that opens `session` again in its harness, or why there isn't
 * one. `model` is the one the agent works on (the office's name for it).
 * `ps` picks PowerShell's syntax (the default on Windows).
 */
export function resumeCommand(engineId, session, model = '', ps = win) {
  const eng = engine(engineId);
  if (!session?.id) return { command: '', note: 'They have no conversation yet.' };
  // Claude Code on another provider only works through the office's gateway, which is the office's own
  if (eng.provider) return { command: '', note: `${eng.name} runs through the office's gateway, so this conversation can only go on in the office.` };
  const home = accountHome(eng);
  const env = {};
  const file = eng.command;
  let args;
  // the key itself is never printed: it stays in the keychain
  const keyNote = eng.auth !== 'key' ? ''
    : eng.runner === 'codex' ? "It runs on an API key: if Codex asks you to sign in, pick the API key and use the one in Settings → engines."
    : 'It runs on an API key: put it in GEMINI_API_KEY first (the one in Settings → engines).';
  const m = eng.runner ? resolveModel(eng, model) : model;
  switch (eng.runner) {
    case 'codex':
      if (home) env.CODEX_HOME = home;
      args = ['resume', session.id, ...(m ? ['--model', m] : [])];
      break;
    case 'gemini':
      if (eng.auth === 'key') env.GEMINI_CLI_HOME = geminiKeyHome(eng);
      else if (home) env.GEMINI_CLI_HOME = home;
      args = ['--resume', session.id, ...(m ? ['--model', m] : [])];
      break;
    case 'antigravity': {
      const dir = geminiDir(eng);
      args = [...(dir ? ['--gemini-dir', dir] : []), '--conversation', session.id, ...(m ? ['--model', m] : [])];
      break;
    }
    default: {
      // another account: its own home, or the CLAUDE_CONFIG_DIR typed into the engine
      const config = home || eng.env?.CLAUDE_CONFIG_DIR;
      if (config) env.CLAUDE_CONFIG_DIR = config;
      args = ['--resume', session.id, ...(m ? ['--model', m] : [])];
    }
  }
  const run = [file, ...args].map((a) => quote(a, ps)).join(' ');
  const sets = Object.entries(env).map(([k, v]) => (ps ? `$env:${k}=${quote(v, true)}` : `${k}=${quote(v, false)}`));
  const cd = session.cwd ? `cd ${quote(session.cwd, ps)}` : '';
  const command = ps ? [cd, ...sets, run].filter(Boolean).join('; ') : [cd, `${sets.length ? `${sets.join(' ')} ` : ''}${run}`].filter(Boolean).join(' && ');
  return { command, ...(keyNote ? { note: keyNote } : {}) };
}
