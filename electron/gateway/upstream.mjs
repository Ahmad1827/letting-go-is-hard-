// Talking to a provider: one place for the request, its errors and timeouts.

/** A provider said no: its HTTP status and what it said, for the error Claude Code gets. */
export class UpstreamError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** The useful part of a provider's error body (OpenAI, Gemini and most others nest it under error.message). */
function reason(text) {
  try {
    const j = JSON.parse(text);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    return (typeof e === 'string' ? e : e?.message) || j.message || text;
  } catch {
    return text;
  }
}

/** POST JSON and hand back the response; anything but 2xx becomes an UpstreamError. */
export async function post(url, headers, body, signal) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new UpstreamError(502, `Couldn't reach ${new URL(url).host}: ${e.cause?.code ?? e.message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new UpstreamError(res.status, reason(text).slice(0, 1000) || `HTTP ${res.status}`, res.headers.get('retry-after') ?? undefined);
  }
  return res;
}

/** GET JSON, for model lists. */
export async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(res.status, reason(text).slice(0, 500) || `HTTP ${res.status}`);
  return JSON.parse(text);
}
