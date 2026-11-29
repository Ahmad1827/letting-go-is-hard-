// Hand-offs: a package of work the owner gives an agent (files, a folder,
// links) instead of explaining it all in chat. What was dropped is copied into
// a hand-off folder in the app's data (never into a project), next to a
// MANIFEST.md the agent reads first. Secret files are left out and only named;
// big binaries are referenced where they are instead of copied.
import { app, dialog } from 'electron';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

/** Never copied or read: keys, credentials, .env files and the folders that hold them. */
const SECRET = /(^|[\\/])(\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker)([\\/]|$)|\.credentials|credentials\.json|(^|[\\/])id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$|\.(pem|key|pfx|p12|keystore|jks)$|(^|[\\/])\.env(\.[\w.-]+)?$|(^|[\\/])\.netrc$|(^|[\\/])\.npmrc$|(^|[\\/])\.pypirc$/i;
/** Folders that are generated, not handed over. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache', '.idea', '.vs']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** The brief, in the order it's looked for. */
const BRIEFS = ['HANDOFF.md', 'PROMPT.md', 'BRIEF.md', 'README.md', 'README.txt', 'README'];
/** Binaries bigger than this are referenced, not copied (unless asked). */
const BIG = 8 * 1024 * 1024;
/** More files than this in one drop: the rest are left out and the manifest says so. */
const MAX_FILES = 3000;

const TEXT = /\.(md|txt|py|js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|ini|cfg|html?|css|scss|c|cc|cpp|h|hpp|cs|java|kt|go|rs|rb|php|lua|sh|bat|ps1|sql|csv|tsv|xml|svg|glsl|frag|vert|tpl|cmake|gradle|swift|dart|vue|svelte|env\.example)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|tga|psd|aseprite|ase)$/i;
const AUDIO = /\.(wav|mp3|ogg|flac|m4a)$/i;
const MODEL = /\.(blend|fbx|obj|gltf|glb|dae|stl)$/i;
const FONT = /\.(ttf|otf|woff2?)$/i;

function kindOf(name) {
  if (TEXT.test(name) || /^(Makefile|Dockerfile|LICENSE|README|CMakeLists\.txt)$/i.test(name)) return 'text';
  if (IMAGE.test(name)) return 'image';
  if (AUDIO.test(name)) return 'audio';
  if (MODEL.test(name)) return '3d';
  if (FONT.test(name)) return 'font';
  if (/\.(zip|7z|tar|gz|rar)$/i.test(name)) return 'archive';
  if (/\.pdf$/i.test(name)) return 'pdf';
  return 'binary';
}

const size = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/**
 * Everything under the dropped paths: each file with where it goes in the
 * package, or why it's left out. A single folder's contents go at the top of
 * the package; anything else goes in under its own name.
 */
async function scan(paths) {
  const entries = [];
  const skipped = [];
  let tooMany = 0;
  const single = paths.length === 1 && (await fs.stat(paths[0]).catch(() => null))?.isDirectory();
  const walk = async (abs, rel) => {
    const st = await fs.lstat(abs).catch(() => null);
    if (!st || st.isSymbolicLink()) return;
    const name = path.basename(abs);
    if (SECRET.test(rel) || SECRET.test(name)) return void skipped.push(rel);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) return;
      const list = await fs.readdir(abs).catch(() => []);
      for (const child of list.sort()) await walk(path.join(abs, child), rel ? `${rel}/${child}` : child);
      return;
    }
    if (!st.isFile() || SKIP_FILES.has(name)) return;
    if (entries.length >= MAX_FILES) return void tooMany++;
    entries.push({ abs, rel, bytes: st.size, kind: kindOf(name) });
  };
  for (const p of paths) await walk(p, single ? '' : path.basename(p));
  const brief = BRIEFS.map((b) => entries.find((e) => e.rel.toLowerCase() === b.toLowerCase())).find(Boolean)
    // a single dropped file with a brief's name, or one level down in a single dropped folder
    ?? BRIEFS.map((b) => entries.find((e) => path.basename(e.rel).toLowerCase() === b.toLowerCase() && e.rel.split('/').length <= 2)).find(Boolean);
  const name = paths.length === 1 ? path.basename(paths[0]) : `${path.basename(paths[0])} and ${paths.length - 1} more`;
  return { name, entries, skipped, tooMany, brief: brief?.rel ?? null };
}

/** HANDOFF.md from the "Make a hand-off" form. */
function briefText(name, b) {
  const part = (title, text) => (text?.trim() ? `## ${title}\n\n${text.trim()}\n\n` : '');
  return `# Hand-off: ${name}\n\n${part('Goal', b.goal)}${part("Decisions already made (don't redesign these)", b.decisions)}${part('Files that matter', b.files)}${part('Files to ignore', b.ignore)}${part('Done when', b.done)}`.trimEnd() + '\n';
}

const root = () => path.join(app.getPath('userData'), 'handoffs');

async function create({ paths = [], links = [], message = '', project = null, brief = null, copyBig = false }) {
  const id = `h${Date.now().toString(36)}`;
  const dir = path.join(root(), id);
  const pkg = path.join(dir, 'package');
  await fs.mkdir(pkg, { recursive: true });
  const found = paths.length ? await scan(paths) : { name: links[0] ?? 'links', entries: [], skipped: [], tooMany: 0, brief: null };
  const rows = [];
  const linked = [];
  for (const e of found.entries) {
    // big pictures, models and archives stay where they are; text is always copied
    if (!copyBig && e.bytes > BIG && e.kind !== 'text') {
      linked.push(e);
      continue;
    }
    const to = path.join(pkg, ...e.rel.split('/'));
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(e.abs, to);
    rows.push(e);
  }
  let briefFile = found.brief;
  if (brief && !found.entries.some((e) => e.rel.toLowerCase() === 'handoff.md')) {
    await fs.writeFile(path.join(pkg, 'HANDOFF.md'), briefText(found.name, brief));
    briefFile = 'HANDOFF.md';
    rows.unshift({ rel: 'HANDOFF.md', bytes: 0, kind: 'text' });
  }
  const at = Date.now();
  const handoff = {
    id, dir, name: found.name, brief: briefFile, files: rows.length, linked: linked.length,
    skipped: found.skipped, links, message, project: project || null, at,
  };
  const md = [
    `# Hand-off: ${found.name}`,
    '',
    `- Handed over: ${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC`,
    `- Target project: ${project || 'not named: work it out from the brief and the message (ask if unclear)'}`,
    `- Brief: ${briefFile ? `package/${briefFile} (read this first)` : 'none (no HANDOFF.md, PROMPT.md or README)'}`,
    ...(paths.length ? [`- Handed over from: ${paths.join(', ')}`] : []),
    '',
    '## Message',
    '',
    message.trim() || '(none)',
    '',
    ...(links.length ? ['## Links', '', ...links.map((l) => `- ${l} (a claude.ai artifact: read it with the Artifact tool, action "read")`), ''] : []),
    `## Files (${rows.length}, under package/)`,
    '',
    '| file | size | type |',
    '|---|---|---|',
    ...rows.map((e) => `| ${e.rel} | ${e.bytes ? size(e.bytes) : '-'} | ${e.kind} |`),
    '',
    ...(linked.length ? ['## Big files, left where they are (not copied)', '', ...linked.map((e) => `- ${e.rel} (${size(e.bytes)}, ${e.kind}): ${e.abs}`), ''] : []),
    ...(found.skipped.length ? ['## Secret files left out (never copied; do not read them)', '', ...found.skipped.map((s) => `- ${s}`), ''] : []),
    ...(found.tooMany ? [`(${found.tooMany} more files left out: the drop had more than ${MAX_FILES}.)`, ''] : []),
  ].join('\n');
  await fs.writeFile(path.join(dir, 'MANIFEST.md'), md);
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ...handoff, entries: rows.map(({ rel, bytes, kind }) => ({ rel, bytes, kind })), linkedFiles: linked.map(({ rel, bytes, kind, abs }) => ({ rel, bytes, kind, path: abs })) }, null, 2));
  return handoff;
}

export function setupHandoff(ipcMain, getWin) {
  /** What a drop holds, before it's handed over: shown on the package in the message box. */
  ipcMain.handle('handoff:inspect', async (_e, paths) => {
    try {
      const found = await scan(paths);
      return {
        ok: true, name: found.name, files: found.entries.length, bytes: found.entries.reduce((n, e) => n + e.bytes, 0),
        brief: found.brief, skipped: found.skipped, big: found.entries.filter((e) => e.bytes > BIG && e.kind !== 'text').length, tooMany: found.tooMany,
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('handoff:create', async (_e, req) => {
    try {
      return { ok: true, handoff: await create(req) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  /** "Make a hand-off" from the help: pick a folder to write HANDOFF.md into. */
  ipcMain.handle('handoff:pick-folder', async () => {
    const res = await dialog.showOpenDialog(getWin(), { title: 'Folder to hand over', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const folder = res.filePaths[0];
    return { folder, has: existsSync(path.join(folder, 'HANDOFF.md')) };
  });
  ipcMain.handle('handoff:write-brief', async (_e, folder, brief) => {
    const file = path.join(folder, 'HANDOFF.md');
    if (existsSync(file)) return { ok: false, error: 'That folder already has a HANDOFF.md.' };
    try {
      await fs.writeFile(file, briefText(path.basename(folder), brief));
      return { ok: true, file };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}
