import { bus } from '../bus';
import type { Handoff, HandoffBrief, Picture, ProjectInfo } from '../agents/types';

/** Pictures bigger than this on their long side are scaled down before sending. */
const MAX_SIDE = 1568;

/** What the preload script exposes for pictures (see electron/preload.cjs). */
interface PictureBridge {
  clipboard(): Promise<Uint8Array | null>;
  fetch(url: string): Promise<{ type: string; bytes: Uint8Array } | null>;
}
const bridge = () => (window as { office?: { pictures?: PictureBridge } }).office?.pictures;

/** What a dropped package holds, as the app scanned it. */
interface Inspect { ok: boolean; error?: string; name: string; files: number; bytes: number; brief: string | null; skipped: string[]; big: number; tooMany: number }
/** What the preload script exposes for hand-offs (see electron/handoff.mjs). */
interface HandoffBridge {
  pathOf(file: File): string;
  inspect(paths: string[]): Promise<Inspect>;
  create(req: { paths: string[]; links: string[]; message: string; project: string | null; brief: HandoffBrief | null }): Promise<{ ok: boolean; error?: string; handoff?: Handoff }>;
  pickFolder(): Promise<{ folder: string; has: boolean } | null>;
  writeBrief(folder: string, brief: HandoffBrief): Promise<{ ok: boolean; error?: string; file?: string }>;
}
export const handoffBridge = () => (window as { office?: { handoff?: HandoffBridge } }).office?.handoff;

/** A claude.ai artifact link: pasted or dropped, it's handed over like a package. */
const ARTIFACT = /https?:\/\/(?:www\.)?claude\.ai\/(?:code\/)?artifacts?\/[\w-]+[^\s)>"'\]]*/g;
export const artifactLinks = (text: string) => [...new Set(text.match(ARTIFACT) ?? [])];

let projects: ProjectInfo[] = [];
bus.on('projects', (list: ProjectInfo[]) => (projects = list));
/** The project the owner's words name, if one of the projects is named (the longest match wins). */
function namedProject(text: string) {
  const words = text.toLowerCase();
  const named = projects.filter((p) => new RegExp(`(^|[^\\w-])${p.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(words));
  return named.sort((a, b) => b.name.length - a.name.length)[0]?.name ?? null;
}

/**
 * The panels a picture can be dropped anywhere on, widest first: dropping on a
 * terminal's log, the inspector or a popup goes to the message box inside it.
 */
const ZONES = ['.term-win', '#chalk-chat', '#inspect', '.modal', '#pitch', 'form'];

/** Read an image file into a base64 picture, scaled down if it's huge. */
async function load(file: Blob): Promise<Picture & { url: string }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const mediaType = file.type === 'image/png' && scale === 1 && file.size < 3_000_000 ? 'image/png' : 'image/jpeg';
  const url = canvas.toDataURL(mediaType, 0.9);
  return { mediaType, data: url.slice(url.indexOf(',') + 1), url };
}

const isImage = (f: File) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name);

/** Every image file on a clipboard or in a drop: items catch screenshots that `files` can miss. */
function imageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out = [...data.files].filter(isImage);
  for (const item of data.items ?? []) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f && isImage(f) && !out.some((o) => o.name === f.name && o.size === f.size)) out.push(f);
  }
  return out;
}

/** An image dragged from a web page comes as a link (or the page's HTML), not a file. */
function droppedLink(data: DataTransfer): string | null {
  const html = data.getData('text/html');
  const src = html && new DOMParser().parseFromString(html, 'text/html').querySelector('img')?.getAttribute('src');
  const uri = data.getData('text/uri-list').split('\n').find((l) => l && !l.startsWith('#'))?.trim();
  return src || uri || null;
}

async function fromLink(url: string): Promise<Blob | null> {
  if (url.startsWith('data:image/') || url.startsWith('blob:')) {
    return fetch(url).then((r) => r.blob()).catch(() => null);
  }
  const got = await bridge()?.fetch(url).catch(() => null);
  return got ? new Blob([got.bytes as BlobPart], { type: got.type }) : null;
}

/** The screenshot on the system clipboard, read by the app when the page can't see it. */
async function fromClipboard(): Promise<Blob | null> {
  const png = await bridge()?.clipboard().catch(() => null);
  return png ? new Blob([png as BlobPart], { type: 'image/png' }) : null;
}

interface Field {
  field: HTMLElement;
  add(files: Blob[]): Promise<void>;
  /** Files or folders dropped: they go over as a package. */
  addPackage(paths: string[]): void;
  /** A link dropped (a claude.ai artifact): it goes over as a package. */
  addLink(url: string): void;
}
const fields = new Set<Field>();
/** The message box last typed in, which a Ctrl+V outside any text box goes to. */
let active: Field | null = null;

const shown = (f: Field) => f.field.isConnected && f.field.getClientRects().length > 0;
const editable = (t: EventTarget | null) =>
  t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');

/** The message box a drop or paste at `target` belongs to, if any. */
function fieldFor(target: EventTarget | null): Field | null {
  // closed terminals and rebuilt panels are gone for good
  for (const f of fields) if (!f.field.isConnected) fields.delete(f);
  if (active && !active.field.isConnected) active = null;
  if (!(target instanceof Node)) return null;
  const live = [...fields].filter(shown);
  const own = live.find((f) => f.field === target || f.field.contains(target));
  if (own) return own;
  for (const sel of ZONES) {
    const zone = target instanceof Element ? target.closest(sel) : target.parentElement?.closest(sel);
    const inside = zone && live.filter((f) => zone.contains(f.field));
    if (inside?.length) return inside.includes(active!) ? active : inside[inside.length - 1];
  }
  return null;
}

/**
 * Where every dropped file and folder is on disk, when the drop is a package:
 * a folder, or any file that isn't a picture. Pictures alone stay pictures.
 */
function packagePaths(data: DataTransfer): string[] {
  const b = handoffBridge();
  if (!b) return [];
  let pkg = false;
  const paths: string[] = [];
  for (const item of data.items ?? []) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory || !isImage(file)) pkg = true;
    try {
      const p = b.pathOf(file);
      if (p) paths.push(p);
    } catch {
      // not a file on disk (dragged out of a browser)
    }
  }
  return pkg ? paths : [];
}

/** The scene's answer to "who is at this point on the screen?", for drops on the office. */
let officeDrop: ((x: number, y: number) => string | null) | null = null;
export function onOfficeDrop(find: (x: number, y: number) => string | null) {
  officeDrop = find;
  // a drop on the office works before any message box has been opened
  wire();
}
/** Elements marked data-drop-to="a:<agent>" or "t:<team>" (the terminal view's side list): where their message box opens. */
let dropTo: ((key: string) => HTMLElement | null) | null = null;
export function onDropTo(open: (key: string) => HTMLElement | null) {
  dropTo = open;
  wire();
}
function onMarked(target: EventTarget | null): Field | null {
  const key = target instanceof Element ? target.closest<HTMLElement>('[data-drop-to]')?.dataset.dropTo : undefined;
  const box = key && dropTo?.(key);
  if (!box) return null;
  for (const f of fields) if (!f.field.isConnected) fields.delete(f);
  return [...fields].reverse().find((f) => box.contains(f.field)) ?? null;
}

/** A drop on someone in the office: select them, and it goes in their panel's message box. */
function onSomeone(x: number, y: number): Field | null {
  const id = officeDrop?.(x, y);
  if (!id) return null;
  bus.emit('select', id);
  for (const f of fields) if (!f.field.isConnected) fields.delete(f);
  return [...fields].find((f) => f.field.closest('#inspect')) ?? null;
}

let wired = false;
/** One listener for the whole page, so a picture lands wherever it makes sense. */
function wire() {
  if (wired) return;
  wired = true;
  let pending: number | undefined;

  document.addEventListener('paste', (e) => {
    clearTimeout(pending);
    // a box that doesn't take pictures (a settings field, say) keeps its normal paste
    const f = fieldFor(e.target) ?? (!editable(e.target) && active && shown(active) ? active : null);
    if (!f) return;
    const images = imageFiles(e.clipboardData);
    if (images.length) {
      e.preventDefault();
      void f.add(images);
    } else if (!e.clipboardData?.types.includes('text/plain')) {
      // nothing the page can read (a screenshot tool, a picture copied from another app): ask the app
      void fromClipboard().then((b) => b && f.add([b]));
    }
  });

  // Ctrl+V with the office (not a text box) focused may never fire a paste event
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'v' || editable(e.target)) return;
    const f = active && shown(active) ? active : [...fields].find(shown);
    if (!f) return;
    clearTimeout(pending);
    pending = window.setTimeout(() => void fromClipboard().then((b) => b && f.add([b])), 60);
  });

  let lit: Element | null = null;
  const light = (zone: Element | null) => {
    if (zone === lit) return;
    lit?.classList.remove('drop-here');
    zone?.classList.add('drop-here');
    lit = zone;
  };
  const carriesPicture = (d: DataTransfer | null) => !!d && ['Files', 'text/uri-list', 'text/html'].some((t) => d.types.includes(t));

  document.addEventListener('dragover', (e) => {
    if (!carriesPicture(e.dataTransfer)) return;
    // never let a dropped file open in the window
    e.preventDefault();
    const f = fieldFor(e.target);
    const marked = !f && e.target instanceof Element && !!e.target.closest('[data-drop-to]');
    const someone = marked || (!f && officeDrop && e.target instanceof HTMLCanvasElement ? officeDrop(e.clientX, e.clientY) : null);
    e.dataTransfer!.dropEffect = f || someone ? 'copy' : 'none';
    light(f ? (ZONES.map((s) => f.field.closest(s)).find((z) => z && z.contains(e.target as Node)) ?? f.field) : null);
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) light(null);
  });
  document.addEventListener('drop', (e) => {
    light(null);
    if (!carriesPicture(e.dataTransfer)) return;
    e.preventDefault();
    // on someone (or their desk) in the office: their panel opens with it in the message box
    const f = fieldFor(e.target) ?? onMarked(e.target) ?? (e.target instanceof HTMLCanvasElement ? onSomeone(e.clientX, e.clientY) : null);
    if (!f) return;
    // folders, or files that aren't pictures: a package to hand over
    const paths = packagePaths(e.dataTransfer!);
    if (paths.length) return void f.addPackage(paths);
    const images = imageFiles(e.dataTransfer);
    if (images.length) return void f.add(images);
    const link = droppedLink(e.dataTransfer!);
    if (link && artifactLinks(link).length) f.addLink(artifactLinks(link)[0]);
    else if (link) void fromLink(link).then((b) => b && f.add([b]));
  });
}

/**
 * Lets the user paste (Ctrl+V) or drop pictures for a text field: a screenshot,
 * a copied image, image files, or a picture dragged from a browser. Shows them
 * as thumbnails in `strip`; `take()` hands them over and clears the strip.
 */
export function acceptPictures(field: HTMLElement) {
  wire();
  const strip = document.createElement('div');
  strip.className = 'pictures';
  let pictures: (Picture & { url: string })[] = [];
  /** A package waiting to be handed over with the message. */
  let pkg: { paths: string[]; links: string[]; info: Inspect | null; brief: HandoffBrief | null; error?: string; writing?: boolean } | null = null;

  const render = () => {
    strip.replaceChildren(
      ...(pkg ? [parcelChip()] : []),
      ...pictures.map((p, i) => {
        const box = document.createElement('span');
        box.className = 'thumb';
        const img = document.createElement('img');
        img.src = p.url;
        const x = document.createElement('button');
        x.type = 'button';
        x.textContent = '×';
        x.title = 'Remove';
        x.onclick = () => {
          pictures.splice(i, 1);
          render();
        };
        box.append(img, x);
        return box;
      }),
    );
  };

  /** The package, as a chip above the message box: what's in it, and a way to add a brief or take it out. */
  const parcelChip = () => {
    const p = pkg!;
    const chip = document.createElement('div');
    chip.className = 'parcel';
    const icon = document.createElement('span');
    icon.className = 'parcel-icon';
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'parcel-text';
    const name = document.createElement('b');
    const bits: string[] = [];
    if (p.paths.length) {
      const i = p.info;
      name.textContent = i?.name ?? p.paths[0].split(/[\\/]/).pop() ?? 'package';
      if (!i) bits.push('looking inside...');
      else if (!i.ok) bits.push(i.error ?? "couldn't read it");
      else {
        bits.push(`${i.files} file${i.files === 1 ? '' : 's'}`);
        bits.push(p.brief ? 'brief: HANDOFF.md (new)' : i.brief ? `brief: ${i.brief}` : 'no brief');
        if (i.big) bits.push(`${i.big} big file${i.big === 1 ? '' : 's'} linked, not copied`);
        if (i.skipped.length) bits.push(`${i.skipped.length} secret file${i.skipped.length === 1 ? '' : 's'} left out (${i.skipped.slice(0, 3).join(', ')}${i.skipped.length > 3 ? '...' : ''})`);
      }
    } else name.textContent = 'claude.ai artifact';
    if (p.links.length) bits.push(p.links.length === 1 && !p.paths.length ? p.links[0] : `${p.links.length} link${p.links.length === 1 ? '' : 's'}`);
    text.append(name, ` · ${bits.join(' · ')}`);
    if (p.error) {
      const err = document.createElement('span');
      err.className = 'parcel-error';
      err.textContent = ` · ${p.error}`;
      text.append(err);
    }
    chip.title = 'A package to hand over: it goes to the mail room, and they read it and bring you a plan before building anything.';
    chip.append(icon, text);
    if (p.paths.length && p.info?.ok && !p.info.brief && !p.brief) {
      const make = document.createElement('button');
      make.type = 'button';
      make.className = 'parcel-make';
      make.textContent = 'Make a hand-off';
      make.title = 'No HANDOFF.md, PROMPT.md or README in it: write a short brief (goal, decisions, done when) to go with it';
      make.onclick = () => {
        p.writing = !p.writing;
        render();
      };
      chip.append(make);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.title = 'Take the package out';
    x.onclick = () => {
      pkg = null;
      render();
    };
    chip.append(x);
    if (!p.writing) return chip;
    const box = document.createElement('div');
    box.className = 'parcel-wrap';
    box.append(chip, briefForm((b) => {
      p.brief = b;
      p.writing = false;
      render();
    }, () => {
      p.writing = false;
      render();
    }));
    return box;
  };

  const entry: Field = {
    field,
    addPackage(paths) {
      const known = pkg?.paths ?? [];
      const next = [...known, ...paths.filter((p) => !known.includes(p))];
      pkg = { paths: next, links: pkg?.links ?? [], info: null, brief: pkg?.brief ?? null };
      const mine = pkg;
      render();
      active = entry;
      field.focus();
      void handoffBridge()?.inspect(next).then((info) => {
        if (pkg !== mine) return;
        mine.info = info;
        render();
      });
    },
    addLink(url) {
      pkg = pkg ?? { paths: [], links: [], info: null, brief: null };
      if (!pkg.links.includes(url)) pkg.links.push(url);
      render();
      active = entry;
      field.focus();
    },
    async add(files) {
      for (const f of files) {
        try {
          pictures.push(await load(f));
        } catch {
          // not a picture the browser can read; skip it
        }
      }
      render();
      active = entry;
      field.focus();
    },
  };
  fields.add(entry);
  field.addEventListener('focus', () => (active = entry));

  return {
    strip,
    take(): Picture[] {
      const out = pictures.map(({ mediaType, data }) => ({ mediaType, data }));
      pictures = [];
      render();
      return out;
    },
    get count() {
      return pictures.length;
    },
    /** A package (or an artifact link) is waiting to go with the message. */
    hasPackage(text = '') {
      return !!pkg || artifactLinks(text).length > 0;
    },
    /**
     * Hand the package over: the app copies it into a hand-off folder and
     * writes its manifest. Null if there's nothing to hand over, or it
     * couldn't be (the chip says why, and keeps the package).
     */
    async takeHandoff(text: string): Promise<Handoff | null> {
      const links = [...new Set([...(pkg?.links ?? []), ...artifactLinks(text)])];
      if (!pkg?.paths.length && !links.length) return null;
      const b = handoffBridge();
      const p = pkg ?? (pkg = { paths: [], links, info: null, brief: null });
      if (!b) {
        p.error = 'hand-offs only work in the desktop app';
        render();
        return null;
      }
      const res = await b.create({ paths: p.paths, links, message: text, project: namedProject(text), brief: p.brief }).catch((e: Error) => ({ ok: false, error: e.message, handoff: undefined }));
      if (!res.ok || !res.handoff) {
        p.error = `couldn't hand it over: ${res.error}`;
        render();
        return null;
      }
      pkg = null;
      render();
      return res.handoff;
    },
  };
}

/** The "Make a hand-off" form: what HANDOFF.md says. */
export function briefForm(done: (b: HandoffBrief) => void, cancel: () => void, submitLabel = 'Add HANDOFF.md') {
  const form = document.createElement('div');
  form.className = 'brief-form';
  const area = (label: string, hint: string, rows = 2) => {
    const l = document.createElement('label');
    l.textContent = label;
    const t = document.createElement('textarea');
    t.rows = rows;
    t.placeholder = hint;
    form.append(l, t);
    return t;
  };
  const goal = area('Goal', 'What should this become, and where? e.g. Bring the new ape art into Ape Dynasty');
  const decisions = area("Decisions already made (they won't be redesigned)", 'e.g. 48x48 frames, knuckle-walking apes, no full outfits');
  const files = area('Files that matter (optional)', 'e.g. gorilla.py and apes2.py draw the sheets', 1);
  const ignore = area('Files to ignore (optional)', 'e.g. heads.py and the _v3/_v4 experiments', 1);
  const doneWhen = area('Done when', 'e.g. the game runs with the new apes, with screenshots at day and night');
  const row = document.createElement('div');
  row.className = 'buttons';
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.textContent = submitLabel;
  ok.onclick = () => {
    if (!goal.value.trim()) return goal.focus();
    done({ goal: goal.value, decisions: decisions.value, files: files.value, ignore: ignore.value, done: doneWhen.value });
  };
  const no = document.createElement('button');
  no.type = 'button';
  no.textContent = 'Cancel';
  no.onclick = cancel;
  row.append(ok, no);
  form.append(row);
  // Enter in a brief's box is a new line, never "send the message"
  form.addEventListener('keydown', (e) => e.stopPropagation());
  queueMicrotask(() => goal.focus());
  return form;
}
