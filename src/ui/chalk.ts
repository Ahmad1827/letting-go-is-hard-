import { bus } from '../bus';
import { DEFAULT_SETTINGS, modelLabel } from '../agents/crew';
import { nextTeamName } from '../agents/roles';
import type { AgentActivity, Settings, Team } from '../agents/types';
import { face, initChat, sayToEach, type Group, type Target } from './chalkchat';
import { byId, el } from './dom';
import { labelOf, type AgentView, type ApprovalView } from './hud';
import { deleteTeamMenu, menuButton, popMenu, sureButton } from './menu';
import { NAMES, panels, type PanelName } from './panels';

/**
 * The blackboard: everyone as a card on one big board, to drag around, circle
 * into groups and message. Right-click empty board to add an agent there,
 * shift-click (or shift-drag around) several to group or message them.
 *
 * They're the office's own people: whoever is added here has a desk there too.
 * A group is only a circle with a chat; a team (one lead, who splits the work
 * up) has a solid line. Where everything sits is kept between runs.
 */

const VIEW_KEY = 'lgih.view';
const KEY = 'lgih.chalk';
const W = 208, H = 118, GAP = 22;
/** Room between a circle's line and the cards in it, and for its name on top. */
const PAD = 22, TOP = 50;
const DRAG_PX = 5;
/** Dragged this far out of its group, a card is let go of. */
const LET_GO = 110;
const MIN_ZOOM = 0.3, MAX_ZOOM = 2;
/** Chalk sticks. */
const CHALK = ['#f7d774', '#8fd0f5', '#f5a3b7', '#a5e0a0', '#f7b27a', '#c9b3f5'];
const BUSY: AgentActivity[] = ['thinking', 'reading', 'writing', 'running', 'talking'];

interface Spot { x: number; y: number }
interface Rect { x: number; y: number; w: number; h: number }
/** A circle on the board: a group, or one of the office's teams. */
interface Ring { key: string; kind: 'group' | 'team'; id: string; name: string; members: string[]; lead?: string; color: string }
interface Saved { spots: Record<string, Spot>; groups: Group[]; cam: { x: number; y: number; k: number } | null; teams: Record<string, string> }

let saved: Saved = { spots: {}, groups: [], cam: null, teams: {} };
try {
  saved = { ...saved, ...(JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Saved> | null) };
} catch {
  // a clean board
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export function initChalk() {
  const root = byId('chalk'), view = byId('chalk-view'), world = byId('chalk-world');
  const marquee = byId('chalk-marquee'), pick = byId('chalk-pick'), toastBox = byId('chalk-toast');
  let on = false;
  /** Everyone from last time is back, and so are their teams. */
  let loaded = false;
  let agents: AgentView[] = [];
  let teams: Team[] = [];
  let approvals: ApprovalView[] = [];
  let settings: Settings = DEFAULT_SETTINGS;
  let stowed: PanelName[] = [];
  const cam = { x: 0, y: 0, k: 1 };
  const picked = new Set<string>();
  /** On their way up: a card is drawn where they'll be. */
  const arriving = new Map<number, Spot & { group?: string }>();
  let arrivals = 0;
  /** Everyone seen so far this run, so someone who's gone is told from someone not back yet. */
  const seen = new Set<string>();
  /** The last thing each person said that's been read. */
  const read = new Map<string, number>();
  /** Cards being dragged clear of their group: its circle no longer stretches to them. */
  let loose = new Set<string>();

  const viewOf = (id: string) => agents.find((a) => a.id === id);
  const groupOf = (id: string) => saved.groups.find((g) => g.members.includes(id));
  const teamOf = (id: string) => teams.find((t) => t.manager === id || t.workers.includes(id));

  let saveTimer = 0;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      try {
        localStorage.setItem(KEY, JSON.stringify(saved));
      } catch {
        // not remembered: fine
      }
    }, 200);
  }

  let toastTimer = 0;
  function toast(text: string) {
    toastBox.textContent = text;
    toastBox.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toastBox.hidden = true), 4500);
  }

  const chat = initChat({
    view: viewOf,
    team: (id) => teams.find((t) => t.id === id),
    group: (id) => saved.groups.find((g) => g.id === id),
    approvals: () => approvals,
    toast,
    shown: (t) => {
      root.classList.toggle('chatting', !!t);
      render();
    },
  });

  // ---------------------------------------------------------------- where things are

  function rings(): Ring[] {
    const here = (ids: string[]) => ids.filter((id) => viewOf(id));
    return [
      ...teams.map((t, i): Ring => ({ key: `team:${t.id}`, kind: 'team', id: t.id, name: t.name, members: here([t.manager, ...t.workers]), lead: t.manager, color: CHALK[(i + 1) % CHALK.length] })),
      ...saved.groups.map((g): Ring => ({ key: `group:${g.id}`, kind: 'group', id: g.id, name: g.name, members: here(g.members), color: CHALK[g.color % CHALK.length] })),
    ].filter((r) => r.members.length);
  }

  function around(ids: string[]): Rect | null {
    const at = ids.map((id) => saved.spots[id]).filter(Boolean);
    if (!at.length) return null;
    const x = Math.min(...at.map((s) => s.x)), y = Math.min(...at.map((s) => s.y));
    return { x: x - PAD, y: y - TOP, w: Math.max(...at.map((s) => s.x)) + W - x + PAD * 2, h: Math.max(...at.map((s) => s.y)) + H - y + TOP + PAD };
  }

  const ringRect = (r: Ring) => around(r.members.filter((id) => !loose.has(id)));

  /** The nearest place to (x, y) where a w × h block is clear of everyone not in `but`. */
  function clearing(w: number, h: number, x: number, y: number, but = new Set<string>()): Spot {
    const taken: Rect[] = [];
    for (const r of rings()) {
      const rect = around(r.members.filter((id) => !but.has(id)));
      if (rect) taken.push(rect);
    }
    for (const a of agents) {
      const s = saved.spots[a.id];
      if (s && !but.has(a.id)) taken.push({ ...s, w: W, h: H });
    }
    for (const s of arriving.values()) taken.push({ x: s.x, y: s.y, w: W, h: H });
    const free = (px: number, py: number) => !taken.some((t) => overlap({ x: px - GAP / 2, y: py - GAP / 2, w: w + GAP - 2, h: h + GAP - 2 }, t));
    // a card goes in the nearest slot beside, above or below, so newcomers line up
    if (w === W && h === H) {
      const slots: Spot[] = [];
      for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) slots.push({ x: i * (W + GAP), y: j * (H + GAP) });
      slots.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
      const slot = slots.find((s) => free(x + s.x, y + s.y));
      if (slot) return { x: Math.round(x + slot.x), y: Math.round(y + slot.y) };
    }
    for (let ring = 0; ring < 80; ring++) {
      const n = ring ? ring * 8 : 1;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const px = x + Math.cos(a) * ring * 40, py = y + Math.sin(a) * ring * 40;
        if (free(px, py)) return { x: Math.round(px), y: Math.round(py) };
      }
    }
    return { x, y };
  }

  const blockSize = (n: number) => {
    const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
    const rows = Math.ceil(n / cols);
    return { cols, w: cols * W + (cols - 1) * GAP + PAD * 2, h: rows * H + (rows - 1) * GAP + TOP + PAD };
  };

  /** Stand these people together in rows, the block's corner at (x, y). */
  function lineUp(ids: string[], x: number, y: number) {
    const { cols } = blockSize(ids.length);
    ids.forEach((id, i) => (saved.spots[id] = { x: x + PAD + (i % cols) * (W + GAP), y: y + TOP + Math.floor(i / cols) * (H + GAP) }));
  }

  /** Bring people in from wherever they are to stand together, near the middle of them. */
  function gather(ids: string[]) {
    const at = ids.map((id) => saved.spots[id]).filter(Boolean);
    const mid = at.length ? { x: at.reduce((n, s) => n + s.x + W / 2, 0) / at.length, y: at.reduce((n, s) => n + s.y + H / 2, 0) / at.length } : middle();
    const { w, h } = blockSize(ids.length);
    const c = clearing(w, h, mid.x - w / 2, mid.y - h / 2, new Set(ids));
    lineUp(ids, c.x, c.y);
    glide();
  }

  /** Everything in tidy rows, circles first. */
  function tidy() {
    const blocks: string[][] = [...rings().map((r) => r.members)];
    const inRing = new Set(blocks.flat());
    const free = agents.map((a) => a.id).filter((id) => !inRing.has(id));
    const limit = Math.max(900, Math.sqrt(agents.length) * (W + 90) * 1.5);
    let x = 0, y = 0, tall = 0;
    const next = (w: number, h: number) => {
      if (x && x + w > limit) {
        x = 0;
        y += tall + GAP * 2;
        tall = 0;
      }
      const at = { x, y };
      x += w + GAP * 2;
      tall = Math.max(tall, h);
      return at;
    };
    for (const ids of blocks) {
      const { w, h } = blockSize(ids.length);
      const at = next(w, h);
      lineUp(ids, at.x, at.y);
    }
    if (blocks.length) {
      x = 0;
      y += tall + GAP * 2;
      tall = 0;
    }
    for (const id of free) saved.spots[id] = next(W, H);
    glide();
    save();
    render();
    fit();
  }

  let glideTimer = 0;
  /** The next move is a slide rather than a jump. */
  function glide() {
    world.classList.add('gliding');
    clearTimeout(glideTimer);
    glideTimer = window.setTimeout(() => world.classList.remove('gliding'), 320);
  }

  // ---------------------------------------------------------------- looking around

  const chatWidth = () => (chat.target && innerWidth > 760 ? byId('chalk-chat').offsetWidth + 24 : 0);
  const toWorld = (cx: number, cy: number): Spot => {
    const r = view.getBoundingClientRect();
    return { x: (cx - r.left - cam.x) / cam.k, y: (cy - r.top - cam.y) / cam.k };
  };
  const middle = () => {
    const r = view.getBoundingClientRect();
    return toWorld(r.left + (r.width - chatWidth()) / 2, r.top + r.height / 2);
  };

  function look(smooth = false) {
    if (smooth) {
      world.classList.add('flying');
      window.setTimeout(() => world.classList.remove('flying'), 280);
    }
    world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`;
    zoomLabel.textContent = `${Math.round(cam.k * 100)}%`;
    saved.cam = { ...cam };
    save();
  }

  function zoomAt(k: number, cx?: number, cy?: number, smooth = false) {
    const r = view.getBoundingClientRect();
    const px = (cx ?? r.left + r.width / 2) - r.left, py = (cy ?? r.top + r.height / 2) - r.top;
    k = clamp(k, MIN_ZOOM, MAX_ZOOM);
    cam.x = px - ((px - cam.x) / cam.k) * k;
    cam.y = py - ((py - cam.y) / cam.k) * k;
    cam.k = k;
    look(smooth);
  }

  function fit() {
    const rects: Rect[] = [...rings().map((r) => ringRect(r)!), ...agents.map((a) => ({ ...saved.spots[a.id], w: W, h: H }))].filter((r) => r && Number.isFinite(r.x));
    const r = view.getBoundingClientRect();
    if (!r.width) return;
    if (!rects.length) Object.assign(cam, { x: r.width / 2, y: r.height / 2, k: 1 });
    else {
      const x = Math.min(...rects.map((q) => q.x)), y = Math.min(...rects.map((q) => q.y));
      const w = Math.max(...rects.map((q) => q.x + q.w)) - x, h = Math.max(...rects.map((q) => q.y + q.h)) - y;
      const roomW = r.width - chatWidth(), k = clamp(Math.min((roomW - 80) / w, (r.height - 200) / h), MIN_ZOOM, 1.15);
      Object.assign(cam, { k, x: (roomW - w * k) / 2 - x * k, y: (r.height - h * k) / 2 - y * k });
    }
    look(true);
  }

  /** Slide the board so this isn't behind the chat or off the edge. */
  function reveal(rect: Rect | null) {
    if (!rect) return;
    const r = view.getBoundingClientRect();
    const left = rect.x * cam.k + cam.x, top = rect.y * cam.k + cam.y;
    const right = left + rect.w * cam.k, bottom = top + rect.h * cam.k;
    const edge = r.width - chatWidth() - 20;
    let dx = right > edge ? edge - right : 0;
    if (left + dx < 20) dx = 20 - left;
    let dy = bottom > r.height - 80 ? r.height - 80 - bottom : 0;
    if (top + dy < 64) dy = 64 - top;
    if (!dx && !dy) return;
    cam.x += dx;
    cam.y += dy;
    look(true);
  }

  // ---------------------------------------------------------------- people and groups

  /** Add someone where the mouse is (or the middle), on an engine and model if one was picked. */
  function add(at?: Spot, opts: { engine?: string; model?: string } = {}, group?: string) {
    const n = arrivals++;
    const r = group ? around(saved.groups.find((g) => g.id === group)?.members ?? []) : null;
    const want = at ?? (r ? { x: r.x + r.w - PAD, y: r.y + TOP } : (() => {
      const m = middle();
      return { x: m.x - W / 2, y: m.y - H / 2 };
    })());
    const spot = group ? want : clearing(W, H, want.x, want.y);
    arriving.set(n, { ...spot, group });
    render();
    bus.emit('hire', {
      ...opts,
      done: (id: string | null) => {
        arriving.delete(n);
        if (!id) {
          toast('Every desk is taken. Let someone go to make room.');
          return render();
        }
        saved.spots[id] = spot;
        const g = saved.groups.find((x) => x.id === group);
        if (g) joinGroup([id], g);
        save();
        render();
      },
    });
  }

  function leaveGroup(ids: string[]) {
    for (const g of saved.groups) g.members = g.members.filter((m) => !ids.includes(m));
    saved.groups = saved.groups.filter((g) => g.members.length);
    save();
  }

  function joinGroup(ids: string[], g: Group) {
    const add = ids.filter((id) => !g.members.includes(id));
    if (!add.length) return;
    for (const other of saved.groups) if (other !== g) other.members = other.members.filter((m) => !add.includes(m));
    saved.groups = saved.groups.filter((x) => x.members.length);
    g.members.push(...add);
    gather(g.members);
    save();
  }

  /** Circle these people: a new group with its own chat. */
  function group(ids: string[]) {
    const onTeam = ids.filter((id) => teamOf(id));
    const free = ids.filter((id) => !onTeam.includes(id));
    if (onTeam.length) toast(`${onTeam.map((id) => viewOf(id)!.name).join(', ')} ${onTeam.length === 1 ? 'is' : 'are'} on a team already, so ${free.length ? 'they stay there' : 'there’s nobody to group'}.`);
    if (!free.length) return;
    leaveGroup(free);
    const used = new Set(saved.groups.map((g) => g.name));
    let n = 1;
    while (used.has(`Group ${n}`)) n++;
    const colors = saved.groups.map((g) => g.color);
    const color = CHALK.findIndex((_, i) => !colors.includes(i));
    const g: Group = { id: `g${Date.now().toString(36)}`, name: `Group ${n}`, color: color < 0 ? saved.groups.length % CHALK.length : color, members: free, at: Date.now() };
    saved.groups.push(g);
    gather(free);
    picked.clear();
    save();
    render();
    reveal(around(free));
    rename(g);
  }

  /** Write a group's name on the board. */
  function rename(g: Group) {
    const label = ringEls.get(`group:${g.id}`)?.name;
    if (!label) return;
    const input = el('input', 'ring-rename');
    input.value = g.name;
    input.maxLength = 40;
    input.setAttribute('aria-label', 'Group name');
    label.replaceChildren(input);
    let done = false;
    const end = (keep: boolean) => {
      if (done) return;
      done = true;
      if (keep && input.value.trim()) g.name = input.value.trim();
      label.textContent = g.name;
      save();
      render();
    };
    input.onblur = () => end(true);
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') end(true);
      if (e.key === 'Escape') end(false);
    };
    input.onpointerdown = (e) => e.stopPropagation();
    input.focus({ preventScroll: true });
    input.select();
  }

  function makeTeam(g: Group, lead: string) {
    bus.emit('team:create', { name: /^Group \d+$/.test(g.name) ? nextTeamName(teams) : g.name, manager: lead, workers: g.members.filter((m) => m !== lead) });
    if (chat.target?.kind === 'group' && chat.target.id === g.id) chat.close();
    saved.groups = saved.groups.filter((x) => x !== g);
    save();
    render();
  }

  // ---------------------------------------------------------------- menus

  const label = (text: string) => el('div', 'menu-label', text);

  function modelMenu(x: number, y: number, now: { engine: string; model: string } | null, choose: (engine: string, model: string) => void) {
    const items: HTMLElement[] = [];
    for (const e of settings.engines) {
      items.push(label(e.name));
      for (const m of e.models) {
        const here = now?.engine === e.id && now.model === m.id;
        items.push(menuButton(`${here ? '✓ ' : ''}${m.label}`, () => choose(e.id, m.id)));
      }
    }
    popMenu(items, x, y);
  }

  function boardMenu(x: number, y: number) {
    const at = toWorld(x, y);
    const spot = { x: at.x - W / 2, y: at.y - H / 2 };
    popMenu([
      menuButton('Add agent', () => add(spot)),
      menuButton('Add agent on a model…', () => modelMenu(x, y, null, (engine, model) => add(spot, { engine, model }))),
      ...(agents.length ? [menuButton('Tidy up', tidy), menuButton('Show everyone', fit)] : []),
    ], x, y);
  }

  function cardMenu(id: string, x: number, y: number) {
    const a = viewOf(id);
    if (!a) return;
    const g = groupOf(id), t = teamOf(id);
    const held = a.status.phase === 'held';
    const items = [
      menuButton('Message', () => openChat({ kind: 'agent', id })),
      menuButton('Open terminal', () => bus.emit('term:open', id)),
      menuButton('Change model…', () => modelMenu(x, y, { engine: a.status.engine, model: a.model }, (engine, model) => {
        if (engine !== a.status.engine) bus.emit('agent:engine', { id, engine });
        bus.emit('agent:model', { id, model });
      })),
    ];
    if (BUSY.includes(a.activity)) items.push(menuButton('Stop what they’re doing', () => bus.emit('agent:stop', id)));
    items.push(menuButton(held ? 'Take off hold' : 'Put on hold', () => bus.emit('agent:hold', { id, on: !held })));
    if (g) items.push(menuButton(`Take out of ${g.name}`, () => takeOut(id)));
    if (!t) for (const other of saved.groups) if (other !== g) items.push(menuButton(`Move to ${other.name}`, () => {
      joinGroup([id], other);
      render();
    }));
    items.push(sureButton(`Let ${a.name} go`, `${a.name} stops and leaves for good. Their branches stay.`, () => bus.emit('agent:fire', id)));
    popMenu(items, x, y);
  }

  /** Out of the circle, to a clear spot next to it. */
  function takeOut(id: string) {
    const r = around(groupOf(id)?.members ?? []);
    leaveGroup([id]);
    if (r) saved.spots[id] = clearing(W, H, r.x + r.w + GAP, r.y + TOP, new Set([id]));
    glide();
    save();
    render();
  }

  function pickedMenu(x: number, y: number) {
    const ids = [...picked];
    popMenu([
      menuButton(`Group these ${ids.length}`, () => group(ids)),
      ...saved.groups.map((g) => menuButton(`Move to ${g.name}`, () => {
        joinGroup(ids.filter((id) => !teamOf(id)), g);
        picked.clear();
        render();
      })),
      menuButton('Put on hold', () => ids.forEach((id) => bus.emit('agent:hold', { id, on: true }))),
      menuButton('Take off hold', () => ids.forEach((id) => bus.emit('agent:hold', { id, on: false }))),
      sureButton(`Let all ${ids.length} go`, 'They stop and leave for good. Their branches stay.', () => ids.forEach((id) => bus.emit('agent:fire', id))),
    ], x, y);
  }

  function ringMenu(r: Ring, x: number, y: number) {
    const items = [menuButton('Message everyone', () => openChat({ kind: r.kind, id: r.id }))];
    if (r.kind === 'team') {
      const t = teams.find((q) => q.id === r.id)!;
      items.push(menuButton('Open team terminal', () => bus.emit('term:team', r.id)), menuButton('Hold everyone', () => bus.emit('team:hold', { id: r.id, on: true })), menuButton('Take everyone off hold', () => bus.emit('team:hold', { id: r.id, on: false })), menuButton('Delete team…', () => deleteTeamMenu(t, x, y)));
      return popMenu(items, x, y);
    }
    const g = saved.groups.find((q) => q.id === r.id)!;
    items.push(menuButton('Add a new agent here', () => add(undefined, {}, g.id)), menuButton('Rename', () => rename(g)));
    items.push(menuButton('Next colour', () => {
      g.color = (g.color + 1) % CHALK.length;
      save();
      render();
    }));
    if (g.members.length > 1) {
      const team = menuButton('Make it a team…', () => popMenu([label('Who leads?'), ...g.members.map((id) => menuButton(viewOf(id)?.name ?? id, () => makeTeam(g, id)))], x, y));
      team.title = 'The lead splits a job up, the others build it on their own branches. Whatever they’re on now stops.';
      items.push(team);
    }
    const un = menuButton('Rub out the group', () => {
      saved.groups = saved.groups.filter((q) => q !== g);
      save();
      render();
      chat.update();
    });
    un.title = 'The circle goes, the people stay';
    items.push(un);
    return popMenu(items, x, y);
  }

  function openChat(t: Target) {
    picked.clear();
    chat.open(t);
    const s = saved.spots[t.id];
    reveal(t.kind === 'agent' ? s && { ...s, w: W, h: H } : ringRect(rings().find((r) => r.key === `${t.kind}:${t.id}`) ?? ({ members: [] as string[] } as Ring)));
  }

  // ---------------------------------------------------------------- drawing

  interface Card { box: HTMLElement; key: string }
  const cards = new Map<string, Card>();
  const ghosts = new Map<number, HTMLElement>();
  interface RingEl { box: HTMLElement; name: HTMLElement; tag: HTMLElement; line: SVGRectElement }
  const ringEls = new Map<string, RingEl>();

  /** The last thing they said, for their card. */
  function lastSaid(a: AgentView) {
    for (let i = a.term.length - 1; i >= 0; i--) {
      const e = a.term[i];
      if (e.k === 'text') return e;
    }
    return null;
  }

  function drawCard(a: AgentView) {
    let c = cards.get(a.id);
    if (!c) {
      const box = el('button', 'chalk-card');
      box.dataset.id = a.id;
      world.append(box);
      cards.set(a.id, (c = { box, key: '' }));
    }
    const s = saved.spots[a.id];
    c.box.style.transform = `translate(${s.x}px, ${s.y}px)`;
    const said = lastSaid(a);
    if (!read.has(a.id)) read.set(a.id, said?.n ?? -1);
    const t = chat.target;
    const open = !!t && (t.kind === 'agent' ? t.id === a.id : t.kind === 'team' ? teamOf(a.id)?.id === t.id : groupOf(a.id)?.id === t.id);
    if (open && on && said) read.set(a.id, said.n);
    const fresh = !!said && said.n > read.get(a.id)!;
    const busy = BUSY.includes(a.activity);
    const need = approvals.some((p) => p.id === a.id) || !!a.status.pitch;
    const spoke = said?.text.replace(/[`*#]/g, '').trim().split('\n')[0];
    const line = busy ? a.detail || a.task : spoke || (a.status.phase === 'idle' ? '' : a.detail);
    const model = modelLabel(settings, a.status.engine, a.model);
    const lead = teamOf(a.id)?.manager === a.id;
    const cls = ['chalk-card', busy && 'busy', need && 'need', fresh && 'fresh', a.status.phase === 'held' && 'held', picked.has(a.id) && 'picked', t?.kind === 'agent' && t.id === a.id && 'open'].filter(Boolean).join(' ');
    c.box.className = c.box.classList.contains('dragged') ? `${cls} dragged` : cls;
    const key = JSON.stringify([a.name, a.activity, labelOf(a), line, model, lead, need, fresh]);
    if (key === c.key) return;
    c.key = key;
    const text = el('span', 'card-text');
    const name = el('span', 'card-name', a.name);
    if (lead) name.append(el('span', 'card-lead', 'lead'));
    const state = el('span', 'card-state', need ? 'Needs you' : labelOf(a));
    text.append(name, state, el('span', 'card-model', model));
    const top = el('span', 'card-top');
    top.append(face(a), text);
    c.box.replaceChildren(top, el('span', 'card-line', line || 'Click to message'));
    c.box.setAttribute('aria-label', `${a.name}: ${need ? 'needs you' : labelOf(a)}. ${fresh ? 'New message. ' : ''}Click to message.`);
  }

  const SVG = 'http://www.w3.org/2000/svg';
  function drawRing(r: Ring) {
    let e = ringEls.get(r.key);
    if (!e) {
      const box = el('div', `chalk-ring ${r.kind}`);
      box.dataset.ring = r.key;
      const svg = document.createElementNS(SVG, 'svg');
      const line = document.createElementNS(SVG, 'rect');
      line.setAttribute('rx', '34');
      svg.append(line);
      const head = el('div', 'ring-head');
      const name = el('span', 'ring-name'), tag = el('span', 'ring-tag');
      const say = el('button', 'ring-say', 'Message all');
      say.onpointerdown = (ev) => ev.stopPropagation();
      say.onclick = () => openChat({ kind: r.kind, id: r.id });
      head.append(name, tag, say);
      box.append(svg, head);
      world.prepend(box);
      ringEls.set(r.key, (e = { box, name, tag, line }));
    }
    const rect = ringRect(r);
    e.box.hidden = !rect;
    if (rect) Object.assign(e.box.style, { transform: `translate(${rect.x}px, ${rect.y}px)`, width: `${rect.w}px`, height: `${rect.h}px` });
    e.box.style.setProperty('--chalk', r.color);
    e.box.classList.toggle('open', chat.target?.id === r.id);
    if (!e.name.querySelector('input') && e.name.textContent !== r.name) e.name.textContent = r.name;
    e.tag.textContent = `${r.kind === 'team' ? 'team · ' : ''}${r.members.length}`;
  }

  function drawPick() {
    const ids = [...picked];
    pick.hidden = ids.length < 2;
    if (pick.hidden) return void pick.replaceChildren();
    const count = pick.querySelector('.pick-count');
    const names = ids.map((id) => viewOf(id)?.name).join(', ');
    if (count) {
      count.textContent = `${ids.length} selected`;
      (count as HTMLElement).title = names;
      return;
    }
    const n = el('span', 'pick-count', `${ids.length} selected`);
    n.title = names;
    const make = el('button', 'yes', 'Group them');
    make.title = 'Circle them, with a chat of their own (G)';
    make.onclick = () => group([...picked]);
    const form = el('form');
    const input = el('input');
    input.placeholder = 'Message all of them…';
    input.setAttribute('aria-label', 'Message everyone selected');
    form.append(input);
    form.onsubmit = (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const people = [...picked].map((id) => ({ id, name: viewOf(id)?.name ?? id }));
      sayToEach(people, text);
      toast(`Sent to ${people.map((p) => p.name).join(', ')}.`);
      picked.clear();
      render();
    };
    const x = el('button', 'x', '×');
    x.title = 'Clear the selection (Esc)';
    x.setAttribute('aria-label', 'Clear the selection');
    x.onclick = () => {
      picked.clear();
      render();
    };
    pick.replaceChildren(n, make, form, x);
  }

  /** The office changed: forget who's gone, find a place for who's new. */
  function settle() {
    const here = new Set(agents.map((a) => a.id));
    for (const id of seen) {
      if (here.has(id)) continue;
      seen.delete(id);
      read.delete(id);
      picked.delete(id);
      delete saved.spots[id];
      leaveGroup([id]);
    }
    here.forEach((id) => seen.add(id));
    // on a team now: that's the circle they're in
    for (const g of saved.groups) if (g.members.some((m) => teamOf(m))) leaveGroup(g.members.filter((m) => teamOf(m)));
    if (!on) return;
    const fresh = agents.filter((a) => !saved.spots[a.id]);
    if (fresh.length && fresh.length === agents.length) return tidy();
    for (const a of fresh) {
      const m = middle();
      saved.spots[a.id] = clearing(W, H, m.x - W / 2, m.y - H / 2);
    }
    // a new team, or one with new people: they come and stand together
    // (on starting up people come before their teams: nothing is forgotten until they're all back)
    const now: Record<string, string> = loaded ? {} : { ...saved.teams };
    for (const t of teams) {
      const all = [t.manager, ...t.workers];
      if (!all.every((id) => viewOf(id))) continue;
      now[t.id] = all.join();
      // by its people, not its id: a team brought back under a new id is already standing together
      const together = Object.values(saved.teams).some((ids) => all.every((id) => ids.split(',').includes(id)));
      if (!together) gather(all);
    }
    if (JSON.stringify(now) !== JSON.stringify(saved.teams)) {
      saved.teams = now;
      save();
    }
  }

  function render() {
    if (!on) return;
    for (const [id, c] of cards) if (!viewOf(id)) {
      c.box.remove();
      cards.delete(id);
    }
    for (const a of agents) if (saved.spots[a.id]) drawCard(a);
    const list = rings();
    const keys = new Set(list.map((r) => r.key));
    for (const [key, e] of ringEls) if (!keys.has(key)) {
      e.box.remove();
      ringEls.delete(key);
    }
    list.forEach(drawRing);
    for (const [n, g] of ghosts) if (!arriving.has(n)) {
      g.remove();
      ghosts.delete(n);
    }
    for (const [n, s] of arriving) if (!ghosts.has(n)) {
      const g = el('div', 'chalk-card ghost', 'On their way…');
      g.style.transform = `translate(${s.x}px, ${s.y}px)`;
      world.append(g);
      ghosts.set(n, g);
    }
    byId('chalk-empty').hidden = agents.length + arriving.size > 0;
    drawPick();
  }

  // ---------------------------------------------------------------- the mouse

  const ringAt = (p: Spot, but: Set<string>) => rings().find((r) => {
    const rect = around(r.members.filter((id) => !but.has(id)));
    return rect && p.x > rect.x && p.x < rect.x + rect.w && p.y > rect.y && p.y < rect.y + rect.h;
  });

  view.addEventListener('pointerdown', (e) => {
    if (e.button === 2) return;
    const node = e.target as HTMLElement;
    const card = node.closest<HTMLElement>('.chalk-card:not(.ghost)');
    const ringBox = node.closest<HTMLElement>('.chalk-ring');
    const many = e.shiftKey || e.ctrlKey || e.metaKey;
    const sx = e.clientX, sy = e.clientY;
    const id = card?.dataset.id;
    const ring = !card && ringBox ? rings().find((r) => r.key === ringBox.dataset.ring) : undefined;
    const pan = e.button === 1 || (!id && !ring && !many);
    const box = !pan && !id && many;
    // what moves along: the whole selection, the one card, or everyone in the circle
    const moving = pan || box ? [] : id ? (picked.has(id) ? [...picked] : [id]) : ring!.members;
    const from = new Map(moving.filter((m) => saved.spots[m]).map((m) => [m, { ...saved.spots[m] }]));
    const cam0 = { x: cam.x, y: cam.y };
    const already = new Set(picked);
    let moved = false;
    let over: Ring | undefined;
    if (e.button === 1) e.preventDefault();
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest('.ring-rename')) document.activeElement.blur();
    view.setPointerCapture(e.pointerId);

    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_PX) return;
        moved = true;
        view.classList.add(pan ? 'panning' : box ? 'boxing' : 'moving');
        moving.forEach((m) => cards.get(m)?.box.classList.add('dragged'));
      }
      if (pan) {
        cam.x = cam0.x + dx;
        cam.y = cam0.y + dy;
        return look();
      }
      if (box) {
        const r = view.getBoundingClientRect();
        const x = Math.min(sx, ev.clientX), y = Math.min(sy, ev.clientY), w = Math.abs(dx), h = Math.abs(dy);
        marquee.hidden = false;
        Object.assign(marquee.style, { left: `${x - r.left}px`, top: `${y - r.top}px`, width: `${w}px`, height: `${h}px` });
        const a = toWorld(x, y), area = { ...a, w: w / cam.k, h: h / cam.k };
        picked.clear();
        already.forEach((p) => picked.add(p));
        for (const v of agents) if (saved.spots[v.id] && overlap({ ...saved.spots[v.id], w: W, h: H }, area)) picked.add(v.id);
        return render();
      }
      for (const [m, s] of from) saved.spots[m] = { x: Math.round(s.x + dx / cam.k), y: Math.round(s.y + dy / cam.k) };
      if (id) {
        const mine = new Set(moving);
        loose = new Set(moving.filter((m) => {
          const g = groupOf(m);
          const rest = g && around(g.members.filter((q) => !mine.has(q)));
          if (!rest) return false;
          const s = saved.spots[m], cx = s.x + W / 2, cy = s.y + H / 2;
          return cx < rest.x - LET_GO || cx > rest.x + rest.w + LET_GO || cy < rest.y - LET_GO || cy > rest.y + rest.h + LET_GO;
        }));
        const at = toWorld(ev.clientX, ev.clientY);
        const hit = ringAt(at, mine);
        over = hit && !moving.every((m) => hit.members.includes(m)) ? hit : undefined;
      }
      render();
      for (const [key, r] of ringEls) r.box.classList.toggle('over', key === over?.key);
    };

    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', up);
      view.removeEventListener('pointercancel', up);
      view.classList.remove('panning', 'boxing', 'moving');
      marquee.hidden = true;
      moving.forEach((m) => cards.get(m)?.box.classList.remove('dragged'));
      ringEls.forEach((r) => r.box.classList.remove('over'));
      const out = [...loose];
      loose = new Set();
      if (ev.type === 'pointercancel') {
        for (const [m, s] of from) saved.spots[m] = s;
        return render();
      }
      if (!moved) return clicked();
      if (over) dropOn(over, moving, ev.clientX, ev.clientY);
      else if (out.length) leaveGroup(out);
      save();
      render();
      chat.update();
    };

    const clicked = () => {
      if (e.button === 1) return;
      if (many && (id || ring)) {
        const ids = id ? [id] : ring!.members;
        const all = ids.every((m) => picked.has(m));
        ids.forEach((m) => (all ? picked.delete(m) : picked.add(m)));
        return render();
      }
      if (id) return openChat({ kind: 'agent', id });
      if (ring) return openChat({ kind: ring.kind, id: ring.id });
      if (picked.size && !many) {
        picked.clear();
        render();
      }
    };

    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', up);
    view.addEventListener('pointercancel', up);
  });

  /** Cards let go of over a circle: into the group, or (it changes who they work for, so it asks) onto the team. */
  function dropOn(r: Ring, ids: string[], x: number, y: number) {
    const g = saved.groups.find((q) => q.id === r.id);
    if (g) {
      const free = ids.filter((id) => !teamOf(id));
      if (free.length < ids.length) toast('People on a team stay on it: take them off the team first.');
      return joinGroup(free, g);
    }
    const names = ids.map((id) => viewOf(id)?.name).join(', ');
    const join = menuButton(`Add ${names} to ${r.name}`, () => ids.forEach((id) => bus.emit('team:join', { id, team: r.id, role: 'worker' })));
    join.title = 'They work for its lead from now on. Whatever they’re on now stops.';
    popMenu([join, menuButton('Cancel', () => {
      ids.forEach((id) => (saved.spots[id] = clearing(W, H, saved.spots[id].x, saved.spots[id].y, new Set([id]))));
      glide();
      save();
      render();
    })], x, y);
  }

  // Enter or space on a card (a mouse click is handled above)
  world.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('.chalk-card')?.dataset.id;
    if (id && e.detail === 0) openChat({ kind: 'agent', id });
  });
  world.addEventListener('dblclick', (e) => {
    const g = (e.target as HTMLElement).closest('.ring-name') && (e.target as HTMLElement).closest<HTMLElement>('.chalk-ring')?.dataset.ring;
    const it = g && saved.groups.find((q) => `group:${q.id}` === g);
    if (it) rename(it);
  });

  view.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const node = e.target as HTMLElement;
    const id = node.closest<HTMLElement>('.chalk-card')?.dataset.id;
    const key = node.closest<HTMLElement>('.chalk-ring')?.dataset.ring;
    if (id && picked.size > 1 && picked.has(id)) return void pickedMenu(e.clientX, e.clientY);
    if (id) return cardMenu(id, e.clientX, e.clientY);
    const r = key && rings().find((q) => q.key === key);
    if (r) return void ringMenu(r, e.clientX, e.clientY);
    boardMenu(e.clientX, e.clientY);
  });

  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
    zoomAt(cam.k * Math.exp(-clamp(dy, -240, 240) * (e.ctrlKey ? 0.006 : 0.0016)), e.clientX, e.clientY);
  }, { passive: false });

  // ---------------------------------------------------------------- the ledge under the board

  const tool = (text: string, title: string, act: () => void, cls = '') => {
    const b = el('button', cls, text);
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = act;
    return b;
  };
  const zoomLabel = tool('100%', 'Back to 100%', () => zoomAt(1, undefined, undefined, true), 'zoom');
  byId('chalk-tools').append(
    tool('+ Agent', 'Add an agent', () => add(), 'yes'),
    tool('Tidy up', 'Line everyone up', tidy),
    tool('Show all', 'Fit everyone on the screen', fit),
    tool('−', 'Zoom out', () => zoomAt(cam.k / 1.25, undefined, undefined, true)),
    zoomLabel,
    tool('+', 'Zoom in', () => zoomAt(cam.k * 1.25, undefined, undefined, true)),
  );

  // ---------------------------------------------------------------- on and off

  function setOn(next: boolean, remember = true) {
    if (on === next) return;
    on = next;
    if (on) bus.emit('view', 'blackboard'); // the terminals make room
    document.body.classList.toggle('chalk-on', on);
    byId('chalk-toggle').classList.toggle('on', on);
    root.hidden = !on;
    if (remember) {
      try {
        localStorage.setItem(VIEW_KEY, on ? 'blackboard' : 'office');
      } catch {
        // not remembered: fine
      }
    }
    if (!on) {
      chat.close();
      picked.clear();
      stowed.forEach((n) => panels.open(n));
      stowed = [];
      return;
    }
    stowed = NAMES.filter((n) => panels.isOpen(n));
    stowed.forEach((n) => panels.close(n));
    if (saved.cam) Object.assign(cam, saved.cam);
    else {
      const r = view.getBoundingClientRect();
      Object.assign(cam, { x: r.width / 2, y: r.height / 2, k: 1 });
    }
    look();
    settle();
    render();
  }

  byId('chalk-toggle').onclick = () => setOn(!on);
  bus.on('view', (v: string) => v !== 'blackboard' && setOn(false, false));
  bus.on('agents', (views: AgentView[]) => {
    agents = views;
    settle();
    render();
    if (on) chat.update();
  });
  bus.on('teams', (list: Team[]) => {
    teams = list;
    settle();
    render();
    if (on) chat.update();
  });
  bus.on('approvals', (list: ApprovalView[]) => {
    approvals = list;
    render();
    if (on) chat.update();
  });
  bus.on('settings', (s: Settings) => {
    settings = s;
    render();
  });
  // everyone from last time is back: whoever isn't has left (going by the next staff list, as this can come before the first)
  bus.on('office:loaded', () => bus.once('agents', (views: AgentView[]) => {
    agents = views;
    loaded = true;
    const gone = [...new Set([...Object.keys(saved.spots), ...saved.groups.flatMap((g) => g.members)])].filter((id) => !viewOf(id));
    gone.forEach((id) => delete saved.spots[id]);
    leaveGroup(gone);
    settle();
    render();
  }));

  // before a menu's own Esc closes it, so one press doesn't close the chat too
  window.addEventListener('keydown', (e) => {
    const typing = (e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable]');
    if (document.getElementById('deck-menu') || [...document.querySelectorAll<HTMLElement>('.modal')].some((m) => !m.hidden)) return;
    if (on && e.key === 'Escape' && (!typing || root.contains(typing)) && !typing?.classList.contains('ring-rename')) {
      if (picked.size) {
        picked.clear();
        render();
      } else chat.close();
      return;
    }
    if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'b' || e.key === 'B') setOn(!on);
    else if (on && (e.key === 'g' || e.key === 'G') && picked.size > 1) {
      e.preventDefault(); // not into the new group's name
      group([...picked]);
    }
  }, true);

  try {
    if (localStorage.getItem(VIEW_KEY) === 'blackboard') setOn(true);
  } catch {
    // the office, then
  }
}
