// The Anthropic side of the gateway: what Claude Code asks for, and the
// answer written back the way the Messages API would write it.
//
// Every provider adapter takes the request as `parse` leaves it and yields
// plain events, which `Reply` turns into Messages API stream events (or one
// whole message when Claude Code didn't ask for a stream):
//   { t: 'text', text }                 a piece of the reply
//   { t: 'tool', id, name, input }      a whole tool call (input is an object)
//   { t: 'usage', input, cached, output, cost? }   tokens for the call; cost in USD if the provider says
//   { t: 'stop', reason }               'end_turn' | 'tool_use' | 'max_tokens'
import { randomBytes } from 'node:crypto';

/** Claude Code's own bookkeeping line at the top of the system prompt: no use to another model. */
const BILLING = /^x-anthropic-billing-header:/;

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '';

/** Strip what only Anthropic's API reads from a tool's JSON schema; the rest is plain JSON Schema. */
export function cleanSchema(schema) {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) if (k !== '$schema') out[k] = cleanSchema(v);
  return out;
}

/**
 * Tools that are only loaded when asked for (defer_loading): Anthropic's API adds
 * one to the model's tools once a tool search has turned it up. Here that's
 * done by hand: a deferred tool is offered once a tool result named it.
 */
function revealed(messages) {
  const names = new Set();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c.type !== 'tool_result') continue;
      const parts = Array.isArray(c.content) ? c.content : [{ type: 'text', text: String(c.content ?? '') }];
      for (const p of parts) {
        if (p.type === 'tool_reference' && p.tool_name) names.add(p.tool_name);
        if (p.type === 'text') for (const m2 of p.text.matchAll(/"name":\s*"([^"]+)"/g)) names.add(m2[1]);
      }
    }
  }
  return names;
}

/**
 * The request in a provider-neutral shape. Messages stay in Anthropic's form
 * (each adapter converts them); everything else is boiled down.
 */
export function parse(body) {
  const system = (typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : body.system ?? [])
    .map((s) => s.text ?? '')
    .filter((t) => t && !BILLING.test(t))
    .join('\n\n');
  const messages = body.messages ?? [];
  const shown = revealed(messages);
  const tools = [];
  /** Anthropic's own server-side tools (web search): only some providers have something like them. */
  const server = [];
  for (const t of body.tools ?? []) {
    if (t.type && t.type !== 'custom') {
      server.push(t);
      continue;
    }
    if (t.defer_loading && !shown.has(t.name)) continue;
    tools.push({ name: t.name, description: t.description ?? '', schema: cleanSchema(t.input_schema ?? { type: 'object', properties: {} }) });
  }
  // how hard to think: Claude Code sends an effort (low, medium, high, max), or a thinking budget
  let effort = body.output_config?.effort ?? null;
  if (!effort && body.thinking?.type === 'enabled') {
    const b = body.thinking.budget_tokens ?? 0;
    effort = b >= 24_000 ? 'high' : b >= 6_000 ? 'medium' : 'low';
  }
  if (body.thinking?.type === 'disabled') effort = 'none';
  const tc = body.tool_choice;
  const toolChoice = !tc ? 'auto' : tc.type === 'any' ? 'required' : tc.type === 'tool' ? { name: tc.name } : tc.type === 'none' ? 'none' : 'auto';
  return {
    model: body.model,
    system,
    messages,
    tools: toolChoice === 'none' ? [] : tools,
    server,
    toolChoice,
    effort,
    maxTokens: body.max_tokens,
    temperature: body.temperature,
    stop: body.stop_sequences,
    stream: !!body.stream,
  };
}

/** The names of the tools each tool_use id called, for providers that answer a call by name. */
export function toolNames(messages) {
  const names = new Map();
  for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.content)) for (const c of m.content) if (c.type === 'tool_use') names.set(c.id, c.name);
  return names;
}

/**
 * A tool result in pieces a provider can take: its text, and any pictures in it
 * (most providers only take pictures in a user's message, so they go there).
 */
export function resultParts(block) {
  const parts = Array.isArray(block.content) ? block.content : [{ type: 'text', text: String(block.content ?? '') }];
  const text = [];
  const images = [];
  for (const p of parts) {
    if (p.type === 'text') text.push(p.text);
    else if (p.type === 'image') images.push(p);
    else if (p.type === 'tool_reference') text.push(`Tool ${p.tool_name} is now available.`);
    else if (p.type === 'document') text.push('(A document was attached here, which this model can’t read.)');
  }
  return { text: text.join('\n') || (images.length ? '(see the image below)' : '(no output)'), images, error: !!block.is_error };
}

/** An image block as a data: URL, or its own URL. */
export const imageUrl = (img) => (img.source?.type === 'url' ? img.source.url : `data:${img.source?.media_type ?? 'image/png'};base64,${img.source?.data ?? ''}`);

export const userText = textOf;

/** A tool_use id in the form Claude Code expects. */
export const toolId = (id) => (id && /^[a-zA-Z0-9_-]+$/.test(id) ? id : `toolu_${randomBytes(12).toString('hex')}`);

/**
 * Writes one reply back to Claude Code: as a stream of Messages API events, or
 * as one message at the end. Tokens and the stop reason come with the last event.
 */
export class Reply {
  constructor(res, model, stream) {
    this.res = res;
    this.model = model;
    this.stream = stream;
    this.id = `msg_${randomBytes(12).toString('hex')}`;
    this.blocks = [];
    this.open = null; // index of the text block being written
    this.usage = { input: 0, cached: 0, output: 0, cost: undefined };
    this.reason = 'end_turn';
    this.started = false;
    this.chars = 0;
  }

  event(type, data) {
    this.res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!this.stream) return;
    this.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    this.event('message_start', {
      message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  closeText() {
    if (this.open === null) return;
    if (this.stream) this.event('content_block_stop', { index: this.open });
    this.open = null;
  }

  text(text) {
    if (!text) return;
    this.start();
    this.chars += text.length;
    if (this.open === null) {
      this.open = this.blocks.length;
      this.blocks.push({ type: 'text', text: '' });
      if (this.stream) this.event('content_block_start', { index: this.open, content_block: { type: 'text', text: '' } });
    }
    this.blocks[this.open].text += text;
    if (this.stream) this.event('content_block_delta', { index: this.open, delta: { type: 'text_delta', text } });
  }

  tool(id, name, input) {
    this.start();
    this.closeText();
    const index = this.blocks.length;
    const block = { type: 'tool_use', id: toolId(id), name, input: input ?? {} };
    this.blocks.push(block);
    const json = JSON.stringify(block.input);
    this.chars += json.length;
    if (this.stream) {
      this.event('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name, input: {} } });
      this.event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json } });
      this.event('content_block_stop', { index });
    }
    this.reason = 'tool_use';
    return block.id;
  }

  take(ev) {
    if (ev.t === 'text') this.text(ev.text);
    else if (ev.t === 'tool') return this.tool(ev.id, ev.name, ev.input);
    else if (ev.t === 'usage') {
      for (const k of ['input', 'cached', 'output']) if (typeof ev[k] === 'number') this.usage[k] = ev[k];
      if (typeof ev.cost === 'number') this.usage.cost = ev.cost;
    } else if (ev.t === 'stop' && this.reason !== 'tool_use') this.reason = ev.reason;
    return undefined;
  }

  /** The tokens as Anthropic counts them: input without the cached part, which is counted on its own. */
  anthropicUsage() {
    const { input, cached, output } = this.usage;
    // a provider that never said: a rough count from what was written
    const out = output || Math.ceil(this.chars / 4);
    return { input_tokens: Math.max(0, input - cached), cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: out };
  }

  finish() {
    this.start();
    this.closeText();
    const usage = this.anthropicUsage();
    if (this.stream) {
      // the input is only known now, so it comes with the last delta too
      this.event('message_delta', { delta: { stop_reason: this.reason, stop_sequence: null }, usage });
      this.event('message_stop', {});
      this.res.end();
      return;
    }
    const body = JSON.stringify({ id: this.id, type: 'message', role: 'assistant', model: this.model, content: this.blocks, stop_reason: this.reason, stop_sequence: null, usage });
    this.res.writeHead(200, { 'content-type': 'application/json' });
    this.res.end(body);
  }

  /** Something went wrong: before anything was written it's a plain HTTP error, after that an error event. */
  fail(status, type, message) {
    const body = { type: 'error', error: { type, message } };
    if (this.stream && this.started) {
      this.event('error', body);
      this.res.end();
      return;
    }
    sendError(this.res, status, type, message);
  }
}

export function sendError(res, status, type, message, headers = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

/** A rough token count for count_tokens: about four characters a token. */
export function estimateTokens(body) {
  return Math.ceil(JSON.stringify([body.system ?? '', body.messages ?? [], body.tools ?? []]).length / 4);
}

/** Server-sent events from a fetch response, one parsed `data:` payload at a time. */
export async function* sse(response) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of response.body) {
    // carriage returns never matter in an event stream, and a CRLF can be split across chunks
    buf += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = raw
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        yield JSON.parse(data);
      } catch {
        // a keep-alive or something unreadable: skip it
      }
    }
  }
}
