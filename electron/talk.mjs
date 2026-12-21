// How office agents talk to each other: an MCP server the office runs itself,
// over HTTP on this computer only, that every harness connects to (Claude Code,
// Codex, Antigravity and Gemini CLI all take one). Each agent gets its own
// address, so the office knows who is speaking without asking.
//
// The tools are the office's own (src/agents/real.ts carries them out): send a
// message, ask one colleague and wait for the answer in the same step, answer a
// question, and see who's around. Asking this way costs no extra turn: the
// answer comes back as the tool's result instead of as a new message later.
//
// The Model Context Protocol's streamable HTTP transport, answered as plain
// JSON (no event stream): a POST per message, the reply in its response.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The server's name as the agents see it: their tools show as mcp__office__ask and so on. */
export const SERVER = 'office';

/** The longest an ask waits for an answer before giving the asker their turn back. */
export const ASK_MAX_S = 600;

const TOOLS = [
  {
    name: 'message',
    description:
      'Send a message to a colleague in the office (by name), to "team" (your teammates) or to "everyone". Set fyi when it needs no answer: they get it with their next message instead of being interrupted. Keep it short; don\'t reply to thanks or a plain "ok".',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'A colleague\'s name, "team" or "everyone".' },
        text: { type: 'string' },
        fyi: { type: 'boolean', description: 'Needs no answer.' },
        for_owner: { type: 'boolean', description: 'Passing on what the owner just asked you to get them to do: they do it as the owner\'s request.' },
      },
      required: ['to', 'text'],
    },
  },
  {
    name: 'ask',
    description:
      'Ask one colleague a question and wait for their answer, which this returns. If they are busy and don\'t answer within wait_seconds, it returns without it, and their answer reaches you later as a message: carry on meanwhile.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'A colleague\'s name.' },
        question: { type: 'string' },
        wait_seconds: { type: 'number', description: `How long to wait for the answer. Default 120, at most ${ASK_MAX_S}.` },
      },
      required: ['to', 'question'],
    },
  },
  {
    name: 'answer',
    description: 'Answer a question a colleague asked you with the ask tool (its id is in the question).',
    inputSchema: {
      type: 'object',
      properties: { question_id: { type: 'string' }, text: { type: 'string' } },
      required: ['question_id', 'text'],
    },
  },
  {
    name: 'colleagues',
    description: 'Who else is in the office right now and what each is doing.',
    inputSchema: { type: 'object', properties: {} },
  },
];

/**
 * Starts the server. `call(agentId, tool, args)` carries a tool call out in the
 * office and resolves to the text the agent gets back (or throws, for an error
 * it should see). Returns what the runners need: where each agent connects.
 */
export function startTalk(call) {
  /** Each agent's address: a secret in the path, so only the agent it was given to can speak as them. */
  const byToken = new Map();
  const tokenOf = new Map();
  let port = 0;

  const server = http.createServer((req, res) => {
    const m = /^\/mcp\/([0-9a-f]{32})$/.exec(req.url ?? '');
    const agent = m && byToken.get(m[1]);
    if (!agent) {
      res.writeHead(404).end();
      return;
    }
    // no event stream to open, and nothing to close
    if (req.method === 'GET') return void res.writeHead(405, { Allow: 'POST' }).end();
    if (req.method === 'DELETE') return void res.writeHead(200).end();
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => {
      body += d;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on('end', async () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      // a batch (older clients) gets a batch back
      const list = Array.isArray(msg) ? msg : [msg];
      const out = (await Promise.all(list.map((one) => handle(agent, one)))).filter(Boolean);
      if (!out.length) return void res.writeHead(202).end();
      send(res, 200, Array.isArray(msg) ? out : out[0]);
    });
  });
  // an ask can wait minutes for its answer: no timeout cuts it off
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 60_000;

  function send(res, status, value) {
    const text = JSON.stringify(value);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  }

  async function handle(agent, msg) {
    const { id, method, params } = msg ?? {};
    // a notification (initialized, cancelled): nothing to answer
    if (id === undefined || id === null) return null;
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return ok({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'letting-go-office', version: '1' },
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        // always in the prompt (Claude Code would otherwise hide them behind a tool search, a step before every first use)
        return ok({ tools: TOOLS.map((tool) => ({ ...tool, _meta: { 'anthropic/alwaysLoad': true } })) });
      case 'tools/call': {
        const name = params?.name;
        if (!TOOLS.some((t) => t.name === name)) return { jsonrpc: '2.0', id, error: { code: -32602, message: `No tool called ${name}` } };
        try {
          const text = await call(agent, name, params?.arguments ?? {});
          return ok({ content: [{ type: 'text', text: String(text) }] });
        } catch (e) {
          return ok({ content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  const ready = new Promise((resolve) => {
    server.on('error', () => resolve(false));
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve(true);
    });
  });

  return {
    ready,
    /** Where an agent connects (its own address), or '' if the server didn't start. */
    urlFor(agentId) {
      if (!port) return '';
      let token = tokenOf.get(agentId);
      if (!token) {
        token = randomBytes(16).toString('hex');
        tokenOf.set(agentId, token);
        byToken.set(token, agentId);
      }
      return `http://127.0.0.1:${port}/mcp/${token}`;
    },
    close: () => server.close(),
  };
}
