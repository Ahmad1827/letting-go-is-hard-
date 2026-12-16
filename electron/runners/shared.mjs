// What every runner needs: the owner's MCP servers (set up once, for Claude
// Code, and shared with the other harnesses so everyone has the same tools),
// pictures as files, and the engine's models and prices.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

export { resolveModel, priceCall } from '../gateway/server.mjs';

/**
 * The MCP servers set up for Claude Code: the user's own (~/.claude.json) and
 * those set up for this folder. Each is { name, command, args, env } or
 * { name, url, headers }.
 */
/** The office's own MCP server (lgih mcp), however it was added. */
export const isOffice = (name, s) => name === 'letting-go' || (/(^|[\\/])lgih(\.cmd|\.mjs)?$/i.test(String(s?.command ?? '')) && (s?.args ?? []).includes('mcp')) || (s?.args ?? []).some((a) => /lgih\.mjs$/i.test(String(a)));

export function mcpServers(cwd) {
  let conf;
  try {
    conf = JSON.parse(readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
  } catch {
    return [];
  }
  const all = { ...(conf.mcpServers ?? {}), ...(conf.projects?.[cwd]?.mcpServers ?? {}) };
  return Object.entries(all)
    // the office's own (lgih mcp): an agent inside it doesn't hand work back to it
    .filter(([name, s]) => !isOffice(name, s))
    .map(([name, s]) => {
      if (s.url) return { name, url: s.url, headers: s.headers ?? {}, transport: s.type === 'sse' ? 'sse' : 'http' };
      if (s.command) return { name, command: s.command, args: s.args ?? [], env: s.env ?? {} };
      return null;
    })
    .filter(Boolean);
}

/** A message's text, with pictures left out. */
export function textOf(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n\n');
}

/** A message's pictures, as { mimeType, data } (base64). */
export function picturesOf(content) {
  if (typeof content === 'string') return [];
  return (content ?? []).filter((c) => c.type === 'image' && c.source?.data).map((c) => ({ mimeType: c.source.media_type ?? 'image/png', data: c.source.data }));
}

/** Pictures written to files (Codex takes local paths), named by their contents so the same one is written once. */
export function pictureFiles(content) {
  const dir = path.join(app.getPath('userData'), 'pictures');
  mkdirSync(dir, { recursive: true });
  return picturesOf(content).map((p) => {
    const ext = p.mimeType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
    const file = path.join(dir, `${createHash('sha1').update(p.data).digest('hex').slice(0, 16)}.${ext}`);
    writeFileSync(file, Buffer.from(p.data, 'base64'));
    return file;
  });
}

/** The latest of the conversation's text, cut to the last few thousand characters. */
export const tail = (text, n = 4000) => (text.length > n ? text.slice(-n) : text);

/**
 * Where an engine on its own login (another account than the one on this
 * computer) keeps it: a folder of the app's for that engine, which the harness
 * uses as its home. '' for the login on this computer.
 */
export function accountHome(eng) {
  if (!eng.ownLogin || eng.auth === 'key' || eng.provider) return '';
  const dir = path.join(app.getPath('userData'), 'accounts', eng.id.replace(/[^\w.-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}
