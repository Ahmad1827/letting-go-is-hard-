// Google's own Gemini API (generateContent). Its OpenAI-compatible endpoint
// is still in beta and loses the thought signatures Gemini 3 and later insist
// on getting back with every tool call, so this speaks Gemini's own API.
import { randomBytes } from 'node:crypto';
import { resultParts, sse, toolNames } from './anthropic.mjs';
import { post, UpstreamError } from './upstream.mjs';

const sigKey = (id) => `g:${id}`;
/**
 * Google's documented stand-in for a signature that was lost (a conversation
 * begun on another model, or kept from before the gateway remembered them).
 */
const NO_SIGNATURE = 'skip_thought_signature_validator';

/** A picture as Gemini takes it: inline bytes, or a file it can fetch. */
function picture(img) {
  if (img.source?.type === 'url') return { fileData: { fileUri: img.source.url, mimeType: img.source.media_type ?? 'image/png' } };
  return { inlineData: { mimeType: img.source?.media_type ?? 'image/png', data: img.source?.data ?? '' } };
}

/** Claude Code's messages as Gemini contents, signatures put back where they came from. */
export function toContents(req, memory) {
  const names = toolNames(req.messages);
  const contents = [];
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of req.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
    if (m.role === 'assistant') {
      const parts = [];
      let first = true;
      for (const b of blocks) {
        if (b.type === 'text' && b.text) parts.push({ text: b.text });
        if (b.type !== 'tool_use') continue;
        const part = { functionCall: { name: b.name, args: b.input ?? {}, id: b.id } };
        // only a step's first call carries one; without it Gemini 3 and later refuse the request
        if (first) part.thoughtSignature = memory?.get(sigKey(b.id)) ?? NO_SIGNATURE;
        first = false;
        parts.push(part);
      }
      push('model', parts);
      continue;
    }
    const answers = [];
    const rest = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const r = resultParts(b);
        answers.push({ functionResponse: { id: b.tool_use_id, name: names.get(b.tool_use_id) ?? 'tool', response: r.error ? { error: r.text } : { output: r.text } } });
        rest.push(...r.images.map(picture));
      } else if (b.type === 'text' && b.text) rest.push({ text: b.text });
      else if (b.type === 'image') rest.push(picture(b));
      else if (b.type === 'document' && b.source?.type === 'base64') rest.push({ inlineData: { mimeType: b.source.media_type ?? 'application/pdf', data: b.source.data } });
    }
    // every answer to a step's calls comes before anything else in the turn
    push('user', [...answers, ...rest]);
  }
  return contents;
}

/**
 * How hard to think. Gemini 2.5 takes a token budget, later models a level
 * (and can't stop thinking altogether, so "none" becomes the lowest level).
 */
function thinking(model, effort) {
  if (!effort) return undefined;
  if (/gemini-2\./.test(model)) {
    const budget = { none: 0, low: 1024, medium: 8192, high: 24_576, max: 24_576 }[effort];
    return budget === undefined ? undefined : { thinkingBudget: budget };
  }
  const level = { none: 'low', low: 'low', medium: 'medium', high: 'high', max: 'high' }[effort];
  return level ? { thinkingLevel: level } : undefined;
}

export function geminiBody(req, model, memory, { think = true } = {}) {
  const body = { contents: toContents(req, memory) };
  if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
  const tools = [];
  if (req.tools.length) tools.push({ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) });
  // Claude Code's web search is a tool Anthropic runs; Gemini has Google Search instead
  if (req.server.some((t) => /^web_search/.test(t.type ?? ''))) tools.push({ googleSearch: {} });
  if (tools.length) body.tools = tools;
  if (req.tools.length && req.toolChoice !== 'auto') {
    body.toolConfig = {
      functionCallingConfig: typeof req.toolChoice === 'object' ? { mode: 'ANY', allowedFunctionNames: [req.toolChoice.name] } : { mode: req.toolChoice === 'required' ? 'ANY' : 'NONE' },
    };
  }
  const config = {};
  const t = think && thinking(model, req.effort);
  if (t) config.thinkingConfig = t;
  if (typeof req.temperature === 'number') config.temperature = req.temperature;
  if (req.stop?.length) config.stopSequences = req.stop.slice(0, 5);
  if (Object.keys(config).length) body.generationConfig = config;
  return body;
}

/** Sources Google Search grounded the reply on. */
function sources(meta) {
  const list = (meta?.groundingChunks ?? []).map((c) => c.web).filter((w) => w?.uri);
  return list.map((w) => `- [${w.title || w.uri}](${w.uri})`).join('\n');
}

export async function* gemini(req, ctx) {
  const url = `${ctx.provider.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(ctx.model)}:streamGenerateContent?alt=sse`;
  const headers = { 'x-goog-api-key': ctx.key, ...(ctx.provider.headers ?? {}) };
  let res;
  try {
    res = await post(url, headers, geminiBody(req, ctx.model, ctx.memory), ctx.signal);
  } catch (e) {
    // a model that doesn't take that thinking setting: ask again with its own
    if (!(e instanceof UpstreamError) || e.status !== 400 || !/think/i.test(e.message)) throw e;
    res = await post(url, headers, geminiBody(req, ctx.model, ctx.memory, { think: false }), ctx.signal);
  }
  let calls = 0;
  let finish = null;
  let usage = null;
  let grounding = null;
  for await (const chunk of sse(res)) {
    if (chunk.error) throw new UpstreamError(Number(chunk.error.code) || 502, chunk.error.message ?? 'Gemini stopped with an error');
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
    const cand = chunk.candidates?.[0];
    if (!cand) {
      if (chunk.promptFeedback?.blockReason) yield { t: 'text', text: `(Gemini refused the request: ${chunk.promptFeedback.blockReason})` };
      continue;
    }
    if (cand.groundingMetadata) grounding = cand.groundingMetadata;
    for (const part of cand.content?.parts ?? []) {
      // its thoughts are its own; only what it says and does goes back
      if (part.thought) continue;
      if (part.functionCall) {
        const id = part.functionCall.id || `toolu_${randomBytes(12).toString('hex')}`;
        if (part.thoughtSignature) ctx.memory?.set(sigKey(id), part.thoughtSignature);
        calls++;
        yield { t: 'tool', id, name: part.functionCall.name, input: part.functionCall.args ?? {} };
      } else if (typeof part.text === 'string' && part.text) yield { t: 'text', text: part.text };
    }
    if (cand.finishReason) finish = cand.finishReason;
  }
  const list = sources(grounding);
  if (list) yield { t: 'text', text: `\n\nSources:\n${list}` };
  // a stop for any reason but finishing or the length limit says why, so it isn't a silent empty reply
  if (finish && !['STOP', 'MAX_TOKENS', 'FINISH_REASON_UNSPECIFIED'].includes(finish)) yield { t: 'text', text: `\n\n(Gemini stopped: ${finish.toLowerCase().replace(/_/g, ' ')})` };
  if (usage) {
    yield {
      t: 'usage',
      input: usage.promptTokenCount ?? 0,
      cached: usage.cachedContentTokenCount ?? 0,
      // thinking is billed as output
      output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    };
  }
  yield { t: 'stop', reason: calls ? 'tool_use' : finish === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn' };
}
