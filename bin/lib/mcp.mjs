// `lgih mcp`: the office as an MCP server, so an agent in your own terminal
// (Claude Code, Codex, Antigravity...) can hand work to your office's agents and
// see how it went. Four small tools, to keep what they cost in context low.
// Deciding stays with you: there's no tool to approve what an office agent asks.
//
// Agents working inside the office never get these tools (the app tells them
// apart by LETTING_GO_AGENT), so the office can't end up talking to itself.
//
// The Model Context Protocol over stdio: one JSON-RPC message per line.
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Said } from './client.mjs';
import { reach } from './start.mjs';
import { statusTable, termLine } from './render.mjs';
import { lastWords, startWait } from './wait.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'office_status',
    description: 'Who works in the Letting Go Is Hard office, what each is doing, their teams, and what is waiting for the owner.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'office_delegate',
    description:
      'Give a job or a message to an office agent or team (they work on their own, on their own branch; the owner approves what needs approving). Without "to", it goes to whoever is free, or someone new.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The job or message.' },
        to: { type: 'string', description: 'An agent or team name. Optional.' },
        new_agent: { type: 'boolean', description: 'Hire someone new for it.' },
        project: { type: 'string', description: 'Absolute path of the project it is about. Defaults to the current project.' },
        wait: { type: 'boolean', description: 'Wait until it is done (or needs the owner) and return what they said.' },
        timeout_minutes: { type: 'number', description: 'How long to wait. Default 20.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'office_log',
    description: "An office agent's recent terminal: what they were told, did and said.",
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string' }, lines: { type: 'number', description: 'Default 40.' } },
      required: ['agent'],
    },
  },
  {
    name: 'office_wait',
    description: 'Wait until an agent (or everyone on a team) is free again, or needs the owner; returns what they said.',
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string', description: 'An agent or team name.' }, timeout_minutes: { type: 'number', description: 'Default 20.' } },
      required: ['agent'],
    },
  },
];

/** The project the client is working in, when it looks like one. */
function here() {
  const cwd = process.cwd();
  return existsSync(path.join(cwd, '.git')) ? cwd : undefined;
}

/** A job's outcome in words. */
function outcome(name, done) {
  const said = lastWords(done.lines);
  const words = said.map((x) => `${x.agent}: ${x.text}`).join('\n\n');
  switch (done.state) {
    case 'done':
      return `${name} is done.${words ? `\n\n${words}` : ''}`;
    case 'needs-you': {
      const asks = done.needs.approvals.map((p) => `${p.name} is waiting for the owner's OK: ${p.ask?.kind === 'question' ? p.ask.questions.map((q) => q.question).join(' ') : p.detail}`);
      if (done.needs.pitch) asks.push(`${done.needs.pitch.name} is pitching "${done.needs.pitch.idea.title}" and waits for the owner to approve it.`);
      return `${name} needs the owner before going on (they decide in the app or with lgih):\n${asks.join('\n')}${words ? `\n\nSo far:\n${words}` : ''}`;
    }
    case 'still-working':
      return `${name} is still working. office_wait waits again; office_log shows the progress.${words ? `\n\nSo far:\n${words}` : ''}`;
    default:
      return `${name} isn't in the office any more.`;
  }
}

/** Whose work a name means: one agent, or everyone on a team. */
function idsOf(s, name) {
  const key = String(name).toLowerCase();
  const team = s.teams.find((t) => t.id === key || t.name.toLowerCase() === key);
  if (team) return { ids: s.agents.filter((a) => a.team === team.name).map((a) => a.id), name: `The team ${team.name}` };
  const a = s.agents.find((x) => x.id === key || x.name.toLowerCase() === key) ?? s.agents.find((x) => x.name.toLowerCase().startsWith(key));
  return a ? { ids: [a.id], name: a.name } : { ids: [], name: String(name) };
}

async function callTool(name, args) {
  if (process.env.LETTING_GO_AGENT) throw new Said('Agents inside the office can’t hand work to it.');
  // not running: start it in the background (unless LETTING_GO_NO_START is set)
  const office = await reach();
  try {
    const s = await office.call('status');
    switch (name) {
      case 'office_status':
        return statusTable(s);
      case 'office_log': {
        const r = await office.call('log', { agent: args.agent, lines: args.lines ?? 40 });
        return [`${r.name} (${r.status.doing}${r.status.project ? `, ${r.status.project}` : ''})`, ...r.term.map((e) => termLine(e, { full: true, indent: '  ' }))].join('\n');
      }
      case 'office_wait': {
        const { ids, name: who } = idsOf(s, args.agent);
        if (!ids.length) throw new Said(`Nobody called “${args.agent}” works here.`);
        const after = Object.fromEntries(s.agents.map((a) => [a.id, a.lastLine]));
        // from now on: what they do next (an agent that's already free is done once it gets going and stops again)
        const w = await startWait(office, ids, { after, timeoutMs: (Number(args.timeout_minutes) || 20) * 60_000 });
        return outcome(who, await w.result);
      }
      case 'office_delegate': {
        const text = String(args.text ?? '').trim();
        if (!text) throw new Said('text is empty.');
        const project = args.project || here();
        let to = args.to;
        if (args.new_agent || (!to && !s.agents.length)) to = (await office.call('hire', {})).agent;
        if (!to) {
          const free = s.agents.find((a) => a.phase === 'idle') ?? s.agents.find((a) => a.phase === 'break' || a.phase === 'standby');
          to = free ? free.id : (await office.call('hire', {})).agent;
        }
        const now = await office.call('status');
        const { ids, name: who } = idsOf(now, to);
        if (!args.wait) {
          const r = await office.call('say', { to, text, project });
          return `${r.team ? `The team ${r.to}` : r.to} has it${project ? ` (about ${project})` : ''}. office_wait waits for it; office_log shows progress.`;
        }
        const after = Object.fromEntries(now.agents.map((a) => [a.id, a.lastLine]));
        const w = await startWait(office, ids, { after, timeoutMs: (Number(args.timeout_minutes) || 20) * 60_000 });
        await office.call('say', { to, text, project });
        return outcome(who, await w.result);
      }
      default:
        throw new Said(`No tool ${name}.`);
    }
  } finally {
    office.close();
  }
}

export function serveMcp(version) {
  // plain text for another program
  process.env.NO_COLOR = '1';
  const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params } = msg;
    // notifications get no answer
    if (id === undefined || id === null) return;
    try {
      switch (method) {
        case 'initialize': {
          const asked = params?.protocolVersion;
          return send({
            id,
            result: {
              protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1],
              capabilities: { tools: {} },
              serverInfo: { name: 'letting-go', title: 'Letting Go Is Hard', version },
              instructions:
                'The Letting Go Is Hard office: AI agents (Claude Code, Codex, Antigravity) working on the owner’s projects. Delegate whole jobs to them with office_delegate and check back with office_wait or office_log; approvals stay with the owner.',
            },
          });
        }
        case 'ping':
          return send({ id, result: {} });
        case 'tools/list':
          // agents inside the office don't get to drive it
          return send({ id, result: { tools: process.env.LETTING_GO_AGENT ? [] : TOOLS } });
        case 'tools/call':
          try {
            const text = await callTool(params?.name, params?.arguments ?? {});
            return send({ id, result: { content: [{ type: 'text', text }] } });
          } catch (e) {
            return send({ id, result: { content: [{ type: 'text', text: e instanceof Said ? e.message : String(e?.message ?? e) }], isError: true } });
          }
        default:
          return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (e) {
      send({ id, error: { code: -32603, message: String(e?.message ?? e) } });
    }
  });
  rl.on('close', () => process.exit(0));
}
