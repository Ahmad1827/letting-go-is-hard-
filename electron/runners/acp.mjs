// Agents in a harness that speaks the Agent Client Protocol: Google's
// Antigravity CLI (`agy acp`) and Gemini CLI (`gemini --acp`). One process per
// employee, spoken to over JSON-RPC (sessions, prompts, permission requests), so
// the model works in the harness it was made for, with its own tools. The office
// hears the same events it hears from Claude Code, so these agents work in the
// same teams as everyone else.
//
// What differs between the two harnesses (how each is started and signed in,
// its permission modes, how it takes the office's instructions, its quota) is a
// flavor: see antigravity.mjs and gemini.mjs.
import { spawn } from 'node:child_process';
import { rpc } from './rpc.mjs';
import { mcpServers, picturesOf, priceCall, resolveModel, textOf } from './shared.mjs';

/** The owner's MCP servers in ACP's form. */
function mcpFor(cwd) {
  return mcpServers(cwd).map((s) =>
    s.url
      ? { type: s.transport, name: s.name, url: s.url, headers: Object.entries(s.headers).map(([name, value]) => ({ name, value: String(value) })) }
      : { name: s.name, command: s.command, args: s.args, env: Object.entries(s.env).map(([name, value]) => ({ name, value: String(value) })) },
  );
}

/** A tool call as the office names its tools (the way Claude Code's are shown). */
export function toolOf(u, flavor) {
  // an MCP server's tool (Antigravity's call_mcp_tool), named the way Claude Code names it: mcp__office__ask
  const mcp = u.rawInput ?? u.args;
  if (mcp?.ServerName && mcp?.ToolName) return { name: `mcp__${mcp.ServerName}__${mcp.ToolName}`, input: mcp.Arguments ?? {} };
  const where = u.locations?.[0]?.path ?? u.content?.find((c) => c.type === 'diff')?.path ?? '';
  const title = String(u.title ?? '');
  switch (u.kind) {
    case 'execute':
      return { name: 'Bash', input: { command: flavor.commandOf?.(u) ?? title, description: '' } };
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
    default:
      return flavor.otherTool?.(u) ?? { name: title.split(/\s/)[0] || 'Tool', input: { title } };
  }
}

/** A tool call's output as text. */
const outputOf = (u) =>
  (u.content ?? [])
    .map((c) => (c.type === 'content' && c.content?.type === 'text' ? c.content.text : c.type === 'diff' ? `Changed ${c.path}` : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);

const QUOTA = /quota|resource.?exhausted|rate.?limit|429|too many requests/i;
const AUTH = /api key not valid|invalid api key|unauthenticated|authentication required|permission.?denied|401|403|login|credentials|sign.?in/i;

const CLIENT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };

/**
 * flavor: {
 *   harness: its name ('Antigravity'), install: how to get it, for errors
 *   args(eng, cfg): the arguments that start its ACP server
 *   env(eng, base): its environment (a key's own home, the key)
 *   signedOut(eng): a reason it can't start, said before even trying, or ''
 *   authMethod(eng): the ACP auth method, or null to use its cached login without asking
 *   modes: the office's permission modes as its own
 *   instructions: 'meta' (it takes them as part of its system prompt) or 'brief' (in front of the first message)
 *   meta?(system): the session's _meta carrying them
 *   resume?: 'resume' when it can pick a conversation back up without replaying it
 *   usageOf?(r): a turn's tokens for pricing: { input (cached included), cached, output }
 *   quota?(eng, launch): a plan's usage windows, or null
 *   quotaReset?(eng, e): when a plan's exhausted quota comes back, in unix seconds
 *   failure?(text): what went wrong, when it tells of a failed turn in the turn's text instead of failing it
 *   commandOf?(u) / otherTool?(u): its tool calls as the office names them
 * }
 * emit(id, msg): to the office. hooks: key(engineId), spend(engineId, model, usd), signedOut(engine),
 * hashOf(text), briefOf(session) / rememberBrief(session, hash): which standing instructions a conversation already has.
 */
export function createAcpRunner(flavor, { emit, hooks }) {
  const procs = new Map();
  /** A plan's windows, asked for now and then (not after every turn). */
  const asked = new Map();

  async function start(id, cfg, eng, launch) {
    const out = flavor.signedOut(eng, hooks);
    if (out) {
      queueMicrotask(() => {
        emit(id, { kind: 'result', ok: false, text: out, cost: 0, tokens: 0, signedOut: true });
        // a key not added yet wasn't turned down: only a lost login gets the sign-in offer
        if (eng.auth !== 'key') hooks.signedOut(eng);
        emit(id, { kind: 'exit', code: 1, error: out, signedOut: true });
      });
      return;
    }
    let p;
    try {
      p = spawn(launch.file, [...launch.pre, ...flavor.args(eng, cfg)], { cwd: cfg.cwd, env: flavor.env(eng, launch.env, hooks), windowsHide: true });
    } catch (x) {
      queueMicrotask(() => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${x.message}` }));
      return;
    }
    const e = {
      p,
      eng,
      launch,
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
    p.on('error', (x) => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${x.message}. Is ${flavor.harness} installed? (${flavor.install})` }));
    p.on('exit', (code) => {
      if (procs.get(id) === e) procs.delete(id);
      if (e.closed) return;
      emit(id, { kind: 'exit', code: code ?? 0, error: code ? err.trim().split('\n').pop() : '' });
    });
    const flush = () => {
      if (!e.text.trim()) return;
      emit(id, { kind: 'assistant', model: e.model || e.current, parts: [{ type: 'text', text: e.text }] });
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
      await e.conn.call('initialize', CLIENT, 60_000);
      const method = flavor.authMethod(eng);
      if (method) await e.conn.call('authenticate', { methodId: method }, 60_000);
      // the office's own tools (electron/talk.mjs) go to everyone, lean or not
      const office = cfg.office ? [{ type: 'http', name: cfg.office.name, url: cfg.office.url, headers: [] }] : [];
      const servers = [...(cfg.lean || cfg.noMcp ? [] : mcpFor(cfg.cwd)), ...office];
      const meta = flavor.instructions === 'meta' ? flavor.meta(cfg.system) : {};
      if (cfg.resume) {
        e.loading = true;
        try {
          const params = { sessionId: cfg.resume, cwd: cfg.cwd, mcpServers: servers, ...meta };
          // picked back up without its history replayed, where the harness can
          const r =
            flavor.resume === 'resume'
              ? await e.conn.call('session/resume', params, 120_000).catch(() => e.conn.call('session/load', params, 120_000))
              : await e.conn.call('session/load', params, 120_000);
          e.current = r?.models?.currentModelId ?? '';
          e.session = cfg.resume;
        } catch (x) {
          throw Object.assign(new Error(`couldn't reopen it: ${x.message}`), { resumeFailed: true });
        } finally {
          e.loading = false;
        }
      } else {
        const res = await e.conn.call('session/new', { cwd: cfg.cwd, mcpServers: servers, ...meta }, 120_000);
        e.session = res.sessionId;
        // the model it picked by itself, for showing (not asked for)
        e.current = res.models?.currentModelId ?? '';
      }
      if (flavor.instructions === 'brief') {
        // no way to add to its system prompt: the office's instructions go in front of the first message
        const hash = hooks.hashOf(cfg.system);
        if (hooks.briefOf(e.session) !== hash) {
          e.brief = cfg.resume ? `(Your standing instructions have changed. Where they differ from what you were told before, follow these:\n\n${cfg.system})` : `Your standing instructions for this whole conversation:\n\n${cfg.system}`;
          hooks.rememberBrief(e.session, hash);
        }
      }
      await e.conn.call('session/set_mode', { sessionId: e.session, modeId: flavor.modes[cfg.mode] ?? 'default' }, 30_000).catch(() => {});
      if (e.model) await e.conn.call('session/set_model', { sessionId: e.session, modelId: e.model }, 30_000).catch((x) => emit(id, { kind: 'note', text: `${flavor.harness} didn't take the model ${e.model}: ${x.message}` }));
      emit(id, { kind: 'init', model: e.model || e.current || 'auto', cwd: cfg.cwd, session: e.session });
      quota(id, e);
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

  /** A plan's windows, for the pacer: at most once a minute per engine, and right away when asked to. */
  function quota(id, e, now = false) {
    if (!flavor.quota || !e.plan) return;
    const last = asked.get(e.eng.id) ?? 0;
    if (!now && Date.now() - last < 60_000) return;
    asked.set(e.eng.id, Date.now());
    flavor
      .quota(e.eng, e.launch)
      .then((l) => l && emit(id, { kind: 'limits', pool: hooks.poolOf?.(e.eng) ?? 'google', ...l }))
      .catch(() => {});
  }

  /** One turn: the message (with what's waiting to be said first), until it answers. */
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
    // a harness that tells of a failed turn in the turn's own text
    const failure = flavor.failure?.(e.lastText);
    if (failure) return failed(id, e, new Error(failure));
    e.busy = false;
    const u = r?.usage ?? {};
    // what was really used, without what was read back from the cache (each step reads the whole conversation again)
    const tokens = Math.max(0, (u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)) - (u.cachedReadTokens ?? 0));
    if (!e.plan) {
      // priced by the model that did the work ("auto" may have used more than one)
      const byModel = r?._meta?.quota?.model_usage ?? [];
      const list = byModel.length
        ? byModel.map((m) => ({ model: m.model, input: m.token_count?.input_tokens ?? 0, cached: 0, output: m.token_count?.output_tokens ?? 0 }))
        : [{ model: e.model, ...(flavor.usageOf?.(u) ?? { input: u.inputTokens ?? 0, cached: 0, output: u.outputTokens ?? 0 }) }];
      for (const m of list) {
        const usd = priceCall(e.eng, m.model, { input: m.input, cached: m.cached, output: m.output });
        if (usd !== undefined) e.cost += usd;
        hooks.spend(e.eng.id, m.model, usd);
      }
    }
    // the models that really did the work, to check against the one asked for
    const models = (r?._meta?.quota?.model_usage ?? []).map((m) => m.model).filter(Boolean);
    emit(id, { kind: 'result', ok: r?.stopReason === 'end_turn', text: e.lastText || (r?.stopReason === 'cancelled' ? 'Interrupted' : ''), cost: e.cost, tokens, context: e.context, ...(models.length ? { models } : {}) });
    quota(id, e);
    next(id, e);
  }

  function failed(id, e, x) {
    if (e.closed) return;
    e.flush();
    e.busy = false;
    const msg = String(x?.message ?? x);
    const limited = QUOTA.test(msg);
    const signedOut = !limited && AUTH.test(msg);
    const tell = (resetsAt) =>
      emit(id, {
        kind: 'result',
        ok: false,
        text: `${flavor.harness}: ${msg}`,
        cost: e.cost,
        tokens: 0,
        context: e.context,
        signedOut,
        limited,
        ...(resetsAt ? { resetsAt } : {}),
      });
    if (limited && e.plan && flavor.quota) {
      // the plan's windows say when it comes back: the fullest one that's full
      flavor
        .quota(e.eng, e.launch)
        .catch(() => null)
        .then((l) => {
          if (l) emit(id, { kind: 'limits', pool: hooks.poolOf?.(e.eng) ?? 'google', ...l });
          const full = Object.values(l?.windows ?? {}).filter((w) => w.utilization >= 0.98);
          tell(full.length ? Math.max(...full.map((w) => w.resetsAt)) : undefined);
        });
    } else if (limited) {
      // a plan's quota comes back when the harness says; a key's per-minute limits sooner
      tell(e.plan && flavor.quotaReset ? flavor.quotaReset(e.eng) : Math.round(Date.now() / 1000) + 120);
    } else tell();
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
        const t = toolOf(u, flavor);
        emit(id, { kind: 'assistant', model: e.model || e.current, parts: [{ type: 'tool', id: u.toolCallId, name: t.name, input: t.input }] });
        break;
      }
      case 'tool_call_update':
        if (u.status !== 'completed' && u.status !== 'failed') break;
        emit(id, { kind: 'results', results: [{ id: u.toolCallId, error: u.status === 'failed', text: outputOf(u) }] });
        e.shown.delete(u.toolCallId);
        break;
      case 'usage_update':
        // how full the conversation is, not what this turn used: it sizes the conversation, and isn't shown as the turn's tokens
        if (typeof u.used === 'number') e.context = u.used;
        break;
      default:
        break;
    }
  }

  function request(id, e, method, params, rid) {
    if (method !== 'session/request_permission') throw new Error(`Not supported here: ${method}`);
    e.flush();
    const tc = params.toolCall ?? {};
    const t = toolOf(tc, flavor);
    if (!e.shown.has(tc.toolCallId)) {
      e.shown.add(tc.toolCallId);
      emit(id, { kind: 'assistant', model: e.model || e.current, parts: [{ type: 'tool', id: tc.toolCallId, name: t.name, input: t.input }] });
    }
    const options = params.options ?? [];
    return new Promise((resolve) => {
      const requestId = `acp-${rid}`;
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

/** Talk to the harness once (for Settings): its models, and whether it's signed in. */
export async function askAcp(flavor, eng, launch, key) {
  if (eng.auth === 'key' && !key) throw new Error('No API key yet');
  const out = flavor.signedOut(eng, { key: () => key });
  if (out) throw new Error(out);
  const p = spawn(launch.file, [...launch.pre, ...flavor.args(eng, { cwd: launch.cwd })], { cwd: launch.cwd, env: flavor.env(eng, launch.env, { key: () => key }), windowsHide: true });
  const conn = rpc(p, { jsonrpc: true, onRequest: () => ({}), onNotify: () => {} });
  const failed = new Promise((_, reject) => p.on('error', (x) => reject(new Error(`${x.message}. Is ${flavor.harness} installed? (${flavor.install})`))));
  try {
    const run = (async () => {
      await conn.call('initialize', CLIENT, 60_000);
      const method = flavor.authMethod(eng);
      const auth = method ? await conn.call('authenticate', { methodId: method }, 60_000) : null;
      const s = await conn.call('session/new', { cwd: launch.cwd, mcpServers: [] }, 120_000);
      const models = (s.models?.availableModels ?? []).map((m) => ({ id: m.modelId, label: m.name || m.modelId }));
      const tier = auth?._meta?.antigravity?.tier ?? s._meta?.antigravity?.tier;
      return { models, ...(tier?.name ? { tier: tier.name } : {}) };
    })();
    return await Promise.race([run, failed]);
  } finally {
    p.kill();
  }
}
