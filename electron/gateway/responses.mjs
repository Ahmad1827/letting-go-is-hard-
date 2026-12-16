// OpenAI's Responses API: what OpenAI's reasoning models work best with.
// Unlike Chat Completions it can hand the model's reasoning back to it on the
// next step (encrypted, nothing kept at OpenAI), so a long job doesn't make it
// think everything through again after every tool call.
import { createHash } from 'node:crypto';
import { imageUrl, resultParts, sse } from './anthropic.mjs';
import { post, UpstreamError } from './upstream.mjs';

const EFFORT = { low: 'low', medium: 'medium', high: 'high', max: 'high' };

/** Where a reply's reasoning is kept: by its first tool call, or by its text when it made none. */
const byCall = (id) => `oa:${id}`;
const byText = (text) => `oa:t:${createHash('sha1').update(text).digest('hex')}`;

/** Claude Code's messages as Responses input items, with the reasoning that went with each reply. */
export function toInput(req, memory) {
  const items = [];
  for (const m of req.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks.filter((b) => b.type === 'tool_use');
      const reasoning = memory?.get(calls.length ? byCall(calls[0].id) : byText(text));
      if (Array.isArray(reasoning)) items.push(...reasoning);
      if (text) items.push({ role: 'assistant', content: text });
      for (const c of calls) items.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.input ?? {}) });
      continue;
    }
    const parts = [];
    const fromTools = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const r = resultParts(b);
        items.push({ type: 'function_call_output', call_id: b.tool_use_id, output: r.error ? `Error: ${r.text}` : r.text });
        fromTools.push(...r.images);
      } else if (b.type === 'text' && b.text) parts.push({ type: 'input_text', text: b.text });
      else if (b.type === 'image') parts.push({ type: 'input_image', image_url: imageUrl(b) });
      else if (b.type === 'document') parts.push({ type: 'input_text', text: '(A document was attached here, which this model can’t read.)' });
    }
    if (fromTools.length) parts.unshift({ type: 'input_text', text: 'Images from the tool results above:' }, ...fromTools.map((i) => ({ type: 'input_image', image_url: imageUrl(i) })));
    if (parts.length) items.push({ role: 'user', content: parts });
  }
  return items;
}

export function responsesBody(req, model, memory) {
  const body = {
    model,
    input: toInput(req, memory),
    stream: true,
    // nothing kept at OpenAI: the reasoning comes back encrypted and is handed back next step
    store: false,
    include: ['reasoning.encrypted_content'],
  };
  if (req.system) body.instructions = req.system;
  const tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema, strict: false }));
  // Claude Code's web search is a tool Anthropic runs; OpenAI runs one of its own
  if (req.server.some((t) => /^web_search/.test(t.type ?? ''))) tools.push({ type: 'web_search' });
  if (tools.length) {
    body.tools = tools;
    body.tool_choice = typeof req.toolChoice === 'object' ? { type: 'function', name: req.toolChoice.name } : req.toolChoice;
  }
  const effort = req.effort && EFFORT[req.effort];
  if (effort) body.reasoning = { effort };
  return body;
}

/** The sources a reply's web search cited, as a list Claude Code's WebSearch can show. */
function sources(item) {
  const seen = new Map();
  for (const c of item.content ?? []) for (const a of c.annotations ?? []) if (a.type === 'url_citation' && a.url && !seen.has(a.url)) seen.set(a.url, a.title || a.url);
  return [...seen].map(([url, title]) => `- [${title}](${url})`).join('\n');
}

export async function* responses(req, ctx) {
  const body = responsesBody(req, ctx.model, ctx.memory);
  const res = await post(`${ctx.provider.baseUrl.replace(/\/+$/, '')}/responses`, { authorization: `Bearer ${ctx.key}`, ...(ctx.provider.headers ?? {}) }, body, ctx.signal);
  let reasoning = [];
  let calls = 0;
  let text = '';
  let done = null;
  for await (const ev of sse(res)) {
    if (ev.type === 'response.output_text.delta' && ev.delta) {
      text += ev.delta;
      yield { t: 'text', text: ev.delta };
    } else if (ev.type === 'response.output_item.done') {
      const item = ev.item ?? {};
      if (item.type === 'reasoning') reasoning.push(item);
      else if (item.type === 'function_call') {
        let input = {};
        try {
          input = item.arguments ? JSON.parse(item.arguments) : {};
        } catch {
          input = { _unparsed: item.arguments };
        }
        // the reasoning that led up to this step goes with its first call
        if (!calls && reasoning.length) ctx.memory?.set(byCall(item.call_id), reasoning);
        if (!calls) reasoning = [];
        calls++;
        yield { t: 'tool', id: item.call_id, name: item.name, input };
      } else if (item.type === 'message') {
        const list = sources(item);
        if (list) {
          const more = `\n\nSources:\n${list}`;
          text += more;
          yield { t: 'text', text: more };
        }
      }
    } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') done = ev.response;
    else if (ev.type === 'response.failed') throw new UpstreamError(502, ev.response?.error?.message ?? 'OpenAI stopped with an error');
    else if (ev.type === 'error') throw new UpstreamError(Number(ev.status) || 502, ev.message ?? ev.error?.message ?? 'OpenAI stopped with an error');
  }
  if (!calls && reasoning.length && text) ctx.memory?.set(byText(text), reasoning);
  const u = done?.usage;
  if (u) yield { t: 'usage', input: u.input_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens ?? 0 };
  const cut = done?.status === 'incomplete' && done?.incomplete_details?.reason === 'max_output_tokens';
  yield { t: 'stop', reason: calls ? 'tool_use' : cut ? 'max_tokens' : 'end_turn' };
}
