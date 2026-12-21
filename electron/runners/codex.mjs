// Agents on OpenAI's own agent: one `codex app-server` per employee, spoken to
// over its JSON-RPC protocol (threads, turns, approvals), so GPT works in the
// harness it was trained for, with its own tools and instructions. The office
// hears the same events it hears from Claude Code, so Codex agents work in
// the same teams as everyone else.
//
// On the ChatGPT plan it uses the Codex login already on this machine
// (~/.codex); on an API key it keeps its own home in the app's data, so the
// key never touches that login.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { rpc } from './rpc.mjs';
import { mcpServers, pictureFiles, priceCall, resolveModel, textOf } from './shared.mjs';

/**
 * Codex's token count without the input it read from the cache: each step reads
 * the whole conversation again, which the plan's limits hardly count.
 */
const used = (t) => Math.max(0, (t?.totalTokens ?? 0) - (t?.cachedInputTokens ?? 0));

/** The office's permission modes as Codex's sandbox, approval policy and reviewer. */
function policyFor(mode) {
  switch (mode) {
    // full access: nothing checked or asked
    case 'bypassPermissions':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' };
    // auto mode: Codex's own reviewer decides what's safe, like Claude Code's auto mode
    case 'auto':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
    // their own branch folder: write there freely, ask to go beyond it
    case 'acceptEdits':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' };
    // looking around, or working in place: change nothing without asking
    default:
      return { sandbox: 'read-only', approvalPolicy: 'untrusted', approvalsReviewer: 'user' };
  }
}

/** Codex's config for the owner's MCP servers. */
function mcpConfig(cwd, office, own = true) {
  const out = {};
  if (own) {
    for (const s of mcpServers(cwd)) {
      out[s.name] = s.url ? { url: s.url, http_headers: s.headers } : { command: s.command, args: s.args, env: s.env };
    }
  }
  // the office's own tools (electron/talk.mjs): an ask may wait minutes for its answer
  if (office) out[office.name] = { url: office.url, tool_timeout_sec: 900, default_tools_approval_mode: 'approve' };
  return out;
}

/** A plan window as the pacer reads them: five_hour, seven_day, or by its length. */
function windowsOf(snapshot) {
  const out = {};
  for (const w of [snapshot?.primary, snapshot?.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || !w.resetsAt) continue;
    const mins = w.windowDurationMins ?? 0;
    const key = mins === 300 ? 'five_hour' : mins === 10080 ? 'seven_day' : `window_${mins}m`;
    out[key] = { utilization: w.usedPercent / 100, resetsAt: w.resetsAt, ...(mins ? { startsAt: w.resetsAt - mins * 60 } : {}) };
  }
  return out;
}

/** The command inside Codex's shell wrapper (`/bin/bash -lc '...'`), which is what the office checks and shows. */
export function unwrap(command) {
  const c = String(command ?? '').trim();
  const m = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/.exec(c);
  if (!m) return c;
  const inner = m[1].trim();
  // quoted: undo the shell quoting; bare (a single word like `ls`): as it is
  const q = /^'((?:[^']|'\\'')*)'$/.exec(inner);
  if (q) return q[1].replace(/'\\''/g, "'");
  const d = /^"((?:[^"\\]|\\.)*)"$/.exec(inner);
  return d ? d[1].replace(/\\(["\\$`])/g, '$1') : inner;
}

/** What Codex's tools are called in the office (it shows them the way Claude Code's are shown). */
function toolOf(item) {
  switch (item.type) {
    case 'commandExecution':
      return { name: 'Bash', input: { command: unwrap(item.command), description: '' } };
    case 'fileChange': {
      const first = item.changes?.[0];
      const more = (item.changes?.length ?? 0) > 1 ? ` (and ${item.changes.length - 1} more)` : '';
      return { name: first?.kind?.type === 'add' ? 'Write' : 'Edit', input: { file_path: `${first?.path ?? 'files'}${more}` } };
    }
    case 'mcpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {} };
    case 'webSearch':
      return { name: 'WebSearch', input: { query: item.query ?? '' } };
    case 'imageView':
      return { name: 'Read', input: { file_path: item.path ?? '' } };
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return { name: 'Agent', input: { description: item.prompt ?? item.description ?? 'a subagent' } };
    default:
      return null;
  }
}

/** What a finished tool gave back, cut short (the terminal only shows the first lines). */
function outputOf(item) {
  const cut = (t) => (t.length > 4000 ? t.slice(0, 4000) : t);
  switch (item.type) {
    case 'commandExecution':
      return { text: cut(item.aggregatedOutput ?? ''), error: item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0) };
    case 'fileChange':
      return { text: item.status === 'completed' ? `Changed ${item.changes?.map((c) => c.path).join(', ')}` : `Not applied (${item.status})`, error: item.status !== 'completed' };
    case 'mcpToolCall':
      return { text: cut(item.error ? String(item.error.message ?? item.error) : JSON.stringify(item.result?.content ?? item.result ?? '')), error: !!item.error };
    case 'webSearch':
      return { text: `Searched: ${item.query ?? ''}`, error: false };
    default:
      return { text: '', error: false };
  }
}

/**
 * emit(id, msg): to the office. hooks: key(engineId), spend(engineId, model, usd), signedOut(engine).
 */
export function createCodexRunner({ emit, hooks }) {
  const procs = new Map();
  /** Processes being stopped, until they're gone: a conversation can't be reopened while its old one still holds it. */
  const leaving = new Map();

  function homeFor(eng) {
    if (eng.auth !== 'key') return {};
    const dir = path.join(app.getPath('userData'), 'codex-key', eng.id.replace(/[^\w.-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    return { CODEX_HOME: dir };
  }

  async function start(id, cfg, eng, launch) {
    await leaving.get(id);
    const env = { ...launch.env, ...homeFor(eng) };
    let p;
    try {
      p = spawn(launch.file, [...launch.pre, 'app-server'], { cwd: cfg.cwd, env, windowsHide: true });
    } catch (e) {
      queueMicrotask(() => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${e.message}` }));
      return;
    }
    const e = {
      p,
      eng,
      closed: false,
      thread: null,
      turn: null,
      /** Messages that came while a turn was running: the next turn starts with them. */
      queued: [],
      model: resolveModel(eng, cfg.model) || undefined,
      effort: cfg.effort || undefined,
      policy: policyFor(cfg.mode),
      cwd: cfg.cwd,
      /** Token totals at the start of this turn, and the latest. */
      base: null,
      total: null,
      context: 0,
      cost: 0,
      text: '',
      lastText: '',
      /** Approvals waiting for the office, by request id. */
      asks: new Map(),
      /** Items Codex started, by id: a file change's paths come with it, not with its approval. */
      items: new Map(),
      limits: null,
      plan: eng.auth !== 'key',
    };
    procs.set(id, e);
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.on('error', (x) => emit(id, { kind: 'exit', code: -1, error: `Could not start ${eng.name} (${eng.command}): ${x.message}. Is Codex installed? (npm install -g @openai/codex)` }));
    p.on('exit', (code) => {
      if (procs.get(id) === e) procs.delete(id);
      if (e.closed) return;
      emit(id, { kind: 'exit', code: code ?? 0, error: code ? err.trim().split('\n').pop() : '' });
    });

    const flush = () => {
      if (!e.text.trim()) return;
      emit(id, { kind: 'assistant', model: e.model ?? '', parts: [{ type: 'text', text: e.text }] });
      e.lastText = e.text;
      e.text = '';
    };

    const conn = rpc(p, {
      onRequest: (method, params, rid) => request(id, e, method, params, rid, flush),
      onNotify: (method, params) => notify(id, e, method, params, flush),
    });
    e.conn = conn;

    try {
      await conn.call('initialize', { clientInfo: { name: 'letting_go_is_hard', title: 'Letting Go Is Hard', version: app.getVersion() }, capabilities: null }, 30_000);
      conn.notify('initialized');
      if (eng.auth === 'key') {
        const key = hooks.key(eng.id);
        if (!key) throw Object.assign(new Error(`${eng.name} has no API key yet. Add it in Settings → engines.`), { signedOut: true });
        await conn.call('account/login/start', { type: 'apiKey', apiKey: key }, 30_000);
      } else {
        const acct = await conn.call('account/read', {}, 30_000).catch(() => null);
        if (acct && !acct.account && acct.requiresOpenaiAuth) throw Object.assign(new Error('Codex is signed out'), { signedOut: true });
        // the plan's windows, before the first turn
        conn.call('account/rateLimits/read', {}, 30_000).then((r) => limits(id, e, r?.rateLimits), () => {});
      }
      const shared = {
        cwd: cfg.cwd,
        ...(e.model ? { model: e.model } : {}),
        ...e.policy,
        developerInstructions: cfg.system,
        config: { mcp_servers: mcpConfig(cfg.cwd, cfg.office, !(cfg.lean || cfg.noMcp)) },
      };
      let res;
      if (cfg.resume) {
        for (let tries = 0; !res; tries++) {
          try {
            res = await conn.call('thread/resume', { threadId: cfg.resume, ...shared, excludeTurns: true }, 60_000);
          } catch (x) {
            // still held by a Codex that's on its way out: a moment later it's free
            if (/active writer/i.test(x.message) && tries < 10) {
              await new Promise((r) => setTimeout(r, 500));
              continue;
            }
            // the conversation is gone: the office starts a fresh one
            throw Object.assign(new Error(`couldn't reopen it: ${x.message}`), { resumeFailed: true });
          }
        }
      } else res = await conn.call('thread/start', shared, 60_000);
      e.thread = res.thread.id;
      if (!e.model && res.model) e.model = res.model;
      emit(id, { kind: 'init', model: res.model ?? e.model ?? '', cwd: cfg.cwd, session: e.thread });
      turn(id, e, cfg.prompt);
    } catch (x) {
      if (e.closed) return;
      if (x.signedOut) {
        emit(id, { kind: 'result', ok: false, text: x.message, cost: 0, tokens: 0, signedOut: true });
        hooks.signedOut(eng);
      } else emit(id, { kind: 'note', text: `${eng.name}: ${x.message}` });
      e.closed = true;
      procs.delete(id);
      p.kill();
      emit(id, { kind: 'exit', code: 1, error: x.message, signedOut: !!x.signedOut });
    }
  }

  /** Start a turn with this message. */
  function turn(id, e, content) {
    const input = [];
    const text = textOf(content);
    if (text) input.push({ type: 'text', text, text_elements: [] });
    for (const file of pictureFiles(content)) input.push({ type: 'localImage', path: file });
    e.turn = 'starting';
    e.base = e.total;
    e.text = '';
    e.lastText = '';
    const sandboxPolicy = e.policy.sandbox === 'workspace-write'
      ? { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      : undefined;
    e.conn
      .call('turn/start', {
        threadId: e.thread,
        input,
        ...(e.model ? { model: e.model } : {}),
        ...(e.effort ? { effort: e.effort } : {}),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
      })
      .then(
        (r) => {
          if (e.turn === 'starting') e.turn = r?.turn?.id ?? 'running';
        },
        (x) => {
          e.turn = null;
          emit(id, { kind: 'result', ok: false, text: `Codex couldn't start the turn: ${x.message}`, cost: e.cost, tokens: 0, context: e.context });
        },
      );
  }

  function limits(id, e, snapshot) {
    if (!snapshot || !e.plan) return;
    e.limits = snapshot;
    const windows = windowsOf(snapshot);
    if (Object.keys(windows).length) emit(id, { kind: 'limits', pool: hooks.poolOf?.(e.eng) ?? 'chatgpt', status: snapshot.rateLimitReachedType ? 'limited' : 'allowed', windows });
  }

  function notify(id, e, method, params, flush) {
    if (e.closed) return;
    switch (method) {
      case 'turn/started':
        e.turn = params.turn?.id ?? e.turn;
        break;
      case 'item/agentMessage/delta':
        e.text += params.delta ?? '';
        emit(id, { kind: 'delta', text: params.delta ?? '' });
        break;
      case 'item/started': {
        const item = params.item ?? {};
        e.items.set(item.id, item);
        const tool = toolOf(item);
        if (!tool) break;
        flush();
        emit(id, { kind: 'assistant', model: e.model ?? '', parts: [{ type: 'tool', id: item.id, name: tool.name, input: tool.input }] });
        break;
      }
      case 'item/completed': {
        const item = params.item ?? {};
        e.items.delete(item.id);
        if (item.type === 'agentMessage') {
          // the whole message, in case some of it never came as pieces
          if (item.text && item.text.length > e.text.length) e.text = item.text;
          flush();
          break;
        }
        if (!toolOf(item)) break;
        const out = outputOf(item);
        emit(id, { kind: 'results', results: [{ id: item.id, error: out.error, text: out.text }] });
        break;
      }
      case 'thread/tokenUsage/updated': {
        const u = params.tokenUsage;
        if (!u) break;
        const was = e.total;
        e.total = u.total;
        e.context = u.last?.inputTokens ?? e.context;
        // a key pays for every call: what's new since the last count goes on the spending
        if (!e.plan) {
          const d = (k) => Math.max(0, (u.total[k] ?? 0) - (was?.[k] ?? 0));
          const usd = priceCall(e.eng, e.model ?? '', { input: d('inputTokens'), cached: d('cachedInputTokens'), output: d('outputTokens') });
          if (usd !== undefined) e.cost += usd;
          if (d('totalTokens')) hooks.spend(e.eng.id, e.model ?? '', usd);
        }
        emit(id, { kind: 'usage', tokens: used(u.total) - used(e.base) });
        break;
      }
      case 'account/rateLimits/updated':
        // a sparse update: merged into what's known
        limits(id, e, { ...(e.limits ?? {}), ...Object.fromEntries(Object.entries(params.rateLimits ?? {}).filter(([, v]) => v !== null)) });
        break;
      case 'error':
        if (!params.willRetry && params.error?.message) emit(id, { kind: 'note', text: `Codex: ${params.error.message}` });
        break;
      case 'thread/compacted':
        emit(id, { kind: 'note', text: 'Codex summed up the conversation so far to make room' });
        break;
      case 'turn/completed': {
        flush();
        const t = params.turn ?? {};
        e.turn = null;
        const info = t.error?.codexErrorInfo;
        const code = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : '';
        const tokens = used(e.total) - used(e.base);
        const limited = code === 'usageLimitExceeded' || /SpendLimitExceeded$/.test(code);
        const full = [e.limits?.primary, e.limits?.secondary].filter((w) => w && w.usedPercent >= 100 && w.resetsAt);
        const resetsAt = code === 'usageLimitExceeded' && full.length ? Math.max(...full.map((w) => w.resetsAt)) : undefined;
        const signedOut = code === 'unauthorized';
        const text = t.status === 'completed' ? e.lastText : t.error?.message ?? (t.status === 'interrupted' ? 'Interrupted' : 'The turn failed');
        emit(id, { kind: 'result', ok: t.status === 'completed', text, cost: e.cost, tokens, context: e.context, signedOut, limited, ...(resetsAt ? { resetsAt } : {}) });
        if (signedOut) hooks.signedOut(e.eng);
        // what came in meanwhile starts the next turn
        if (e.queued.length && !limited && !signedOut) {
          const next = e.queued.splice(0);
          turn(id, e, next.length === 1 ? next[0] : next.map(textOf).join('\n\n'));
        }
        break;
      }
      default:
        break;
    }
  }

  /** Codex asks the office something: approvals, questions, MCP prompts. */
  function request(id, e, method, params, rid, flush) {
    flush();
    const ask = (tool, input, description, answer) =>
      new Promise((resolve) => {
        const requestId = `codex-${rid}`;
        e.asks.set(requestId, { resolve, answer });
        emit(id, { kind: 'permission', requestId, tool, input, description: description ?? '' });
      });
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return ask('Bash', { command: unwrap(params.command), description: params.reason ?? '' }, params.reason, (allow) => ({ decision: allow ? 'accept' : 'decline' }));
      case 'item/fileChange/requestApproval': {
        const item = e.items.get(params.itemId);
        const paths = item?.changes?.map((c) => c.path) ?? [];
        return ask('Edit', { file_path: paths.join(', ') || params.grantRoot || 'files' }, params.reason, (allow) => ({ decision: allow ? 'accept' : 'decline' }));
      }
      case 'item/permissions/requestApproval':
        return ask('Permissions', { description: params.reason ?? JSON.stringify(params.permissions ?? params).slice(0, 300) }, params.reason, (allow) =>
          allow ? { permissions: params.permissions ?? {}, scope: 'turn' } : { permissions: {}, scope: 'turn' });
      case 'item/tool/requestUserInput': {
        // a question for the owner, shown the way Claude Code's AskUserQuestion is
        const questions = (params.questions ?? []).map((q) => ({
          question: q.question,
          header: q.header,
          multiSelect: false,
          options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
        }));
        return ask('AskUserQuestion', { questions }, '', (allow, input) => {
          const said = input?.answers ?? {};
          const answers = {};
          for (const q of params.questions ?? []) answers[q.id] = { answers: said[q.question] ? [String(said[q.question])] : [] };
          return { answers };
        });
      }
      case 'mcpServer/elicitation/request':
        // the agents can't answer for the owner; saying nothing would hang the tool for good
        emit(id, { kind: 'note', text: `${params.serverName ?? 'An MCP server'} asked "${String(params.message ?? '').split('\n')[0].slice(0, 160)}" and was told no` });
        return { action: 'decline', content: null, _meta: null };
      case 'applyPatchApproval':
      case 'execCommandApproval':
        return { decision: 'denied' };
      default:
        throw new Error(`Not supported here: ${method}`);
    }
  }

  return {
    has: (id) => procs.has(id),
    start,
    send(id, content) {
      const e = procs.get(id);
      if (!e) return;
      if (!e.thread || e.turn) e.queued.push(content);
      else turn(id, e, content);
    },
    answer(id, requestId, allow, input, message) {
      const e = procs.get(id);
      const a = e?.asks.get(requestId);
      if (!a) return;
      e.asks.delete(requestId);
      a.resolve(a.answer(allow, input));
      // turned down with a reason: it goes to them straight away, in the turn they're in
      if (!allow && message && e.turn && e.turn !== 'starting')
        e.conn.call('turn/steer', { threadId: e.thread, expectedTurnId: e.turn, input: [{ type: 'text', text: message, text_elements: [] }] }).catch(() => e.queued.push(message));
    },
    interrupt(id) {
      const e = procs.get(id);
      if (e?.turn && e.turn !== 'starting') e.conn.call('turn/interrupt', { threadId: e.thread, turnId: e.turn }).catch(() => {});
    },
    setModel(id, model) {
      const e = procs.get(id);
      if (e) e.model = resolveModel(e.eng, model) || e.model;
    },
    stop(id) {
      const e = procs.get(id);
      if (!e) return;
      e.closed = true;
      procs.delete(id);
      const gone = new Promise((r) => {
        if (e.p.exitCode !== null) return r();
        e.p.once('exit', r);
        setTimeout(r, 5000);
      }).then(() => leaving.get(id) === gone && leaving.delete(id));
      leaving.set(id, gone);
      e.p.kill();
    },
    stopAll() {
      for (const id of [...procs.keys()]) this.stop(id);
    },
  };
}

/**
 * Talk to Codex once (for Settings): its models, and whether it's signed in.
 * `key` is used for an API-key engine (a key typed but not saved yet, or the saved one).
 */
export async function askCodex(eng, launch, key, what) {
  const env = { ...launch.env };
  if (eng.auth === 'key') {
    const dir = path.join(app.getPath('userData'), 'codex-key', eng.id.replace(/[^\w.-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    env.CODEX_HOME = dir;
  }
  const p = spawn(launch.file, [...launch.pre, 'app-server'], { cwd: launch.cwd, env, windowsHide: true });
  const conn = rpc(p, { onRequest: () => ({}), onNotify: () => {} });
  const failed = new Promise((_, reject) => p.on('error', (x) => reject(new Error(`${x.message}. Is Codex installed? (npm install -g @openai/codex)`))));
  try {
    const run = (async () => {
      await conn.call('initialize', { clientInfo: { name: 'letting_go_is_hard', title: 'Letting Go Is Hard', version: app.getVersion() }, capabilities: null }, 30_000);
      conn.notify('initialized');
      if (eng.auth === 'key') {
        if (!key) throw new Error('No API key yet');
        await conn.call('account/login/start', { type: 'apiKey', apiKey: key }, 30_000);
      }
      const acct = await conn.call('account/read', {}, 30_000);
      if (what === 'account') return acct;
      const models = [];
      let cursor = null;
      do {
        const r = await conn.call('model/list', { cursor, limit: 100 }, 30_000);
        for (const m of r.data ?? []) if (!m.hidden) models.push({ id: m.model || m.id, label: m.displayName || m.model || m.id, efforts: (m.supportedReasoningEfforts ?? []).map((x) => x.reasoningEffort) });
        cursor = r.nextCursor ?? null;
      } while (cursor);
      return { account: acct, models };
    })();
    return await Promise.race([run, failed]);
  } finally {
    p.kill();
  }
}
