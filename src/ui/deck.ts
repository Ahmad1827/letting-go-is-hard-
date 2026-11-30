import { bus } from '../bus';
import type { Limits } from '../agents/crew';
import type { AgentActivity, Team } from '../agents/types';
import { byId, el } from './dom';
import { DOT, labelOf, type AgentView, type ApprovalView } from './hud';
import { NAMES, panels, type PanelName } from './panels';
import { savedTheme, THEMES, type TermTheme } from './pixels';
import { closeShell, mountShell, nameOf, newShellId, runningShells, shellFor } from './shell';
import { onDropTo } from './paste';

/**
 * The terminal view: nothing but shells (see shell.ts), as many as you open
 * with [+] new shell. They keep running when the app closes; ✕ on one (or
 * right-click its tab) closes it for good.
 *
 * The office sits down the side: every team and everyone in it. Drag one onto
 * a shell (or its tab) and their terminal opens in that shell and stays there;
 * a click puts them in the shell you're in. Right-click one to fire them, or
 * disband the team.
 *
 * Click a shell to zoom in and work in it; Esc, the ⊖ button or Ctrl + scroll
 * down zooms back out. The tabs along the top jump straight to any of them.
 * Drag a shell in the overview to move it; the order is kept.
 */

const KEY = 'lgih.view';
/** The order the shells were dragged into. */
const ORDER_KEY = 'lgih.deck.order';
/** How far the mouse has to move before a press on a shell becomes a drag rather than a click. */
const DRAG_PX = 6;
/** What a dragged team or person carries: a:<agent> or t:<team>. */
const WHO = 'application/x-lgih-who';

interface Tile { key: string; box: HTMLElement; title: HTMLElement; cost: HTMLElement }

let agents: AgentView[] = [];
let teams: Team[] = [];
let approvals: ApprovalView[] = [];
let limits: Limits | null = null;
try {
  limits = JSON.parse(localStorage.getItem('lgih.limits') ?? 'null');
} catch {
  limits = null;
}
let on = false;
/** The shells, in tab order; null until the running ones have been asked for. */
let shellIds: string[] | null = null;
/** The shell zoomed in on, if any. */
let zoomed: string | null = null;
const tiles = new Map<string, Tile>();
/** Panels that were open in the office, put away while only terminals show. */
let stowed: PanelName[] = [];

const deck = () => byId('deck');
const grid = () => byId('deck-grid');

/** Smooth zoom where the browser can (view transitions), instant otherwise. */
function animate(change: () => void) {
  const start = (document as Document & { startViewTransition?: (cb: () => void) => unknown }).startViewTransition;
  if (start && !matchMedia('(prefers-reduced-motion: reduce)').matches) start.call(document, change);
  else change();
}

let arranged: string[] = [];
try {
  arranged = JSON.parse(localStorage.getItem(ORDER_KEY) ?? '[]') ?? [];
} catch {
  arranged = [];
}

/** In the order they were dragged into; anyone new goes at the end. */
function inOrder<T>(list: T[], keyOf: (x: T) => string) {
  const rank = (x: T) => {
    const i = arranged.indexOf(keyOf(x));
    return i < 0 ? Infinity : i;
  };
  return list.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map(({ x }) => x);
}

/** The shells, in the order they were dragged into. */
function wanted() {
  return inOrder(shellIds ?? [], (id) => id);
}

/** Ask once which shells are still running from before; with none, open one. */
async function loadShells() {
  if (shellIds) return;
  const running = await runningShells();
  if (shellIds) return;
  shellIds = running?.length ? running : [newShellId()];
  sync();
}

function newShell() {
  const id = newShellId();
  shellIds = [...(shellIds ?? []), id];
  sync();
  zoom(id);
  return id;
}

function removeShell(id: string) {
  closeShell(id);
  shellIds = (shellIds ?? []).filter((s) => s !== id);
  if (zoomed === id) zoomed = null;
  sync();
}

/** Put a team or person (a:<agent>, t:<team>) into shell `id`, and go there. */
function putIn(id: string, who: string) {
  if (!nameOf(who)) return;
  mountIfNeeded(id);
  shellFor(id).show(who);
  zoom(id);
}

/** Where a click (or "open their terminal" from the office) puts someone: the shell already showing them, the one you're in, a free one, or a new one. */
function place(who: string) {
  const ids = wanted();
  const target = ids.find((id) => shellFor(id).viewing === who) ?? zoomed ?? ids.find((id) => !shellFor(id).viewing) ?? newShell();
  putIn(target, who);
}

function mountIfNeeded(id: string) {
  if (!tiles.has(id)) sync();
}

/** A shell (or its tab) takes a dragged team or person. */
function dropTarget(node: HTMLElement, id: string) {
  node.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes(WHO)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    node.classList.add('drop-into');
  });
  node.addEventListener('dragleave', (e) => {
    if (!node.contains(e.relatedTarget as Node)) node.classList.remove('drop-into');
  });
  node.addEventListener('drop', (e) => {
    const who = e.dataTransfer?.getData(WHO);
    node.classList.remove('drop-into');
    if (!who) return;
    e.preventDefault();
    e.stopPropagation();
    putIn(id, who);
  });
}

/** ✕ on a shell: asks once, on the button itself. */
function closeButton(id: string) {
  const b = el('button', 'shell-close', '✕');
  b.title = 'Close this shell for good (whatever runs in it stops)';
  let sure = 0;
  b.onclick = (e) => {
    e.stopPropagation();
    if (Date.now() - sure > 3000) {
      sure = Date.now();
      b.textContent = 'close? ✕';
      b.classList.add('sure');
      window.setTimeout(() => {
        if (!b.isConnected) return;
        b.textContent = '✕';
        b.classList.remove('sure');
      }, 3000);
      return;
    }
    removeShell(id);
  };
  // pressing it isn't the start of a drag
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  return b;
}

/** What a shell's tab and bar call it: its number, and who it's showing. */
function shellLabel(id: string) {
  const n = wanted().indexOf(id) + 1;
  const who = shellIds?.includes(id) ? shellFor(id).viewing : null;
  return { n, text: `$ shell ${n}`, who: who ? nameOf(who) ?? null : null };
}

/** When a drag last ended: the click that follows it isn't a zoom. */
let droppedAt = 0;

/** Press and drag a terminal (in the overview) to move it among the others in its row. */
function draggable(box: HTMLElement) {
  box.addEventListener('pointerdown', (e) => {
    if (zoomed || e.button !== 0) return;
    const sx = e.clientX, sy = e.clientY;
    let lifted = false;
    let target: HTMLElement | null = null;
    let before = false;
    const mark = () => {
      document.querySelectorAll('.tile.drop-before, .tile.drop-after').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
      target?.classList.add(before ? 'drop-before' : 'drop-after');
    };
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!lifted) {
        if (Math.hypot(dx, dy) < DRAG_PX) return;
        lifted = true;
        box.classList.add('lifted');
        box.style.pointerEvents = 'none';
        document.body.classList.add('dragging-tile');
      }
      box.style.transform = `translate(${dx}px, ${dy}px) scale(1.02)`;
      const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.tile') ?? null;
      target = under && under !== box ? under : null;
      if (target) {
        const r = target.getBoundingClientRect();
        before = ev.clientX < r.left + r.width / 2;
      }
      mark();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!lifted) return;
      droppedAt = Date.now();
      const drop = target;
      target = null;
      mark();
      document.body.classList.remove('dragging-tile');
      box.classList.remove('lifted');
      box.style.pointerEvents = '';
      box.style.transform = '';
      if (!drop) return;
      animate(() => {
        drop.parentElement!.insertBefore(box, before ? drop : drop.nextSibling);
        arranged = [...grid().querySelectorAll<HTMLElement>(':scope > .tile')].map((t) => t.dataset.key!);
        try {
          localStorage.setItem(ORDER_KEY, JSON.stringify(arranged));
        } catch {
          // not remembered: fine
        }
        tabsKey = '';
        renderTabs();
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

/** What uses the plan: someone thinking, reading, writing, running or talking. Idle, done or waiting on you costs nothing. */
const SPENDING: AgentActivity[] = ['thinking', 'reading', 'writing', 'running', 'talking'];
const spending = (a: AgentView) => SPENDING.includes(a.activity);

/** Everyone in a:<agent> or t:<team>. */
function peopleIn(key: string) {
  if (key.startsWith('a:')) return agents.filter((a) => a.id === key.slice(2));
  const t = teams.find((x) => x.id === key.slice(2));
  return t ? agents.filter((a) => a.id === t.manager || t.workers.includes(a.id)) : [];
}

/** Whether a shell is using the plan right now, in words, for its bar. */
function costOf(id: string): { text: string; hot: boolean; tip: string } {
  const s = shellFor(id);
  if (s.claudeRunning) return { text: '● Claude Code open · uses your plan when you talk to it', hot: true, tip: 'Claude Code is running here. It only uses your plan while it answers you. /exit or Ctrl+C ends it.' };
  const who = s.viewing;
  if (!who) return { text: '○ plain shell · free', hot: false, tip: 'A normal terminal. Commands here never touch your Claude plan; only typing claude does.' };
  const busy = peopleIn(who).filter(spending);
  if (!busy.length) return { text: '○ idle · free', hot: false, tip: 'Nobody here is working, so nothing is being used. Sending them a message starts work, which uses your plan.' };
  const names = busy.map((a) => a.name).join(', ');
  return { text: `● ${names} working · using your plan`, hot: true, tip: `${names} ${busy.length === 1 ? 'is' : 'are'} working, which uses your plan. The ■ stop button in their terminal stops them; Settings → Pace & usage makes everyone cheaper.` };
}

function sync() {
  if (!on) return;
  if (!shellIds) return void loadShells();
  const want = wanted();
  const keys = new Set(want);
  for (const [key, t] of tiles) {
    if (keys.has(key)) continue;
    t.box.remove();
    tiles.delete(key);
  }
  for (const id of want) {
    if (tiles.has(id)) continue;
    const box = el('div', 'tile shell-tile');
    box.dataset.key = id;
    box.style.setProperty('view-transition-name', `tile-${id.replace(/[^\w-]/g, '-')}`);
    // in the overview a click anywhere on it zooms in; a drag moves it
    box.addEventListener('click', () => Date.now() - droppedAt > 250 && zoomed !== id && zoom(id), true);
    draggable(box);
    dropTarget(box, id);
    const bar = el('header', 'term-bar');
    const title = el('span', 'term-tab');
    const cost = el('span', 'shell-cost');
    bar.append(title, cost, el('span', 'shell-tip', 'drag a team or person here · type claude for Claude Code'), closeButton(id));
    box.append(bar);
    grid().append(box);
    mountShell(box, id);
    tiles.set(id, { key: id, box, title, cost });
  }
  // keep them in the same order as the tabs
  const boxes = want.map((id) => tiles.get(id)!.box);
  const shown = [...grid().querySelectorAll(':scope > .tile')];
  if (boxes.some((b, i) => shown[i] !== b)) grid().append(...boxes);
  if (zoomed && !tiles.has(zoomed)) zoomed = null;
  byId('deck-empty').hidden = tiles.size > 0;
  layout();
  renderTabs();
  renderSide();
  renderStatus();
}

function layout() {
  grid().classList.toggle('zoomed', !!zoomed);
  for (const t of tiles.values()) {
    t.box.classList.toggle('big', t.key === zoomed);
    const who = shellFor(t.key).viewing;
    t.box.classList.toggle('need', !!who && needs(who));
    const { text, who: name } = shellLabel(t.key);
    t.title.textContent = name ? `${text} · ${name}` : text;
    const c = costOf(t.key);
    t.cost.textContent = c.text;
    t.cost.title = c.tip;
    t.cost.classList.toggle('hot', c.hot);
  }
  byId('deck-out').hidden = !zoomed;
}

/** Waiting on the owner: someone (a:<agent>) or someone in the team (t:<team>) has a hand up. */
function needs(key: string) {
  const ids = key.startsWith('a:') ? [key.slice(2)] : (() => {
    const t = teams.find((x) => x.id === key.slice(2));
    return t ? [t.manager, ...t.workers] : [];
  })();
  return approvals.some((p) => ids.includes(p.id)) || agents.some((a) => ids.includes(a.id) && !!a.status.pitch);
}

function zoom(key: string | null) {
  if (key === zoomed) return;
  animate(() => {
    zoomed = key;
    layout();
    renderTabs();
  });
  if (key) window.setTimeout(() => shellFor(key).focus(), 30);
}

/** Tabs in order, so Alt + a number jumps to one, tmux style. */
let order: (string | null)[] = [null];

function tab(key: string | null, label: string, dot?: string, title?: string) {
  const b = el('button', `deck-tab${zoomed === key ? ' on' : ''}`);
  b.setAttribute('role', 'tab');
  b.setAttribute('aria-selected', String(zoomed === key));
  const n = order.length;
  order.push(key);
  b.append(el('span', 'num', `${n}:`));
  if (dot) {
    const d = el('span', 'dot');
    d.style.background = dot;
    b.append(d);
  }
  b.append(el('span', undefined, label));
  if (zoomed === key) b.append(el('span', 'mark', '*'));
  const who = key ? shellFor(key).viewing : null;
  if (who && needs(who)) b.append(el('b', 'flag', '!'));
  if (n < 10) title = `${title ?? label} (Alt+${n})`;
  if (title) b.title = title;
  b.onclick = () => zoom(key);
  if (key) {
    dropTarget(b, key);
    b.oncontextmenu = (e) => {
      e.preventDefault();
      shellMenu(key, e.clientX, e.clientY);
    };
  }
  return b;
}

/** A small menu at the mouse; closes on a click elsewhere or Esc. */
function popMenu(items: HTMLElement[], x: number, y: number) {
  document.getElementById('deck-menu')?.remove();
  const menu = el('div', 'deck-menu');
  menu.id = 'deck-menu';
  menu.setAttribute('role', 'menu');
  menu.append(...items);
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 4)}px`;
  const away = (e: Event) => {
    if (e instanceof KeyboardEvent ? e.key !== 'Escape' : menu.contains(e.target as Node)) return;
    menu.remove();
    window.removeEventListener('pointerdown', away, true);
    window.removeEventListener('keydown', away, true);
  };
  window.addEventListener('pointerdown', away, true);
  window.addEventListener('keydown', away, true);
  return menu;
}

/** A menu item that asks once ("Sure?") before it acts. */
function sureButton(label: string, title: string, act: () => void) {
  const b = el('button', 'danger', label);
  b.title = title;
  let sure = false;
  b.onclick = () => {
    if (!sure) {
      sure = true;
      b.textContent = `Sure? ${label}`;
      return;
    }
    document.getElementById('deck-menu')?.remove();
    act();
  };
  return b;
}

function menuButton(label: string, act: () => void) {
  const b = el('button', undefined, label);
  b.onclick = () => {
    document.getElementById('deck-menu')?.remove();
    act();
  };
  return b;
}

/** Right-click on a shell's tab. */
function shellMenu(id: string, x: number, y: number) {
  const s = shellFor(id);
  const items = [menuButton('Open', () => zoom(id))];
  if (s.viewing) items.push(menuButton('Back to the shell', () => s.detach()));
  items.push(sureButton('Close shell', 'Ends it for good: whatever runs in it stops', () => removeShell(id)));
  popMenu(items, x, y);
}

/** Right-click on a team or person in the side list. */
function whoMenu(who: string, x: number, y: number) {
  const name = nameOf(who) ?? '';
  const person = who.startsWith('a:');
  const id = who.slice(2);
  popMenu([
    menuButton('Open in a shell', () => place(who)),
    menuButton('Open in a new shell', () => putIn(newShell(), who)),
    sureButton(person ? `Fire ${name}` : `Disband ${name}`, person ? `${name} stops, packs up and leaves. Their branches stay.` : 'Everyone goes back to working on their own.', () => bus.emit(person ? 'agent:fire' : 'team:disband', id)),
  ], x, y);
}

/** One team or person in the side list: drag onto a shell, click to open, right-click for more. */
function whoItem(who: string, label: string, dot: string | undefined, detail: string) {
  const b = el('button', `side-who${who.startsWith('t:') ? ' team' : ''}`);
  b.draggable = true;
  // files dropped on them open their terminal in a shell, with the package in the message box
  b.dataset.dropTo = who;
  if (dot) {
    const d = el('span', 'dot');
    d.style.background = dot;
    b.append(d);
  }
  b.append(el('span', 'side-name', label));
  if (needs(who)) b.append(el('b', 'flag', '!'));
  const at = wanted().find((id) => shellFor(id).viewing === who);
  if (at) b.append(el('span', 'side-at', `in ${wanted().indexOf(at) + 1}`));
  b.title = `${detail}\nDrag onto a shell to open their terminal there · click: open · right-click: more`;
  b.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData(WHO, who);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    document.body.classList.add('dragging-who');
  });
  b.addEventListener('dragend', () => {
    document.body.classList.remove('dragging-who');
    document.querySelectorAll('.drop-into').forEach((n) => n.classList.remove('drop-into'));
  });
  b.onclick = () => place(who);
  b.oncontextmenu = (e) => {
    e.preventDefault();
    whoMenu(who, e.clientX, e.clientY);
  };
  return b;
}

let sideKey = '';
/** The side list: every team, then everyone. */
function renderSide() {
  if (!on) return;
  const views = new Map(agents.map((a) => [a.id, a]));
  const key = JSON.stringify([teams.map((t) => [t.id, t.name, t.manager, t.workers]), agents.map((a) => [a.id, a.name, a.activity, a.status.phase, !!a.status.pitch]), approvals.map((p) => p.id), wanted().map((id) => shellFor(id).viewing)]);
  if (key === sideKey) return;
  sideKey = key;
  const parts: HTMLElement[] = [el('h5', undefined, 'Teams')];
  if (!teams.length) parts.push(el('p', 'side-none', 'none yet'));
  for (const t of teams) {
    const m = views.get(t.manager);
    parts.push(whoItem(`t:${t.id}`, t.name, m ? DOT[m.activity] : undefined, `${t.name}: ${1 + t.workers.length} people`));
  }
  parts.push(el('h5', undefined, 'People'));
  if (!agents.length) parts.push(el('p', 'side-none', 'nobody hired yet'));
  for (const a of agents) parts.push(whoItem(`a:${a.id}`, a.name, DOT[a.activity], `${a.name}: ${labelOf(a)}`));
  parts.push(el('p', 'side-tip', 'Drag onto a shell to open their terminal in it.'));
  byId('deck-side').replaceChildren(...parts);
}

let tabsKey = '';
function renderTabs() {
  const key = JSON.stringify([zoomed, wanted().map((id) => [id, shellFor(id).viewing]), teams.map((t) => [t.id, t.name]), agents.map((a) => [a.id, a.name, !!a.status.pitch]), approvals.map((p) => p.id)]);
  if (key === tabsKey) return;
  tabsKey = key;
  order = [];
  const parts: HTMLElement[] = [tab(null, 'all', undefined, 'Every shell at once')];
  for (const id of wanted()) {
    const { text, who } = shellLabel(id);
    parts.push(tab(id, who ? `${text} · ${who}` : text, undefined, who ? `Showing ${who}'s terminal` : 'Your shell (WSL)'));
  }
  const tabs = byId('deck-tabs');
  tabs.replaceChildren(...parts);
  tabs.querySelector('.deck-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderStatus();
}

/** The bottom line, like tmux's: who's doing what, and the time. */
function renderStatus() {
  if (!on) return;
  const count = (f: (a: AgentView) => boolean) => agents.filter(f).length;
  const pitches = count((a) => !!a.status.pitch);
  const n = shellIds?.length ?? 0;
  const burning = agents.filter(spending).length + (shellIds ?? []).filter((id) => shellFor(id).claudeRunning).length;
  const left = [`${n} shell${n === 1 ? '' : 's'}`, `${agents.length} agent${agents.length === 1 ? '' : 's'}`, `${teams.length} group${teams.length === 1 ? '' : 's'}`];
  if (pitches) left.push(`${pitches} pitch${pitches === 1 ? '' : 'es'} waiting`);
  if (approvals.length) left.push(`${approvals.length} need${approvals.length === 1 ? 's' : ''} you`);
  const five = limits?.windows?.five_hour;
  const plan = el('span', `deck-plan${burning ? ' hot' : ''}`, `${burning ? `● ${burning} using your plan` : '○ nothing using your plan'}${five ? ` · 5h ${Math.round(five.utilization * 100)}%` : ''}`);
  plan.title = 'Plain shells are free. Only agents at work, and Claude Code you start with claude, use your plan. The Usage panel has the details.';
  byId('deck-status-left').replaceChildren(el('b', undefined, '✻ office  '), plan, `  ${left.join(' · ')}`);
  byId('deck-status-right').textContent = `alt+n jump · esc back · ctrl+scroll zoom · t office   ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function setOn(next: boolean) {
  on = next;
  try {
    localStorage.setItem(KEY, on ? 'terminals' : 'office');
  } catch {
    // not remembered: fine
  }
  document.body.classList.toggle('deck-on', on);
  byId('view-toggle').classList.toggle('on', on);
  deck().hidden = !on;
  if (on) {
    // only terminals: the panels go away (the icons still open them) and come back on the way out
    stowed = NAMES.filter((n) => panels.isOpen(n));
    stowed.forEach((n) => panels.close(n));
    sync();
    return;
  }
  stowed.forEach((n) => panels.open(n));
  stowed = [];
  zoomed = null;
  for (const t of tiles.values()) t.box.remove();
  tiles.clear();
  tabsKey = '';
  sideKey = '';
}

/**
 * With many people the tabs run off the edge, so the bar can be dragged
 * sideways and the wheel scrolls it. A drag past a few pixels isn't a click,
 * so letting go over a tab doesn't jump to it.
 */
function dragScroll(bar: HTMLElement) {
  let startX = 0;
  let startScroll = 0;
  let id = -1;
  let dragged = false;
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || bar.scrollWidth <= bar.clientWidth) return;
    id = e.pointerId;
    startX = e.clientX;
    startScroll = bar.scrollLeft;
    dragged = false;
  });
  bar.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - startX;
    if (!dragged && Math.abs(dx) < 5) return;
    if (!dragged) {
      dragged = true;
      bar.setPointerCapture(id);
      bar.classList.add('dragging');
    }
    bar.scrollLeft = startScroll - dx;
  });
  const end = (e: PointerEvent) => {
    if (e.pointerId !== id) return;
    id = -1;
    bar.classList.remove('dragging');
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  // the click that ends a drag is swallowed before it reaches the tab
  bar.addEventListener('click', (e) => {
    if (!dragged) return;
    dragged = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  // a plain wheel scrolls the bar sideways (Ctrl + wheel stays zoom)
  bar.addEventListener('wheel', (e) => {
    if (e.ctrlKey || bar.scrollWidth <= bar.clientWidth) return;
    const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    bar.scrollLeft += d;
  }, { passive: false });
}

export function initDeck() {
  onDropTo((who) => {
    if (!on || !shellIds || !nameOf(who)) return null;
    place(who);
    return zoomed ? tiles.get(zoomed)?.box ?? null : null;
  });
  // the tab bar starts right of the icon bar, however wide that is
  const dockBar = byId('dock');
  new ResizeObserver(() => deck().style.setProperty('--dock-w', `${dockBar.offsetWidth}px`)).observe(dockBar);
  dragScroll(byId('deck-tabs'));
  byId('view-toggle').onclick = () => setOn(!on);
  byId('deck-out').onclick = () => zoom(null);
  byId('deck-group').onclick = () => bus.emit('team:new');
  byId('deck-new').onclick = () => on && shellIds && newShell();
  // the theme button names the theme it's on, and moves to the next
  const ICON: Record<TermTheme, string> = { normal: '◐ normal', purple: '▰ purple', night: '☾ night', light: '☀ light', retro: '▣ retro' };
  const themeBtn = byId('deck-theme');
  const showTheme = (t: TermTheme) => (themeBtn.textContent = ICON[t]);
  showTheme(savedTheme());
  themeBtn.onclick = () => bus.emit('theme', THEMES[(THEMES.indexOf(savedTheme()) + 1) % THEMES.length]);
  bus.on('theme', (t: TermTheme) => showTheme(t));
  bus.on('deck:out', () => zoom(null));
  // after everyone else has heard: a new group's terminal must already know the group, or it closes itself
  bus.on('agents', (views: AgentView[]) => {
    agents = views;
    queueMicrotask(sync);
  });
  bus.on('teams', (list: Team[]) => {
    teams = list;
    queueMicrotask(sync);
  });
  bus.on('usage:limits', (l: Limits) => {
    limits = l;
    renderStatus();
  });
  bus.on('approvals', (list: ApprovalView[]) => {
    approvals = list;
    if (!on) return;
    layout();
    renderTabs();
    renderSide();
  });
  // a shell started or stopped showing someone
  bus.on('shells:changed', () => {
    if (!on) return;
    layout();
    renderTabs();
    renderSide();
    renderStatus();
  });
  // "open their terminal" from anywhere opens it in a shell here
  bus.on('term:open', (id: string) => on && shellIds && agents.some((a) => a.id === id) && place(`a:${id}`));
  bus.on('term:team', (id: string) => on && shellIds && teams.some((t) => t.id === id) && place(`t:${id}`));

  // Ctrl + scroll: down zooms out, up zooms into the terminal under the mouse
  deck().addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.deltaY > 0) return zoom(null);
      const box = (e.target as HTMLElement).closest<HTMLElement>('.tile');
      if (box?.dataset.key) zoom(box.dataset.key);
    },
    { passive: false },
  );
  // T switches views (when not typing)
  window.setInterval(renderStatus, 15_000);
  window.addEventListener('keydown', (e) => {
    // Alt + number: straight to that tab, typing or not
    const digit = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
    if (on && digit && e.altKey && !e.ctrlKey && !e.metaKey) {
      const n = Number(digit[1]);
      if (n < order.length) {
        e.preventDefault();
        zoom(order[n]);
      }
      return;
    }
    const typing = (e.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]');
    if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 't' || e.key === 'T') setOn(!on);
    else if (on && e.key === 'Escape' && zoomed) zoom(null);
  });

  let saved = 'office';
  try {
    saved = localStorage.getItem(KEY) ?? 'office';
  } catch {
    // first run
  }
  if (saved === 'terminals') setOn(true);
}
