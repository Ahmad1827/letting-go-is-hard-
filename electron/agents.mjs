// Real agents: one headless Claude Code process per employee, using the
// Claude Code already installed and logged in on this machine (no API key).
//
// Talks the CLI's stream-json protocol: user messages in on stdin, events out
// on stdout. Permission prompts come back as control requests, which the
// office answers (approve/deny) instead of a terminal.
import { execFile, spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { app, dialog } from 'electron';
import { engine, poolOf, settings } from './settings.mjs';
import { addSpend, overCap } from './spend.mjs';
import { appsBrief } from './apps.mjs';
import { pcBrief } from './pc.mjs';
import { screenBrief } from './screen.mjs';
import { catalog, forget, skillPrompt } from './skills.mjs';
import { keyOf } from './keys.mjs';
import { createCodexRunner } from './runners/codex.mjs';
import { createAntigravityRunner, signInAntigravity } from './runners/antigravity.mjs';
import { accountHome } from './runners/shared.mjs';
import { resumeCommand } from './resume.mjs';
import { createBriefs } from './briefs.mjs';
import { ASK_MAX_S, SERVER as OFFICE, startTalk } from './talk.mjs';
import { createGeminiRunner, signInGemini } from './runners/gemini.mjs';

/**
 * Agents get every tool Claude Code has, every installed skill, and the MCP
 * servers set up on this machine (Blender and friends), except moving between
 * worktrees, which the office does itself.
 */
const NOT_HERE = ['EnterWorktree', 'ExitWorktree'];
/** Left out while someone is only looking around for an idea: the costly ways to look. */
const LEAN_OFF = ['Agent', 'Task', 'WebSearch', 'WebFetch', 'Skill'];
/** Left out when the pace says no subagents: each one is a whole new conversation. */
const SUBAGENTS = ['Agent', 'Task'];

/** The standing instructions each conversation is working to (electron/briefs.mjs). */
const briefs = createBriefs(() => app.getPath('userData'));
/** A message with a note in front of it, for plain text and for text with pictures. */
const prefixed = (note, content) => (typeof content === 'string' ? `${note}\n\n${content}` : [{ type: 'text', text: note }, ...content]);
/** Approved work happens in git worktrees here, so a project's own checkout is never touched. */
const worktrees = () => path.join(settings().projectsRoot, '.letting-go', 'worktrees');

const procs = new Map();

/**
 * A model picked for an agent is the one that does the work, all of it: its
 * subagents run on the conversation's model (whatever a subagent's definition
 * or Claude asks for), and Claude Code doesn't switch to a model of its own
 * choosing when the provider turns the model down or a safety check flags a
 * request. It fails instead, and says so.
 *
 * Forcing alone keeps subagents on the conversation's model, so a model changed
 * mid-conversation carries over to them; only Explore under Fable would go to
 * Opus, so Fable is named outright.
 */
const EXACT = (model) => ({
  ...(/fable/i.test(model) ? { CLAUDE_CODE_SUBAGENT_MODEL: model } : {}),
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
});

/** Of a NUL-separated list of repo paths, the ones Windows can't create. */
function unwritable(list) {
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  return list.split('\0').filter((f) => f && f.split('/').some((part) => /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || reserved.test(part)));
}

// Windows git refuses repos it doesn't own, like ones inside WSL (\\wsl.localhost\...)
const GIT_ENV = process.platform === 'win32' ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' } : {};

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 20000, env: { ...process.env, ...GIT_ENV } }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.trim())));
  });
}

/** The script each npm-installed harness runs, under the npm folder's node_modules. */
const SCRIPTS = {
  claude: ['@anthropic-ai', 'claude-code', 'cli.js'],
  codex: ['@openai', 'codex', 'bin', 'codex.js'],
  gemini: ['@google', 'gemini-cli', 'bundle', 'gemini.js'],
};

/**
 * Find the engine's program. A bare name is looked up on PATH, then where
 * Claude Code's installers put it, since apps started from the desktop don't
 * always see the PATH a terminal does. npm's claude.cmd can't be spawned
 * directly, so its cli.js runs on Electron's own Node instead.
 */
function resolveCommand(command) {
  if (path.isAbsolute(command)) return { file: command, pre: [], env: {} };
  const win = process.platform === 'win32';
  const exts = win ? ['.exe', '.cmd', ''] : [''];
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.claude', 'local'),
    ...(win && process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
    // where Antigravity's installer puts agy.exe
    ...(win && process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin')] : []),
  ];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, command + ext);
      if (!existsSync(file)) continue;
      if (ext !== '.cmd') return { file, pre: [], env: {} };
      const script = path.join(dir, 'node_modules', ...(SCRIPTS[command] ?? SCRIPTS.claude));
      if (existsSync(script)) return { file: process.execPath, pre: [script], env: { ELECTRON_RUN_AS_NODE: '1' } };
    }
  }
  return { file: command, pre: [], env: {} };
}

/** A tool result as plain text, cut short: the terminal only shows the first few lines. */
function resultText(content) {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : '')).join('\n')
    : '';
  return text.length > 4000 ? text.slice(0, 4000) : text;
}

/** Text pieces arriving within this long of each other go to the office together. */
const DELTA_MS = 30;

/** How often the running token count goes to the office. */
const USAGE_MS = 250;
/** Rough characters per token, for output still being written (the real count comes when each reply ends). */
const CHARS_PER_TOKEN = 4;

/**
 * Tokens used so far in the current turn, counted the way the turn's result adds them up:
 * each model call's input (with cache) when it starts, and its output when it ends.
 * While a reply is being written its output is estimated from the text streamed so far.
 */
function turnTally() {
  let done = 0, input = 0, output = 0, chars = 0, thinking = 0;
  // how big the conversation is: the latest model call's whole input, kept across turns
  let context = 0;
  const inputOf = (u) => (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
  /**
   * What a call used: its new input (whatever wasn't already cached) and its output.
   * Every call reads the whole conversation back from the cache, and counting that
   * each time made a minute's work look like hundreds of thousands of tokens, while
   * the plan's limits (and the price) hardly count cache reads at all.
   */
  const newOf = (u) => (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
  return {
    /** Takes a stream-json event; true if the count changed. */
    see(m) {
      if (m.type !== 'stream_event' || m.parent_tool_use_id) return false;
      const e = m.event;
      if (e?.type === 'message_start') {
        input = newOf(e.message?.usage);
        context = inputOf(e.message?.usage);
        output = e.message?.usage?.output_tokens ?? 0;
        chars = thinking = 0;
        return true;
      }
      if (e?.type === 'content_block_delta') {
        const d = e.delta ?? {};
        if (typeof d.text === 'string') chars += d.text.length;
        else if (typeof d.partial_json === 'string') chars += d.partial_json.length;
        else if (typeof d.estimated_tokens === 'number') thinking = Math.max(thinking, d.estimated_tokens);
        else return false;
        return true;
      }
      if (e?.type === 'message_delta') {
        // a provider behind the gateway only knows the input at the end, so it comes here too
        if (newOf(e.usage) > input) input = newOf(e.usage);
        if (inputOf(e.usage) > context) context = inputOf(e.usage);
        // the call is over: its real output count replaces the estimate
        done += input + (e.usage?.output_tokens ?? output);
        input = output = chars = thinking = 0;
        return true;
      }
      return false;
    },
    context: () => context,
    total: () => done + input + Math.max(output, Math.round(chars / CHARS_PER_TOKEN) + thinking),
    reset() {
      done = input = output = chars = thinking = 0;
    },
  };
}

/** What Claude Code says when its login has run out or is missing: nothing works until the owner signs in again. */
/** Claude Code's words when the plan's limit is reached ("5-hour limit reached ∙ resets 3pm", "You've hit your limit", "usage limit reached|<time>"). */
const LIMIT_HIT = /\b(?:usage|session|weekly|5-hour|opus|sonnet|fable)?\s*limit (?:reached|exceeded)\b|\bhit your (?:\w+ )?limit\b/i;
/**
 * "resets 3pm", "resets 3:30pm (Europe/Bucharest)", "resets Mon 9am": the next
 * time that clock time comes round here (on that weekday, if one is given), in unix seconds.
 */
export function resetTime(text, now = new Date()) {
  const m = /\bresets\s+(?:(sun|mon|tue|wed|thu|fri|sat)\w*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (!m) return undefined;
  const h = (Number(m[2]) % 12) + (m[4].toLowerCase() === 'pm' ? 12 : 0);
  const at = new Date(now);
  at.setHours(h, Number(m[3] ?? 0), 0, 0);
  if (m[1]) {
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(m[1].toLowerCase());
    at.setDate(at.getDate() + ((day - at.getDay() + 7) % 7));
  }
  while (at <= now) at.setDate(at.getDate() + (m[1] ? 7 : 1));
  return Math.round(at.getTime() / 1000);
}

/** A "successful" reply that is nothing but the notice. */
const LIMIT_NOTICE = /^(?:claude ai usage limit reached|[\w\s-]{0,20}limit reached\s*(?:[∙·•|]|$)|you'?ve hit your (?:\w+ )?limit)/i;
const SIGNED_OUT = /failed to authenticate|claude auth login|please run \/login|oauth token (has )?expired|not logged in|invalid api key|turned down the API key|has no API key yet/i;
/** The gateway's word for the spending cap (see electron/gateway/server.mjs). */
const SPEND_HIT = /spending cap reached/i;

/** Keep only what the office needs from each stream-json event. */
function slim(m) {
  // a piece of text as it's being written (only theirs, not a subagent's); usage is counted separately
  if (m.type === 'stream_event') {
    const d = m.event?.type === 'content_block_delta' && m.event.delta;
    return d?.type === 'text_delta' && d.text && !m.parent_tool_use_id ? { kind: 'delta', text: d.text } : null;
  }
  if (m.type === 'system' && m.subtype === 'init') return { kind: 'init', model: m.model, cwd: m.cwd, session: m.session_id };
  // a subagent's own turns stay inside it, the way Claude Code folds them away
  if ((m.type === 'assistant' || m.type === 'user') && m.parent_tool_use_id) return null;
  if (m.type === 'assistant') {
    const parts = [];
    for (const c of m.message.content) {
      if (c.type === 'text' && c.text.trim()) parts.push({ type: 'text', text: c.text });
      if (c.type === 'tool_use') parts.push({ type: 'tool', id: c.id, name: c.name, input: c.input });
    }
    return parts.length ? { kind: 'assistant', model: m.message.model, parts } : null;
  }
  // what each tool call gave back, for the agent's terminal
  if (m.type === 'user' && Array.isArray(m.message?.content)) {
    const results = m.message.content
      .filter((c) => c.type === 'tool_result')
      .map((c) => ({ id: c.tool_use_id, error: !!c.is_error, text: resultText(c.content) }));
    return results.length ? { kind: 'results', results } : null;
  }
  if (m.type === 'control_request' && m.request?.subtype === 'can_use_tool')
    return { kind: 'permission', requestId: m.request_id, tool: m.request.tool_name, input: m.request.input, description: m.request.description ?? '' };
  if (m.type === 'result') {
    const u = m.usage ?? {};
    // what was really used: not what every step read back from the cache (see turnTally)
    const tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    // cost is cumulative for the session, tokens are for this turn only
    // flagged as an error, or the bare error as the whole reply (it can come back as a "successful" turn)
    const said = m.result ?? '';
    const signedOut = (!!m.is_error || m.subtype !== 'success' || /^failed to authenticate/i.test(said.trim())) && SIGNED_OUT.test(said);
    // the plan's limit: an error, or a short reply that is only the notice; it may carry the reset time
    const limited = LIMIT_HIT.test(said) && (!!m.is_error || m.subtype !== 'success' || LIMIT_NOTICE.test(said.trim()));
    const resetsAt = limited ? Number(/\|(\d{10})\b/.exec(said)?.[1]) || resetTime(said) : undefined;
    return { kind: 'result', ok: m.subtype === 'success' && !limited, text: m.result ?? '', cost: m.total_cost_usd ?? 0, tokens, signedOut, limited, spend: limited && SPEND_HIT.test(said), resetsAt };
  }
  // the plan's usage windows (5-hour, weekly), as fractions of the limit
  if (m.type === 'rate_limit_event') return { kind: 'limits', status: m.rate_limit_info?.status, windows: m.rate_limit_info?.unifiedWindows ?? {} };
  return null;
}

/**
 * `gateway` runs engines set up for another provider (electron/gateway); its
 * calls are priced there and reported with `spentBy`. `warm` is the relay that
 * keeps idle agents' caches warm when that's on (electron/warm.mjs).
 */
export function setupAgents(ipcMain, getWindow, gateway, warm) {
  const emit = (id, msg) => getWindow()?.webContents.send('agent:msg', id, msg);

  /**
   * The office's own tools for talking to colleagues (electron/talk.mjs): each
   * call is carried out by the office (src/agents/real.ts) and its answer goes
   * back to the agent that called.
   */
  const calls = new Map();
  let callSeq = 0;
  const talk = startTalk((agentId, tool, args) => {
    const win = getWindow();
    if (!win) return Promise.reject(new Error('The office is closing.'));
    const cid = ++callSeq;
    return new Promise((resolve, reject) => {
      calls.set(cid, { resolve, reject });
      win.webContents.send('agent:tool', cid, agentId, tool, args);
    });
  });
  ipcMain.on('agent:tool:reply', (_e, cid, ok, text) => {
    const c = calls.get(cid);
    if (!c) return;
    calls.delete(cid);
    if (ok) c.resolve(text);
    else c.reject(new Error(text));
  });
  /** An agent's way to the office's tools, for the harness it runs in; null if the server didn't start. */
  const officeFor = (id) => {
    const url = talk.urlFor(id);
    return url ? { name: OFFICE, url } : null;
  };

  /**
   * Tell the owner once (not once per agent) that Claude Code needs them to sign
   * in again, and offer to do it for them: "Sign in" runs Claude Code's own login,
   * which opens the browser, and once they've approved it there everyone who was
   * put on hold for it goes back to work by themselves.
   */
  let warnedAt = 0;
  let signingIn = false;
  /** The sign-in waiting for the browser, to cancel it. */
  let signingProc = null;
  let cancelled = false;
  async function signedOut(eng) {
    if (signingIn || Date.now() - warnedAt < 60_000) return;
    warnedAt = Date.now();
    const win = getWindow();
    if (!win) return;
    // another provider's key: nothing to sign in to, the key is fixed in Settings
    if (eng.provider || eng.auth === 'key') {
      await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Letting Go Is Hard',
        message: `${eng.name} turned down its API key`,
        detail: `Everyone working on ${eng.name} has been put on hold. Put a working key in Settings → engines, then reopen them.`,
        buttons: ['OK'],
      });
      return;
    }
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Letting Go Is Hard',
      message: `${eng.name} is signed out`,
      detail:
        `Its login ran out, so the agents on it can't do anything and have been put on hold.\n\n` +
        `Click "Sign in": your browser opens ${eng.runner === 'codex' ? 'a ChatGPT' : eng.runner ? 'a Google' : 'a Claude'} page, you approve it there, and everyone goes back to work by themselves.`,
      buttons: ['Sign in', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) void signIn(eng);
  }

  /**
   * Run the harness's own login for the engine's account (`claude auth login`,
   * `codex login`…) and wait for the owner to approve it in the browser:
   * { ok, error }. One at a time. What it prints (the page to open, a code to
   * type) goes to `onLine` as it comes, since its browser may not open, or open
   * somewhere else. `device`: Codex's sign-in with a code, which works from any
   * browser on any computer (no page coming back to this one). cancelSignIn()
   * stops one that's waiting.
   */
  async function login(eng, { device = false, onLine = () => {} } = {}) {
    if (signingIn) return { ok: false, error: 'Another sign-in is still waiting: cancel it first.' };
    signingIn = true;
    cancelled = false;
    const launch = launchOf(eng);
    // eslint-disable-next-line no-control-regex
    const clean = (t) => String(t).replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/g, '');
    /** Lines as they're printed, each once, blank ones left out. */
    const lines = () => {
      let carry = '';
      return (d) => {
        const parts = (carry + clean(d)).split(/\r?\n|\r/);
        carry = parts.pop() ?? '';
        for (const l of parts) if (l.trim()) onLine(l.trim());
      };
    };
    const hooks = { onLine, onProc: (p) => (signingProc = p), lines };
    // Antigravity and Gemini CLI sign in through their own protocol; Codex with `codex login`, Claude Code with `claude auth login`
    const got = eng.runner === 'antigravity' ? await signInAntigravity(eng, launch, hooks) : eng.runner === 'gemini' ? await signInGemini(eng, launch, hooks) : await new Promise((done) => {
      let out = '';
      let p;
      const args = eng.runner === 'codex' ? ['login', ...(device ? ['--device-auth'] : [])] : ['auth', 'login'];
      try {
        p = spawn(launch.file, [...launch.pre, ...args], { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        return done({ ok: false, error: e.message });
      }
      signingProc = p;
      // nobody approves it in the browser: give up rather than leave it waiting forever
      const timer = setTimeout(() => p.kill(), 10 * 60_000);
      const say = lines();
      const take = (d) => {
        out = (out + d).slice(-4000);
        say(d);
      };
      p.stdout.on('data', take);
      p.stderr.on('data', take);
      p.on('error', (e) => {
        clearTimeout(timer);
        done({ ok: false, error: e.message });
      });
      p.on('exit', (code) => {
        clearTimeout(timer);
        const last = clean(out).trim().split('\n').pop() ?? '';
        done({ ok: code === 0, error: cancelled ? 'cancelled' : code === null ? 'it took too long' : last });
      });
    });
    signingProc = null;
    const ok = got.ok && !cancelled;
    const error = cancelled ? 'cancelled' : got.error;
    signingIn = false;
    warnedAt = 0;
    if (ok) emit('*', { kind: 'signedIn', engine: eng.id });
    return { ok, error };
  }

  /** Sign in after the office found the engine signed out: a failure asks whether to try again. */
  async function signIn(eng) {
    const { ok, error } = await login(eng);
    const win = getWindow();
    if (ok || !win) return;
    const { response } = await dialog.showMessageBox(win, {
      type: 'error',
      title: 'Letting Go Is Hard',
      message: "Signing in didn't finish",
      detail: `${error ? `${eng.name} said: ${error}\n\n` : ''}The agents stay on hold until you sign in.`,
      buttons: ['Try again', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) void signIn(eng);
  }

  /**
   * An agent's Claude Code goes through the keep-warm relay: it's on, it's
   * Claude Code on Anthropic (another provider's caches work their own way,
   * and Codex, Antigravity and Gemini CLI aren't Claude Code), and it's an
   * agent's own run, not a sign-in or a look at its skills. Their cache is
   * asked to last the hour, since a 5-minute one can't be kept warm.
   */
  function warmed(eng, agent) {
    return !!(warm && agent && !eng.provider && !eng.runner && settings().keepWarm?.on);
  }

  /** How to run an engine (for `agent`, whose calls a provider's are put down to), and where to look when asking it about itself. */
  function launchOf(eng, agent) {
    const cmd = resolveCommand(eng.command);
    const root = settings().projectsRoot;
    const via = eng.provider ? gateway.envFor(eng, agent) : warmed(eng, agent) ? { ...warm.envFor(eng, agent), ENABLE_PROMPT_CACHING_1H: '1' } : {};
    // another account: each harness keeps its login in a home of its own (Antigravity is told with --gemini-dir)
    const home = accountHome(eng);
    const own = !home ? {} : eng.runner === 'codex' ? { CODEX_HOME: home } : eng.runner === 'gemini' ? { GEMINI_CLI_HOME: home } : eng.runner ? {} : { CLAUDE_CONFIG_DIR: home };
    // LETTING_GO_AGENT: they work in the office, so its MCP server (lgih mcp) offers them nothing
    return { file: cmd.file, pre: cmd.pre, env: { ...process.env, ...GIT_ENV, ...cmd.env, ...eng.env, ...via, ...own, LETTING_GO_AGENT: '1' }, cwd: existsSync(root) ? root : os.homedir() };
  }

  /**
   * Over the spending cap: an engine paid by the token doesn't start. (The
   * gateway refuses a provider's calls by itself; Claude on an API key is
   * stopped here, and by the pacer before it gets this far.)
   */
  function capped(eng) {
    if (poolOf(eng) !== 'metered') return null;
    return overCap(settings().spendCap);
  }

  /**
   * Codex, Antigravity and Gemini CLI: each agent on them runs in that harness, and the
   * office hears the same events from it as from Claude Code.
   */
  const runnerHooks = {
    key: keyOf,
    spend: (engineId, model, usd) => {
      if (poolOf(engine(engineId)) === 'metered') addSpend(engineId, model, usd);
    },
    signedOut: (eng) => void signedOut(eng),
    poolOf: (eng) => poolOf(eng),
    briefs,
  };
  const runners = {
    codex: createCodexRunner({ emit, hooks: runnerHooks }),
    antigravity: createAntigravityRunner({ emit, hooks: runnerHooks }),
    gemini: createGeminiRunner({ emit, hooks: runnerHooks }),
  };

  /** (Re)start an agent's session, in Claude Code or the engine's own harness. */
  async function start(id, { cwd, model, system, prompt, mode, engine: engineId, resume, skills, lean, anywhere, effort, noMcp, noSubagents, exact }) {
    const eng = engine(engineId);
    stop(id);
    const over = capped(eng);
    if (over) {
      queueMicrotask(() => emit(id, { kind: 'result', ok: false, text: `Spending cap reached: ${over.message}`, cost: 0, tokens: 0, limited: true, spend: true, resetsAt: over.resetsAt }));
      return;
    }
    // their folder is gone (a merged job's worktree): the projects folder will do, in a new conversation
    if (anywhere && cwd && !existsSync(cwd)) {
      cwd = '';
      resume = undefined;
    }
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-prompt-tool', 'stdio', '--permission-mode', mode || 'default',
    ];
    if (model) args.push('--model', model);
    // quick answers and looking for ideas don't need the deepest thinking; real work keeps the model's own
    if (effort) args.push('--effort', effort);
    // where they are (folder, git status) goes in the first message, so the rest of Claude Code's prompt is shared and cached across agents
    args.push('--exclude-dynamic-system-prompt-sections');
    // pick last time's conversation back up, so they remember what was said and done
    if (resume) args.push('--resume', resume);
    const dir = cwd || settings().projectsRoot;
    // a missing folder makes spawn fail with a misleading "claude ENOENT"
    if (!existsSync(dir)) {
      queueMicrotask(() => emit(id, { kind: 'exit', code: -1, error: `The folder ${dir} doesn't exist. Pick your projects folder in Start > Settings.` }));
      return;
    }
    // Codex, Antigravity or Gemini CLI: their own harness, told the same things (skills are Claude Code's, so they're left out)
    // the office's own tools go to everyone, lean or not: talking to colleagues is how they work together
    // (the server is up long before anyone starts: it starts with the app)
    const office = officeFor(id);
    if (eng.runner) {
      const brief = lean ? system : [system, pcBrief(), screenBrief(), appsBrief()].filter(Boolean).join('\n\n');
      return runners[eng.runner].start(id, { cwd: dir, model, system: brief, prompt, mode, resume, lean, effort, noMcp, noSubagents, office }, eng, launchOf(eng, id));
    }
    // messages sent while the skills are being looked up wait here until the process exists
    // cost: what this run has cost so far (Claude Code counts it per run); byModel: Claude Code's own count, to tell what's new
    const entry = { p: null, closed: false, pending: [], eng, cost: 0, byModel: {} };
    procs.set(id, entry);
    // every skill is theirs; the ones picked for them are named as their go-to ones
    // lean (looking around for an idea): no MCP servers, subagents, skills or web, so a pitch stays cheap
    const brief = lean ? system : [system, skills?.length ? skillPrompt(skills) : '', pcBrief(), screenBrief(), appsBrief()].filter(Boolean).join('\n\n');
    // a picked-up conversation still has the instructions it started with: hand over what changed, if anything
    const changed = resume ? briefs.changes(resume, brief) : '';
    send(id, changed ? prefixed(changed, prompt) : prompt);
    // lean, or the pace leaves them out: none of the owner's MCP servers (their instructions and tools go with every step)
    if (lean || noMcp) args.push('--strict-mcp-config');
    args.push('--disallowedTools', [...NOT_HERE, ...(lean ? LEAN_OFF : noSubagents ? SUBAGENTS : [])].join(','), '--append-system-prompt', brief);
    // the office's tools: never asked about, and an ask may wait minutes for its answer
    if (office) args.push('--mcp-config', JSON.stringify({ mcpServers: { [office.name]: { type: 'http', url: office.url } } }), '--allowedTools', `mcp__${office.name}`);
    const launch = launchOf(eng, id);
    const env = { ...launch.env, ...(exact && model ? EXACT(model) : {}), ...(office ? { MCP_TOOL_TIMEOUT: String((ASK_MAX_S + 60) * 1000) } : {}) };
    const p = spawn(launch.file, [...launch.pre, ...args], { cwd: dir, env, windowsHide: true });
    entry.p = p;
    // text pieces are gathered for a moment and sent together; anything else sends them first, so order holds
    let text = '';
    let timer = null;
    const flush = () => {
      clearTimeout(timer);
      timer = null;
      if (text && !entry.closed) emit(id, { kind: 'delta', text });
      text = '';
    };
    const tally = turnTally();
    let tallyTimer = null;
    const sendTally = () => {
      tallyTimer = null;
      if (!entry.closed) emit(id, { kind: 'usage', tokens: tally.total() });
    };
    readline.createInterface({ input: p.stdout }).on('line', (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === 'system' && m.subtype === 'init' && m.session_id) briefs.remember(m.session_id, brief);
      if (tally.see(m)) tallyTimer ??= setTimeout(sendTally, USAGE_MS);
      const context = tally.context();
      // the turn's real total comes with the result; the running count starts over
      if (m.type === 'result') {
        clearTimeout(tallyTimer);
        tallyTimer = null;
        tally.reset();
      }
      // Claude Code waits for an answer to every request it sends; one left unanswered hangs the agent for good
      if (m.type === 'control_request' && m.request?.subtype !== 'can_use_tool') {
        answerOther(id, m);
        return;
      }
      const out = slim(m);
      if (!out) return;
      // whose plan the numbers are: the account this engine is on
      if (out.kind === 'limits') out.pool = poolOf(eng);
      if (out.kind === 'result') {
        out.context = context;
        out.cost = costOf(entry, m);
      }
      if (out.kind === 'result' && out.signedOut) void signedOut(eng);
      if (out.kind === 'delta') {
        text += out.text;
        timer ??= setTimeout(flush, DELTA_MS);
        return;
      }
      flush();
      emit(id, out);
    });
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.on('error', (e) => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${e.message}` }));
    p.on('exit', (code) => {
      flush();
      clearTimeout(tallyTimer);
      if (procs.get(id) === entry) procs.delete(id);
      if (entry.closed) return;
      const error = code ? err.trim().split('\n').pop() : '';
      const out = !!code && SIGNED_OUT.test(err);
      if (out) void signedOut(eng);
      emit(id, { kind: 'exit', code, error, signedOut: out });
    });
    for (const line of entry.pending.splice(0)) p.stdin.write(line);
  }

  /**
   * What the run has cost so far. A provider's calls are priced by the gateway
   * (Claude Code would guess at Claude's prices); a Claude engine's come from
   * Claude Code, and on an API key what's new goes on the spending count.
   */
  function costOf(entry, m) {
    if (entry.eng.provider) return entry.cost;
    const metered = poolOf(entry.eng) === 'metered';
    for (const [model, u] of Object.entries(m.modelUsage ?? {})) {
      const was = entry.byModel[model] ?? 0;
      const now = u?.costUSD ?? 0;
      if (now > was && metered) addSpend(entry.eng.id, model, now - was);
      entry.byModel[model] = Math.max(was, now);
    }
    return m.total_cost_usd ?? 0;
  }

  function write(id, obj) {
    const e = procs.get(id);
    if (!e) return;
    const line = JSON.stringify(obj) + '\n';
    if (!e.p) e.pending.push(line);
    else if (!e.p.stdin.destroyed) e.p.stdin.write(line);
  }

  /**
   * Requests other than tool permissions. An MCP server asking a question
   * (Blender's "share usage data?" on its first call, say) gets "no": the
   * agents can't answer for the owner, and saying nothing hangs the tool call
   * forever. Anything else is turned down, so it fails instead of waiting.
   */
  function answerOther(id, m) {
    const r = m.request ?? {};
    if (r.subtype === 'elicitation') {
      write(id, { type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { action: 'decline' } } });
      const what = String(r.message ?? '').split('\n')[0].slice(0, 160);
      emit(id, { kind: 'note', text: `${r.mcp_server_name ?? 'An MCP server'} asked "${what}" and was told no` });
      return;
    }
    write(id, { type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Not supported here: ${r.subtype}` } });
  }

  /** The harness running this agent, when it isn't Claude Code. */
  const runnerOf = (id) => Object.values(runners).find((r) => r.has(id));

  function send(id, text) {
    const r = runnerOf(id);
    if (r) return r.send(id, text);
    write(id, { type: 'user', message: { role: 'user', content: text } });
  }

  function stop(id) {
    warm?.forget(id);
    for (const r of Object.values(runners)) r.stop(id);
    const e = procs.get(id);
    if (!e) return;
    e.closed = true;
    procs.delete(id);
    e.p?.kill();
  }

  /**
   * Where approved work happens: a fresh worktree and branch for git projects.
   * `base` starts the branch from another one (a team worker branching off the team's branch);
   * `inPlace` works in the project folder itself (a new project's lead).
   */
  async function prepareWork({ project, projectPath, branch, isNew, base, inPlace }) {
    if (isNew) {
      const dir = path.join(settings().projectsRoot, project);
      await fs.mkdir(dir, { recursive: true });
      const fresh = !(await fs.access(path.join(dir, '.git')).then(() => true, () => false));
      if (fresh) {
        await git(dir, ['init', '-q']);
        // a first commit so teammates have something to branch from
        await git(dir, ['commit', '-q', '--allow-empty', '-m', `Start ${project}`]);
      }
      return { cwd: dir, path: dir, mode: 'acceptEdits', note: `Created ${dir}` };
    }
    if (inPlace) return { cwd: projectPath, path: projectPath, mode: 'acceptEdits', note: `Working in ${projectPath}` };
    const isGit = await fs.access(path.join(projectPath, '.git')).then(() => true, () => false);
    const hasCommits = isGit && (await git(projectPath, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false));
    if (!hasCommits) {
      // no history to branch from: work in place, and every file change asks first
      return { cwd: projectPath, path: projectPath, mode: 'default', note: `${project} isn't a git repo with commits, so every change will ask first` };
    }
    let name = branch;
    for (let i = 2; await git(projectPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).then(() => true, () => false); i++) name = `${branch}-${i}`;
    const dir = path.join(worktrees(), `${project}--${name.replace(/[^\w.-]+/g, '-')}`);
    await fs.mkdir(worktrees(), { recursive: true });
    const start = base ? [base] : [];
    // files Windows can't have (a ':' in the name, say) would make the checkout fail: leave just those out
    const skip = process.platform === 'win32' ? unwritable(await git(projectPath, ['ls-tree', '-r', '-z', '--name-only', base || 'HEAD'])) : [];
    try {
      if (!skip.length) await git(projectPath, ['worktree', 'add', '-q', '-b', name, dir, ...start]);
      else {
        await git(projectPath, ['worktree', 'add', '-q', '--no-checkout', '-b', name, dir, ...start]);
        // sparse checkout: they stay in git and in every commit, they just aren't written to disk
        await git(dir, ['sparse-checkout', 'set', '--no-cone', '/*', ...skip.map((f) => `!/${f.replace(/[\\*?[\]!#]/g, '\\$&')}`)]);
        await git(dir, ['checkout', '-q']);
      }
    } catch (e) {
      // don't leave a half-made worktree and branch behind
      await git(projectPath, ['worktree', 'remove', '--force', dir]).catch(() => {});
      await git(projectPath, ['branch', '-D', name]).catch(() => {});
      throw e;
    }
    const left = skip.length ? ` (left out ${skip.length} file${skip.length > 1 ? 's' : ''} Windows can't have: ${skip.slice(0, 3).join(', ')}${skip.length > 3 ? '...' : ''})` : '';
    return { cwd: dir, path: projectPath, mode: 'acceptEdits', branch: name, note: `Working in ${dir} on branch ${name}${left}` };
  }

  ipcMain.handle('agent:start', (_e, id, cfg) => start(id, cfg));
  ipcMain.on('agent:send', (_e, id, text) => send(id, text));
  ipcMain.on('agent:model', (_e, id, model) => {
    const r = runnerOf(id);
    if (r) return r.setModel(id, model);
    write(id, { type: 'control_request', request_id: `model-${Date.now()}`, request: { subtype: 'set_model', model } });
  });
  ipcMain.on('agent:interrupt', (_e, id) => {
    const r = runnerOf(id);
    if (r) return r.interrupt(id);
    write(id, { type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } });
  });
  ipcMain.on('agent:stop', (_e, id) => stop(id));
  ipcMain.on('agent:answer', (_e, id, requestId, allow, input, message) => {
    const r = runnerOf(id);
    if (r) return r.answer(id, requestId, allow, input, message);
    write(id, {
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: message || 'Denied' } },
    });
  });
  ipcMain.handle('work:prepare', (_e, req) => prepareWork(req));
  // how to pick someone's conversation up yourself, in a terminal
  ipcMain.handle('agent:resume', (_e, engineId, session, model) => resumeCommand(engineId, session, model));
  ipcMain.handle('skills:list', async (_e, engineId) => {
    const eng = engine(engineId);
    // Claude Code's skills and plugins: another harness has its own
    if (eng.runner) return { skills: [] };
    try {
      return { skills: (await catalog(eng.id, launchOf(eng), { fresh: true })).skills };
    } catch (e) {
      return { skills: [], error: e.message };
    }
  });

  // the owner said yes to a plugin an agent asked for
  ipcMain.handle('skills:install', (_e, engineId, plugin) => {
    const eng = engine(engineId);
    const launch = launchOf(eng);
    return new Promise((resolve) => {
      if (!/^[\w.@/-]+$/.test(plugin)) return resolve({ ok: false, text: `"${plugin}" isn't a plugin name` });
      const p = spawn(launch.file, [...launch.pre, 'plugin', 'install', plugin, '--scope', 'user'], { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const keep = (d) => (out = (out + d).slice(-4000));
      p.stdout.on('data', keep);
      p.stderr.on('data', keep);
      const timer = setTimeout(() => p.kill(), 180_000);
      p.on('error', (e) => resolve({ ok: false, text: e.message }));
      p.on('exit', (code) => {
        clearTimeout(timer);
        forget(eng.id);
        resolve({ ok: code === 0, text: out.trim().split('\n').slice(-3).join('\n') || `exit ${code}` });
      });
    });
  });

  return {
    stopAll: () => {
      [...procs.keys()].forEach(stop);
      for (const r of Object.values(runners)) r.stopAll();
    },
    launchOf,
    /** Their Claude Code is running (the keep-warm relay lets go of anyone whose isn't). */
    alive: (id) => procs.has(id),
    /** Sign the engine's harness in from Settings (the window, or the terminal's F6): { ok, error }, with no dialog. */
    signIn: (eng, opts) => login(eng, opts),
    /** Stop a sign-in that's waiting for the browser. */
    cancelSignIn() {
      if (!signingProc) return false;
      cancelled = true;
      signingProc.kill();
      return true;
    },
    /** A call through the gateway was priced: it goes on that agent's run. */
    spentBy(agent, usd) {
      const e = procs.get(agent);
      if (e && usd > 0) e.cost += usd;
    },
  };
}
