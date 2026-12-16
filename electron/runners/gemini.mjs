// Agents on Google's own agent: one `gemini --acp` per employee, spoken to over
// the Agent Client Protocol (sessions, prompts, permission requests), so Gemini
// works in the harness it was made for, with its own tools and instructions.
// The office hears the same events it hears from Claude Code, so Gemini agents
// work in the same teams as everyone else.
//
// On a Google account (the plan) it uses the Gemini CLI login already on this
// machine (~/.gemini); on an API key it keeps its own home in the app's data,
// so choosing the key never signs that login out.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { rpc } from './rpc.mjs';
import { mcpServers, picturesOf, priceCall, resolveModel, textOf } from './shared.mjs';

/** The office's permission modes as Gemini CLI's approval modes. */
const MODES = { bypassPermissions: 'yolo', auto: 'autoEdit', acceptEdits: 'autoEdit', default: 'default' };

/** Where Gemini CLI keeps its Google login. */
const googleLogin = () => path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini', 'oauth_creds.json');

/** The owner's MCP servers in ACP's form. */
function mcpFor(cwd) {
  return mcpServers(cwd).map((s) =>
    s.url
      ? { type: s.transport, name: s.name, url: s.url, headers: Object.entries(s.headers).map(([name, value]) => ({ name, value: String(value) })) }
      : { name: s.name, command: s.command, args: s.args, env: Object.entries(s.env).map(([name, value]) => ({ name, value: String(value) })) },
  );
}

/** A Gemini tool call as the office names its tools (the way Claude Code's are shown). */
function toolOf(u) {
  const where = u.locations?.[0]?.path ?? u.content?.find((c) => c.type === 'diff')?.path ?? '';
  const title = String(u.title ?? '');
  switch (u.kind) {
    case 'execute':
      return { name: 'Bash', input: { command: title, description: '' } };
    case 'edit':
      return { name: u.content?.some((c) => c.type === 'diff' && !c.oldText) ? 'Write' : 'Edit', input: { file_path: where || title } };
    case 'delete':
    case 'move':
      return { name: 'Edit', input: { file_path: where || title } };
    case 'read':
      return { name: 'Read', input: { file_path: where || title } };
    case 'search':
      return { name: 'Grep', input: { pattern: title } };
    case 'fetch':
      return /^https?:/.test(title) ? { name: 'WebFetch', input: { url: title } } : { name: 'WebSearch', input: { query: title } };
    default: {
      const mcp = u._meta?.['gemini-cli']?.mcp;
      if (mcp) return { name: `mcp__${mcp.server_name}__${mcp.tool_name}`, input: { title } };
      return { name: title.split(/\s/)[0] || 'Tool', input: { title } };
    }
  }
}

/** A tool call's output as text. */
const outputOf = (u) =>
  (u.content ?? [])
    .map((c) => (c.type === 'content' && c.content?.type === 'text' ? c.content.text : c.type === 'diff' ? `Changed ${c.path}` : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);

/** Google's free and plan quotas start over at midnight Pacific time, in unix seconds. */
function nextPacificMidnight(now = new Date()) {
  const la = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const offset = now.getTime() - la.getTime();
  const midnight = new Date(la);
  midnight.setHours(24, 0, 0, 0);
  return Math.round((midnight.getTime() + offset) / 1000);
}

const QUOTA = /quota|resource.?exhausted|rate.?limit|429|too many requests/i;
const AUTH = /api key not valid|invalid api key|unauthenticated|permission.?denied|401|403|login|credentials/i;

/**
 * emit(id, msg): to the office. hooks: key(engineId), spend(engineId, model, usd), signedOut(engine),
 * briefOf(session) / rememberBrief(session, hash): which standing instructions a conversation already has.
 */
export function createGeminiRunner({ emit, hooks }) {
  const procs = new Map();

  function envFor(eng, base) {
    if (eng.auth !== 'key') return base;
    const dir = path.join(app.getPath('userData'), 'gemini-key', eng.id.replace(/[^\w.-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    return { ...base, GEMINI_CLI_HOME: dir, GEMINI_API_KEY: hooks.key(eng.id) };
  }

  async function start(id, cfg, eng, launch) {
    if (eng.auth !== 'key' && !existsSync(googleLogin())) {
      queueMicrotask(() => {
        emit(id, { kind: 'result', ok: false, text: 'Gemini CLI is signed out', cost: 0, tokens: 0, signedOut: true });
        hooks.signedOut(eng);
        emit(id, { kind: 'exit', code: 1, error: 'Gemini CLI is signed out', signedOut: true });
      });
      return;
    }
    if (eng.auth === 'key' && !hooks.key(eng.id)) {
      queueMicrotask(() => {
        emit(id, { kind: 'result', ok: false, text: `${eng.name} has no API key yet`, cost: 0, tokens: 0, signedOut: true });
        emit(id, { kind: 'exit', code: 1, error: `${eng.name} has no API key yet. Add it in Settings → engines.`, signedOut: true });
      });
      return;
    }
    let p;
    try {
      // --skip-trust: their folder is trusted for this session, so the project's own GEMINI.md and settings load
      p = spawn(launch.file, [...launch.pre, '--acp', '--skip-trust'], { cwd: cfg.cwd, env: envFor(eng, launch.env), windowsHide: true });
    } catch (x) {
      queueMicrotask(() => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${x.message}` }));
      return;
    }
    const e = {
      p,
      eng,
      closed: false,
      session: null,
      /** Loading an old conversation replays it: none of that goes to the office. */
      loading: false,
      busy: false,
      queued: [],
      /** Turned down with a reason: said at the start of their next turn. */
      notes: [],
      model: resolveModel(eng, cfg.model) || '',
      context: 0,
      cost: 0,
      text: '',
      lastText: '',
      asks: new Map(),
      shown: new Set(),
      plan: eng.auth !== 'key',
      /** Standing instructions to put in front of the first message, when the conversation doesn't have them yet. */
      brief: null,
    };
    procs.set(id, e);
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.on('error', (x) => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${x.message}. Is Gemini CLI installed? (npm install -g @google/gemini-cli)` }));
    p.on('exit', (code) => {
      if (procs.get(id) === e) procs.delete(id);
      if (e.closed) return;
      emit(id, { kind: 'exit', code: code ?? 0, error: code ? err.trim().split('\n').pop() : '' });
    });
    const flush = () => {
      if (!e.text.trim()) return;
      emit(id, { kind: 'assistant', model: e.model, parts: [{ type: 'text', text: e.text }] });
      e.lastText = e.text;
      e.text = '';
    };
    e.flush = flush;
    e.conn = rpc(p, {
      jsonrpc: true,
      onRequest: (method, params, rid) => request(id, e, method, params, rid),
      onNotify: (method, params) => method === 'session/update' && update(id, e, params.update ?? {}),
    });
    try {
      await e.conn.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
      await e.conn.call('authenticate', { methodId: e.plan ? 'oauth-personal' : 'gemini-api-key' }, 60_000);
      const servers = cfg.lean || cfg.noMcp ? [] : mcpFor(cfg.cwd);
      let res;
      if (cfg.resume) {
        e.loading = true;
        try {
          res = await e.conn.call('session/load', { sessionId: cfg.resume, cwd: cfg.cwd, mcpServers: servers }, 120_000);
          e.session = cfg.resume;
        } catch (x) {
          throw Object.assign(new Error(`couldn't reopen it: ${x.message}`), { resumeFailed: true });
        } finally {
          e.loading = false;
        }
      } else {
        res = await e.conn.call('session/new', { cwd: cfg.cwd, mcpServers: servers }, 120_000);
        e.session = res.sessionId;
      }
      // Gemini CLI takes no extra system prompt: the office's instructions go in front of the first message
      const hash = hooks.hashOf(cfg.system);
      if (hooks.briefOf(e.session) !== hash) {
        e.brief = cfg.resume ? `(Your standing instructions have changed. Where they differ from what you were told before, follow these:\n\n${cfg.system})` : `Your standing instructions for this whole conversation:\n\n${cfg.system}`;
        hooks.rememberBrief(e.session, hash);
      }
      await e.conn.call('session/set_mode', { sessionId: e.session, modeId: MODES[cfg.mode] ?? 'default' }, 30_000).catch(() => {});
      if (e.model) await e.conn.call('session/set_model', { sessionId: e.session, modelId: e.model }, 30_000).catch((x) => emit(id, { kind: 'note', text: `Gemini didn't take the model ${e.model}: ${x.message}` }));
      emit(id, { kind: 'init', model: e.model || 'auto', cwd: cfg.cwd, session: e.session });
      prompt(id, e, cfg.prompt);
    } catch (x) {
      if (e.closed) return;
      const signedOut = AUTH.test(x.message) && !x.resumeFailed;
      if (signedOut) {
        emit(id, { kind: 'result', ok: false, text: x.message, cost: 0, tokens: 0, signedOut: true });
        hooks.signedOut(eng);
      }
      e.closed = true;
      procs.delete(id);
      p.kill();
      emit(id, { kind: 'exit', code: 1, error: x.message, signedOut });
    }
  }

  /** One turn: the message (with what's waiting to be said first), until Gemini answers it. */
  function prompt(id, e, content) {
    const lead = [e.brief, ...e.notes.splice(0)].filter(Boolean);
    e.brief = null;
    const text = [...lead, textOf(content)].filter(Boolean).join('\n\n');
    const parts = [{ type: 'text', text }, ...picturesOf(content).map((p) => ({ type: 'image', mimeType: p.mimeType, data: p.data }))];
    e.busy = true;
    e.text = '';
    e.lastText = '';
    e.conn.call('session/prompt', { sessionId: e.session, prompt: parts }).then(
      (r) => done(id, e, r),
      (x) => failed(id, e, x),
    );
  }

  function done(id, e, r) {
    if (e.closed) return;
    e.flush();
    e.busy = false;
    const u = r?.usage ?? {};
    const tokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    if (!e.plan) {
      // priced by the model that did the work ("auto" may have used more than one)
      const byModel = r?._meta?.quota?.model_usage ?? [];
      const list = byModel.length ? byModel.map((m) => ({ model: m.model, input: m.token_count?.input_tokens ?? 0, output: m.token_count?.output_tokens ?? 0 })) : [{ model: e.model, input: u.inputTokens ?? 0, output: u.outputTokens ?? 0 }];
      for (const m of list) {
        const usd = priceCall(e.eng, m.model, { input: m.input, cached: 0, output: m.output });
        if (usd !== undefined) e.cost += usd;
        hooks.spend(e.eng.id, m.model, usd);
      }
    }
    emit(id, { kind: 'result', ok: r?.stopReason === 'end_turn', text: e.lastText || (r?.stopReason === 'cancelled' ? 'Interrupted' : ''), cost: e.cost, tokens, context: e.context });
    next(id, e);
  }

  function failed(id, e, x) {
    if (e.closed) return;
    e.flush();
    e.busy = false;
    const msg = String(x?.message ?? x);
    const limited = QUOTA.test(msg);
    const signedOut = !limited && AUTH.test(msg);
    emit(id, {
      kind: 'result',
      ok: false,
      text: `Gemini: ${msg}`,
      cost: e.cost,
      tokens: 0,
      context: e.context,
      signedOut,
      limited,
      // a Google account's daily quota starts over at midnight Pacific; a key's per-minute limits sooner
      ...(limited ? { resetsAt: e.plan ? nextPacificMidnight() : Math.round(Date.now() / 1000) + 120 } : {}),
    });
    if (signedOut) hooks.signedOut(e.eng);
    if (!limited && !signedOut) next(id, e);
  }

  /** Anything that came in during the turn starts the next one. */
  function next(id, e) {
    if (!e.queued.length) return;
    const waiting = e.queued.splice(0);
    prompt(id, e, waiting.length === 1 ? waiting[0] : waiting.map(textOf).join('\n\n'));
  }

  function update(id, e, u) {
    if (e.closed || e.loading) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) {
          e.text += u.content.text;
          emit(id, { kind: 'delta', text: u.content.text });
        }
        break;
      case 'tool_call': {
        if (e.shown.has(u.toolCallId)) break;
        e.shown.add(u.toolCallId);
        e.flush();
        const t = toolOf(u);
        emit(id, { kind: 'assistant', model: e.model, parts: [{ type: 'tool', id: u.toolCallId, name: t.name, input: t.input }] });
        break;
      }
      case 'tool_call_update':
        if (u.status !== 'completed' && u.status !== 'failed') break;
        emit(id, { kind: 'results', results: [{ id: u.toolCallId, error: u.status === 'failed', text: outputOf(u) }] });
        e.shown.delete(u.toolCallId);
        break;
      case 'usage_update':
        if (typeof u.used === 'number') {
          e.context = u.used;
          emit(id, { kind: 'usage', tokens: u.used });
        }
        break;
      default:
        break;
    }
  }

  function request(id, e, method, params, rid) {
    if (method !== 'session/request_permission') throw new Error(`Not supported here: ${method}`);
    e.flush();
    const tc = params.toolCall ?? {};
    if (!e.shown.has(tc.toolCallId)) {
      e.shown.add(tc.toolCallId);
      const t = toolOf(tc);
      emit(id, { kind: 'assistant', model: e.model, parts: [{ type: 'tool', id: tc.toolCallId, name: t.name, input: t.input }] });
    }
    const t = toolOf(tc);
    const options = params.options ?? [];
    return new Promise((resolve) => {
      const requestId = `gemini-${rid}`;
      e.asks.set(requestId, (allow) => {
        const pick = options.find((o) => o.kind === (allow ? 'allow_once' : 'reject_once')) ?? options.find((o) => o.kind.startsWith(allow ? 'allow' : 'reject'));
        resolve(pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } });
      });
      emit(id, { kind: 'permission', requestId, tool: t.name, input: t.input, description: outputOf(tc) });
    });
  }

  return {
    has: (id) => procs.has(id),
    start,
    send(id, content) {
      const e = procs.get(id);
      if (!e) return;
      if (!e.session || e.busy) e.queued.push(content);
      else prompt(id, e, content);
    },
    answer(id, requestId, allow, _input, message) {
      const e = procs.get(id);
      const a = e?.asks.get(requestId);
      if (!a) return;
      e.asks.delete(requestId);
      a(allow);
      // ACP has no way to say why mid-turn: they hear it first thing next turn
      if (!allow && message) e.notes.push(`(Office note: ${message})`);
    },
    interrupt(id) {
      const e = procs.get(id);
      if (e?.session && e.busy) e.conn.notify('session/cancel', { sessionId: e.session });
    },
    setModel(id, model) {
      const e = procs.get(id);
      if (!e) return;
      e.model = resolveModel(e.eng, model) || e.model;
      if (e.session && e.model) e.conn.call('session/set_model', { sessionId: e.session, modelId: e.model }).catch(() => {});
    },
    stop(id) {
      const e = procs.get(id);
      if (!e) return;
      e.closed = true;
      procs.delete(id);
      e.p.kill();
    },
    stopAll() {
      for (const id of [...procs.keys()]) this.stop(id);
    },
  };
}

/** Talk to Gemini CLI once (for Settings): its models, and whether it's signed in. */
export async function askGemini(eng, launch, key) {
  const env = { ...launch.env };
  if (eng.auth === 'key') {
    if (!key) throw new Error('No API key yet');
    const dir = path.join(app.getPath('userData'), 'gemini-key', eng.id.replace(/[^\w.-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    Object.assign(env, { GEMINI_CLI_HOME: dir, GEMINI_API_KEY: key });
  } else if (!existsSync(googleLogin())) throw new Error('Gemini CLI isn’t signed in to a Google account yet: use Sign in');
  const p = spawn(launch.file, [...launch.pre, '--acp', '--skip-trust'], { cwd: launch.cwd, env, windowsHide: true });
  const conn = rpc(p, { jsonrpc: true, onRequest: () => ({}), onNotify: () => {} });
  const failed = new Promise((_, reject) => p.on('error', (x) => reject(new Error(`${x.message}. Is Gemini CLI installed? (npm install -g @google/gemini-cli)`))));
  try {
    const run = (async () => {
      await conn.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
      await conn.call('authenticate', { methodId: eng.auth === 'key' ? 'gemini-api-key' : 'oauth-personal' }, 60_000);
      const s = await conn.call('session/new', { cwd: launch.cwd, mcpServers: [] }, 120_000);
      const models = (s.models?.availableModels ?? []).map((m) => ({ id: m.modelId, label: m.name || m.modelId }));
      return { models };
    })();
    return await Promise.race([run, failed]);
  } finally {
    p.kill();
  }
}

/** Sign Gemini CLI in to a Google account: its own login opens the browser. */
export async function signInGemini(launch) {
  const p = spawn(launch.file, [...launch.pre, '--acp'], { cwd: launch.cwd, env: launch.env, windowsHide: true });
  const conn = rpc(p, { jsonrpc: true, onRequest: () => ({}), onNotify: () => {} });
  try {
    await conn.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
    await conn.call('authenticate', { methodId: 'oauth-personal' }, 10 * 60_000);
    return { ok: existsSync(googleLogin()) };
  } catch (x) {
    return { ok: false, error: x.message };
  } finally {
    p.kill();
  }
}
