// The owner's settings, saved as JSON in the app's user-data folder.
import { app } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Claude Code's models, as offered for the built-in engine. */
const CLAUDE_MODELS = [
  { id: '', label: 'Claude Code default' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];

/**
 * An engine is a Claude Code-compatible command line: the binary, extra
 * environment variables (e.g. CLAUDE_CONFIG_DIR for another account) and the
 * models it offers. An engine with a `provider` runs Claude Code on another
 * provider's models through the gateway (electron/gateway), with `tiers`
 * naming its light, main and large models and each model's price.
 */
export const BUILT_IN = { id: 'claude-code', name: 'Claude Code', command: process.env.CLAUDE_BIN || 'claude', env: {}, models: CLAUDE_MODELS };

const DEFAULTS = {
  projectsRoot: path.join(os.homedir(), 'proiecte'),
  engines: [BUILT_IN],
  defaultEngine: 'claude-code',
  defaultModel: '',
  /** Skills new hires start with. */
  defaultSkills: [],
  /** 'auto': Claude Code's auto mode decides what's safe; 'ask': anything that changes files asks first. */
  approvals: 'auto',
  /** On: what agents would start on is pitched and waits for an OK. Off: they start straight away. */
  pitches: false,
  /** Minutes with nothing to do before someone goes looking for an idea to pitch. */
  pitchAfterMin: 5,
  /** Model for looking around for ideas, to keep pitching cheap ('' = their own model). */
  pitchModel: 'claude-haiku-5-5',
  /** On closing with work in progress: 'ask', 'finish' in the background, or 'stop'. */
  onClose: 'ask',
  /**
   * How hard and fast everyone works (src/agents/pace.ts has the presets; these knobs are Max 5x, normal).
   * No plan until one is picked: the page fills it in from the Claude Code login the first time.
   */
  pace: 'normal',
  workEffort: '',
  quickEffort: 'medium',
  contextCap: 100_000,
  tellLimit: 6,
  workerModel: 'claude-sonnet-5-5',
  leanAll: false,
  subagents: true,
  workMcp: true,
  routing: true,
  largeModel: '',
  pacer: 'guard',
  /** Most to spend on engines paid by the token, in USD a day and a month (0 = no limit). */
  spendCap: { day: 0, month: 0 },
  /**
   * Keep idle agents' prompt caches from running out: off by default (see electron/warm.mjs).
   * `minutes`: how long after their last call the cache is refreshed (Anthropic's 1-hour cache runs
   * out at 60); `hours`: how long someone can sit idle before it stops.
   */
  keepWarm: { on: false, minutes: 55, hours: 12 },
};

const file = () => path.join(app.getPath('userData'), 'settings.json');

let current = structuredClone(DEFAULTS);

const run = (cmd, args, encoding = 'utf8') =>
  new Promise((resolve) => execFile(cmd, args, { encoding, timeout: 8000, windowsHide: true }, (err, out) => resolve(err ? '' : out)));

/**
 * On Windows with no projects folder yet, look for ~/proiecte inside WSL
 * (\\wsl.localhost\<distro>\home\<user>\proiecte), where it usually lives.
 */
async function findWslProjects() {
  if (process.platform !== 'win32') return null;
  // wsl.exe lists distros in UTF-16
  const distros = (await run('wsl.exe', ['-l', '-q'], 'utf16le')).split(/\r?\n/).map((d) => d.replace(/\0/g, '').trim()).filter((d) => d && !d.startsWith('docker-desktop'));
  for (const d of distros) {
    const home = (await run('wsl.exe', ['-d', d, '-e', 'sh', '-c', 'echo $HOME'])).trim();
    if (!home.startsWith('/')) continue;
    const dir = `\\\\wsl.localhost\\${d}${home.replace(/\//g, '\\')}\\proiecte`;
    if (existsSync(dir)) return dir;
  }
  return null;
}

export async function loadSettings() {
  let saved = {};
  try {
    saved = JSON.parse(await fs.readFile(file(), 'utf8'));
  } catch {}
  current = { ...structuredClone(DEFAULTS), ...saved };
  if (!existsSync(current.projectsRoot)) {
    const wsl = await findWslProjects();
    if (wsl) current.projectsRoot = wsl;
  }
  if (!current.engines.some((e) => e.id === BUILT_IN.id)) current.engines.unshift(BUILT_IN);
  // Claude Code on Claude (this login or another account): this version's list of models, not the one saved with the settings, so new models come with updates
  current.engines = current.engines.map((e) => (!e.runner && !e.provider ? { ...e, models: CLAUDE_MODELS } : e));
  return settings();
}

/** The settings in effect; LETTING_GO_PROJECTS still wins for the projects folder. */
export function settings() {
  return { ...current, projectsRoot: process.env.LETTING_GO_PROJECTS || current.projectsRoot };
}

export async function saveSettings(next) {
  // the LETTING_GO_PROJECTS override is for this run only, never saved
  const override = process.env.LETTING_GO_PROJECTS;
  current = { ...current, ...next, ...(override && next.projectsRoot === override ? { projectsRoot: current.projectsRoot } : {}) };
  if (!current.engines.some((e) => e.id === BUILT_IN.id)) current.engines.unshift(BUILT_IN);
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), JSON.stringify(current, null, 2));
  return settings();
}

export function engine(id) {
  return current.engines.find((e) => e.id === id) ?? current.engines.find((e) => e.id === current.defaultEngine) ?? BUILT_IN;
}

/**
 * Who pays for an engine's work: 'plan' (the Claude subscription, watched by
 * its usage windows), 'chatgpt' (Codex on a ChatGPT plan), 'google' (Antigravity
 * on a Google account), 'metered' (paid by the token: a provider, any of them on
 * an API key) or 'free' (a model on this computer). A plan on another account
 * than the login on this computer says which ('plan@<folder>', 'chatgpt@<engine>'),
 * so each account is watched on its own. src/agents/pools.ts has the same rule.
 */
export function poolOf(eng, s = settings()) {
  if (eng.provider) return eng.provider.local ? 'free' : 'metered';
  if (eng.runner) {
    if (eng.auth === 'key') return 'metered';
    const kind = eng.runner === 'codex' ? 'chatgpt' : 'google';
    return eng.ownLogin ? `${kind}@${eng.id}` : kind;
  }
  const env = eng.env ?? {};
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return 'metered';
  if (s.plan === 'api') return 'metered';
  if (eng.ownLogin) return `plan@${eng.id}`;
  const folder = (dir) => (dir ?? '').trim().replace(/[\\/]+$/, '');
  const main = folder(s.engines.find((e) => e.id === s.defaultEngine)?.env?.CLAUDE_CONFIG_DIR);
  const dir = folder(env.CLAUDE_CONFIG_DIR);
  return dir === main ? 'plan' : `plan@${dir || '~'}`;
}

/** Check an engine starts: runs `<command> --version` with its environment. */
export function testEngine(e) {
  return new Promise((resolve) => {
    execFile(e.command, ['--version'], { env: { ...process.env, ...e.env }, timeout: 15000 }, (err, stdout, stderr) =>
      resolve(err ? { ok: false, text: (stderr || err.message).trim().split('\n').pop() } : { ok: true, text: stdout.trim() }));
  });
}
