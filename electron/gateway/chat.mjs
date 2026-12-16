// OpenAI's Chat Completions API, which most other providers speak too:
// OpenRouter, DeepSeek, Ollama, LM Studio and the like.
import { imageUrl, resultParts, sse } from './anthropic.mjs';
import { post, UpstreamError } from './upstream.mjs';

/** Claude Code's messages as Chat Completions messages. */
export function toChat(req) {
  const out = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      // thinking blocks stay behind: no Chat Completions provider can read Claude's
      if (!text && !calls.length) continue;
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // a user turn: tool results first (they must follow the call right away), then what the user said
    const parts = [];
    const fromTools = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const r = resultParts(b);
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: r.error ? `Error: ${r.text}` : r.text });
        fromTools.push(...r.images);
      } else if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image') parts.push({ type: 'image_url', image_url: { url: imageUrl(b) } });
      else if (b.type === 'document') parts.push({ type: 'text', text: '(A document was attached here, which this model can’t read.)' });
    }
    if (fromTools.length) parts.unshift({ type: 'text', text: 'Images from the tool results above:' }, ...fromTools.map((i) => ({ type: 'image_url', image_url: { url: imageUrl(i) } })));
    if (!parts.length) continue;
    // plain text stays a plain string: some providers only take that
    out.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n\n') : parts });
  }
  return out;
}

const EFFORT = { none: 'none', low: 'low', medium: 'medium', high: 'high', max: 'high' };

/** The request body; `provider` says which knobs this provider takes. */
export function chatBody(req, model, provider = {}) {
  const body = { model, messages: toChat(req), stream: true, stream_options: { include_usage: true } };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    body.tool_choice = typeof req.toolChoice === 'object' ? { type: 'function', function: { name: req.toolChoice.name } } : req.toolChoice;
  }
  // Claude Code always asks for a lot of output; only a model's own known limit is sent, so a smaller model isn't refused
  if (provider.maxOut && req.maxTokens) body.max_tokens = Math.min(req.maxTokens, provider.maxOut);
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  if (req.stop?.length) body.stop = req.stop.slice(0, 4);
  const effort = req.effort && EFFORT[req.effort];
  if (effort && provider.reasoning === 'openai' && effort !== 'none') body.reasoning_effort = effort;
  if (effort && provider.reasoning === 'openrouter') body.reasoning = effort === 'none' ? { enabled: false } : { effort };
  // OpenRouter puts the real price of each call in its usage, and runs a web search when asked
  if (provider.reasoning === 'openrouter') {
    body.usage = { include: true };
    if (wantsSearch(req)) body.plugins = [{ id: 'web' }];
  }
  return body;
}

/** Claude Code's WebSearch: a request whose tool is Anthropic's own web search. */
const wantsSearch = (req) => req.server.some((t) => /^web_search/.test(t.type ?? ''));

/** Ask, and turn the stream into the gateway's events. */
export async function* chat(req, ctx) {
  // no search behind it, the model would make results up: say so instead
  if (wantsSearch(req) && ctx.provider.reasoning !== 'openrouter') {
    yield { t: 'text', text: 'Web search isn’t available on this engine, so nothing was searched. Answer from what you already know and say that it wasn’t checked online, or use WebFetch on a page you know.' };
    yield { t: 'usage', input: 0, cached: 0, output: 0, cost: 0 };
    yield { t: 'stop', reason: 'end_turn' };
    return;
  }
  const body = chatBody(req, ctx.model, ctx.provider);
  const headers = ctx.key ? { authorization: `Bearer ${ctx.key}` } : {};
  const res = await post(`${ctx.provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, { ...headers, ...(ctx.provider.headers ?? {}) }, body, ctx.signal);
  /** Tool calls arrive in pieces, by index. */
  const calls = new Map();
  let finish = null;
  let usage = null;
  /** Pages a web search cited (OpenRouter). */
  const cited = new Map();
  for await (const chunk of sse(res)) {
    if (chunk.error) throw new UpstreamError(502, chunk.error.message ?? 'The provider stopped with an error');
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const d = choice.delta ?? {};
    if (typeof d.content === 'string' && d.content) yield { t: 'text', text: d.content };
    for (const a of d.annotations ?? []) if (a.type === 'url_citation' && a.url_citation?.url) cited.set(a.url_citation.url, a.url_citation.title || a.url_citation.url);
    for (const tc of d.tool_calls ?? []) {
      const i = tc.index ?? 0;
      const c = calls.get(i) ?? { id: '', name: '', args: '' };
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.args += tc.function.arguments;
      calls.set(i, c);
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  if (cited.size) yield { t: 'text', text: `\n\nSources:\n${[...cited].map(([url, title]) => `- [${title}](${url})`).join('\n')}` };
  for (const c of [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c)) {
    let input = {};
    try {
      input = c.args ? JSON.parse(c.args) : {};
    } catch {
      // half-written arguments (cut off at the token limit): the tool reports what's missing
      input = { _unparsed: c.args };
    }
    yield { t: 'tool', id: c.id, name: c.name, input };
  }
  if (usage) {
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
    yield { t: 'usage', input: usage.prompt_tokens ?? 0, cached, output: usage.completion_tokens ?? 0, ...(typeof usage.cost === 'number' ? { cost: usage.cost } : {}) };
  }
  yield { t: 'stop', reason: calls.size ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn' };
}
