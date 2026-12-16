// The providers an engine can be set up for, how to list their models, and
// what those models cost.
import { chat } from './chat.mjs';
import { gemini } from './gemini.mjs';
import { responses } from './responses.mjs';
import { getJson } from './upstream.mjs';

/** How to talk to each kind of API. */
export const ADAPTERS = { chat, responses, gemini };

/**
 * The presets "Add engine" offers. `vendor` is the prefix OpenRouter's public
 * price list files the provider's models under, to fill in their prices.
 */
export const PRESETS = {
  openai: {
    name: 'OpenAI',
    kind: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys',
    vendor: 'openai',
    hint: 'GPT models through OpenAI’s Responses API, with their reasoning carried from step to step. Paid by the token.',
  },
  gemini: {
    name: 'Google Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyUrl: 'https://aistudio.google.com/apikey',
    vendor: 'google',
    hint: 'Gemini through Google’s own API. Paid by the token (some models have a free tier, which this doesn’t know about).',
  },
  openrouter: {
    name: 'OpenRouter',
    kind: 'chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    reasoning: 'openrouter',
    hint: 'Hundreds of models from many providers with one key. Each call’s real price comes back with it.',
  },
  deepseek: {
    name: 'DeepSeek',
    kind: 'chat',
    baseUrl: 'https://api.deepseek.com/v1',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    vendor: 'deepseek',
    hint: 'DeepSeek’s own API. Paid by the token.',
  },
  ollama: {
    name: 'Ollama (this computer)',
    kind: 'chat',
    baseUrl: 'http://localhost:11434/v1',
    local: true,
    hint: 'Models running on this computer: free, nothing leaves the machine. Pick one that’s good with tools; small ones struggle with Claude Code’s.',
  },
  custom: {
    name: 'Other (OpenAI-compatible)',
    kind: 'chat',
    baseUrl: '',
    reasoning: 'openai',
    hint: 'Any API that speaks OpenAI’s Chat Completions: LM Studio, vLLM, Groq, xAI, Mistral... Tick "runs on this computer" if it costs nothing.',
  },
};

/**
 * What the settings page offers (no adapters). OpenAI and Gemini aren't offered
 * through the gateway any more: Codex and Gemini CLI run them in their own
 * harnesses, which is what those models are trained for. Engines already set up
 * on them keep working.
 */
const OWN_HARNESS = new Set(['openai', 'gemini']);
export const presetList = () => Object.entries(PRESETS).map(([id, p]) => ({ id, ...p, offered: !OWN_HARNESS.has(id) }));

const bearer = (key) => (key ? { authorization: `Bearer ${key}` } : {});

/** Not for chatting: embeddings, speech, pictures and the like, which OpenAI lists alongside the rest. */
const NOT_CHAT = /embed|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|speech|sora|davinci|babbage|search-api/i;

/**
 * The provider's models: id, a label, and where the provider says them, the
 * context size, output limit and price ($ per million tokens).
 */
export async function listModels(provider, key) {
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (provider.kind === 'gemini') {
    const out = [];
    let page = '';
    do {
      const j = await getJson(`${base}/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, { 'x-goog-api-key': key });
      for (const m of j.models ?? []) {
        if (!(m.supportedGenerationMethods ?? []).includes('generateContent')) continue;
        if (NOT_CHAT.test(m.name)) continue;
        out.push({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name, context: m.inputTokenLimit, maxOut: m.outputTokenLimit });
      }
      page = j.nextPageToken;
    } while (page);
    return out;
  }
  const j = await getJson(`${base}/models`, bearer(key));
  const list = Array.isArray(j) ? j : j.data ?? j.models ?? [];
  return list
    .filter((m) => m.id && !NOT_CHAT.test(m.id))
    .filter((m) => !Array.isArray(m.supported_parameters) || m.supported_parameters.includes('tools'))
    .map((m) => ({
      id: m.id,
      label: m.name || m.id,
      context: m.context_length,
      maxOut: m.top_provider?.max_completion_tokens ?? undefined,
      price: m.pricing ? priceOf(m.pricing) : undefined,
    }));
}

/** OpenRouter's prices ($ per token, as strings) per million tokens. */
function priceOf(p) {
  const per = (x) => (x === undefined || x === null || x === '' ? undefined : Math.round(Number(x) * 1e6 * 10000) / 10000);
  const out = { in: per(p.prompt), out: per(p.completion), cached: per(p.input_cache_read) };
  return Number.isFinite(out.in) && Number.isFinite(out.out) ? out : undefined;
}

let catalog = null;
/**
 * Prices from OpenRouter's public model list, which files each provider's
 * models under its name (openai/..., google/...) at that provider's own price.
 * A public list, read without any key or anything about the owner.
 */
async function prices() {
  if (catalog && Date.now() - catalog.at < 6 * 3_600_000) return catalog.map;
  const j = await getJson('https://openrouter.ai/api/v1/models');
  const map = new Map();
  for (const m of j.data ?? []) if (m.pricing) map.set(m.id, priceOf(m.pricing));
  catalog = { map, at: Date.now() };
  return map;
}

/** Fill in prices the provider didn't give, where the public list has them. */
export async function withPrices(provider, models) {
  if (!provider.vendor || models.every((m) => m.price)) return models;
  let map;
  try {
    map = await prices();
  } catch {
    return models;
  }
  return models.map((m) => {
    if (m.price) return m;
    // "gpt-x-2026-01-01" is filed as "gpt-x" there
    const id = m.id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    const price = map.get(`${provider.vendor}/${m.id}`) ?? map.get(`${provider.vendor}/${id}`);
    return price ? { ...m, price } : m;
  });
}
