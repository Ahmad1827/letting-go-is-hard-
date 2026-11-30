import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { bus } from '../bus';
import type { Team } from '../agents/types';
import { el } from './dom';
import type { AgentView } from './hud';
import { dockTerm, type Term } from './terminal';

/**
 * The shells in the terminal view: real bash (in WSL on Windows), as many as
 * you open. They keep running when the app closes (see electron/shell.mjs)
 * and come back with their last output when it opens again; only closing one
 * in the app (or `exit` in it) ends it.
 *
 * A team or a person dragged onto a shell (or `claude <name>` typed in it)
 * shows their office terminal there, and stays until Ctrl+C or ✕ back to the
 * shell. `claude` on its own runs Claude Code in the current folder; Ctrl+C
 * ends that session.
 */

interface ShellBridge {
  list(): Promise<{ ok: boolean; error?: string; shells: { id: string; created: number }[] }>;
  start(id: string, cols: number, rows: number): Promise<{ ok: boolean; error?: string }>;
  close(id: string): Promise<void>;
  input(id: string, text: string): void;
  resize(id: string, cols: number, rows: number): void;
  names(id: string, names: string[]): void;
  stop(id: string): void;
  onData(cb: (id: string, data: Uint8Array) => void): void;
  onExit(cb: (id: string, code: number | null) => void): void;
}

export const shellBridge = () => (window as { office?: { shell?: ShellBridge } }).office?.shell;
const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '');
/** Who each shell is showing (a:<agent> or t:<team>), so it still does after a restart. */
const VIEWS_KEY = 'lgih.shell.views';

let agents: AgentView[] = [];
let teams: Team[] = [];

let views: Record<string, string> = {};
try {
  views = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '{}') ?? {};
} catch {
  views = {};
}
function saveViews() {
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(views));
  } catch {
    // not remembered: fine
  }
}

const CSS = (name: string) => getComputedStyle(document.body).getPropertyValue(name).trim();

/** The name of whoever `key` (a:<agent> or t:<team>) is, if they're still around. */
export function nameOf(key: string) {
  return key.startsWith('t:') ? teams.find((t) => t.id === key.slice(2))?.name : agents.find((a) => a.id === key.slice(2))?.name;
}

export class Shell {
  readonly root = el('div', 'shell-win');
  private readonly screen = el('div', 'shell-screen');
  private readonly over = el('div', 'shell-over');
  private readonly xt: Terminal;
  private readonly fit = new FitAddon();
  private started = false;
  /** Its bash ended (or never started): Enter starts it again. */
  private ended = false;
  /** Being closed for good: its ending is expected. */
  closing = false;
  /** Catching up on what it printed while the app was closed: escape sequences only update the state. */
  private replaying = false;
  /** Claude Code is running in it: Ctrl+C ends that session. */
  private cliOn = false;
  private get cli() {
    return this.cliOn;
  }
  private set cli(on: boolean) {
    if (on === this.cliOn) return;
    this.cliOn = on;
    bus.emit('shells:changed');
  }
  /** Claude Code itself is running in it (and so using the plan when you talk to it). */
  get claudeRunning() {
    return this.cliOn;
  }
  /** `claude <name>` is waiting in it (ends with Ctrl+C). */
  private waiting: string | null = null;
  /** Someone's office terminal shown over the shell. */
  private attached: { term: Term; key: string } | null = null;

  constructor(readonly id: string) {
    this.root.append(this.screen, this.over);
    this.over.hidden = true;
    this.xt = new Terminal({
      fontFamily: "'Cascadia Mono', 'Cascadia Code', 'JetBrains Mono', Consolas, 'DejaVu Sans Mono', monospace",
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      theme: this.theme(),
    });
    this.xt.loadAddon(this.fit);
    this.xt.open(this.screen);
    this.xt.attachCustomKeyEventHandler((e) => this.key(e));
    this.xt.onData((d) => {
      if (this.ended) {
        if (d.includes('\r')) void this.start();
        return;
      }
      shellBridge()?.input(this.id, d);
    });
    this.xt.onResize(({ cols, rows }) => shellBridge()?.resize(this.id, cols, rows));
    this.xt.parser.registerOscHandler(7337, (data) => this.osc(data));
    new ResizeObserver(() => this.refit()).observe(this.screen);
    this.over.addEventListener('keydown', (e) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C') && !window.getSelection()?.toString()) {
        e.preventDefault();
        e.stopPropagation();
        this.detach();
      }
    }, true);
    bus.on('theme', () => queueMicrotask(() => (this.xt.options.theme = this.theme())));
  }

  private theme() {
    return {
      background: CSS('--t-bg') || '#141413',
      foreground: CSS('--t-ink') || '#e3e1dc',
      cursor: CSS('--t-accent') || '#d77757',
      selectionBackground: CSS('--t-user') || '#2a2927',
    };
  }

  /** Who it's showing (a:<agent> or t:<team>), if anyone. */
  get viewing() {
    return this.attached?.key ?? null;
  }

  /** Copy and paste work as they do in Windows Terminal; Ctrl+C with Claude Code running ends it. */
  private key(e: KeyboardEvent) {
    if (e.type !== 'keydown') return true;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === 'c' && (e.shiftKey || this.xt.hasSelection())) {
      if (this.xt.hasSelection()) void navigator.clipboard.writeText(this.xt.getSelection());
      this.xt.clearSelection();
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && k === 'c' && this.cli) {
      shellBridge()?.stop(this.id);
      e.preventDefault();
      return false;
    }
    // let the browser paste (xterm hears the paste event)
    if (e.ctrlKey && k === 'v') return false;
    return true;
  }

  private osc(data: string) {
    const [kind, arg] = data.split(';');
    if (kind === 'cli') this.cli = arg === '1';
    else if (kind === 'live') this.caughtUp();
    else if (kind === 'attach') {
      this.waiting = arg || null;
      if (arg && !this.replaying) this.attachName(arg);
    }
    return true;
  }

  /** Up to date with what it printed while the app was closed: show whoever it was showing then. */
  private caughtUp() {
    this.replaying = false;
    const saved = views[this.id];
    if (saved && nameOf(saved)) this.show(saved);
    else if (this.waiting) this.attachName(this.waiting);
  }

  /** `claude <name>` was typed. */
  private attachName(want: string) {
    const team = teams.find((t) => norm(t.name) === want);
    const agent = team ? undefined : agents.find((a) => norm(a.name) === want);
    if (!team && !agent) {
      this.xt.write(`\r\nNobody called ${want} works here any more.\r\n`);
      this.waiting = null;
      shellBridge()?.input(this.id, '\x03');
      return;
    }
    this.show(agent ? `a:${agent.id}` : `t:${team!.id}`);
  }

  /** Show someone's (a:<agent>) or a team's (t:<team>) office terminal in this shell. */
  show(key: string) {
    const name = nameOf(key);
    if (!name) return;
    this.attached?.term.close();
    this.over.replaceChildren();
    const term = dockTerm(this.over, key.startsWith('a:') ? key.slice(2) : null, key.startsWith('t:') ? key.slice(2) : null, `shell-${this.id}`);
    this.attached = { term, key };
    views[this.id] = key;
    saveViews();
    const hint = el('div', 'shell-hint');
    const back = el('button', 'shell-back', '✕ back to the shell');
    back.title = 'Ctrl+C does the same';
    back.onclick = (e) => {
      e.stopPropagation();
      this.detach();
    };
    hint.append(el('b', undefined, name), el('span', undefined, ' · Ctrl+C back to the shell'), back);
    this.over.prepend(hint);
    this.over.hidden = false;
    bus.emit('shells:changed');
    window.setTimeout(() => term.focus(), 30);
  }

  /** Back to the shell; a waiting `claude <name>` is interrupted. */
  detach() {
    if (!this.attached) return;
    this.attached.term.close();
    this.attached = null;
    delete views[this.id];
    saveViews();
    this.over.hidden = true;
    this.over.replaceChildren();
    if (this.waiting) {
      this.waiting = null;
      shellBridge()?.input(this.id, '\x03');
    }
    bus.emit('shells:changed');
    this.focus();
  }

  /** Their terminal closed itself (fired, team disbanded): back to the shell. */
  check() {
    if (this.attached && !this.attached.term.alive) return this.detach();
    // the office wasn't loaded yet when it caught up: show them now
    const saved = views[this.id];
    if (!this.attached && !this.replaying && saved && nameOf(saved)) this.show(saved);
  }

  refit() {
    if (!this.screen.isConnected || !this.screen.offsetWidth) return;
    try {
      this.fit.fit();
    } catch {
      // not laid out yet
    }
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.ended = false;
    const b = shellBridge();
    if (!b) {
      this.xt.write('The shell only runs in the desktop app.\r\n');
      return;
    }
    this.refit();
    // whatever it printed comes again from the start
    this.xt.reset();
    this.replaying = true;
    this.cli = false;
    this.waiting = null;
    const res = await b.start(this.id, this.xt.cols, this.xt.rows);
    if (!res.ok) {
      this.started = false;
      this.ended = true;
      this.replaying = false;
      this.xt.write(`Couldn't start the shell: ${res.error}\r\n\x1b[2mPress Enter to try again.\x1b[0m\r\n`);
      return;
    }
    sendNames(this);
  }

  exited() {
    this.started = false;
    this.cli = false;
    this.replaying = false;
    if (this.closing) return;
    this.ended = true;
    if (this.attached) this.detach();
    this.xt.write('\r\n\x1b[2m(shell ended) Enter starts a new one here, or close the tab.\x1b[0m\r\n');
    bus.emit('shells:changed');
  }

  write(data: Uint8Array) {
    this.xt.write(data);
  }

  focus() {
    if (this.attached) this.attached.term.focus();
    else this.xt.focus();
  }

  dispose() {
    this.attached?.term.close();
    this.xt.dispose();
    this.root.remove();
    delete views[this.id];
    saveViews();
  }
}

const shells = new Map<string, Shell>();
let wired = false;

function sendNames(only?: Shell) {
  const names = [...new Set([...agents.map((a) => a.name), ...teams.map((t) => t.name)].map(norm))];
  for (const s of only ? [only] : shells.values()) shellBridge()?.names(s.id, names);
}

/** Shell `id`, made (and started) the first time it's asked for. */
export function shellFor(id: string) {
  let s = shells.get(id);
  if (s) return s;
  if (!wired) {
    wired = true;
    shellBridge()?.onData((sid, data) => shells.get(sid)?.write(data));
    shellBridge()?.onExit((sid) => shells.get(sid)?.exited());
  }
  s = new Shell(id);
  shells.set(id, s);
  return s;
}

/** Put shell `id` into `parent` (it keeps running when taken out again). */
export function mountShell(parent: HTMLElement, id: string) {
  const s = shellFor(id);
  parent.append(s.root);
  void s.start();
  requestAnimationFrame(() => s.refit());
  return s;
}

/** The shells still running from before (oldest first), or null if that can't be asked. */
export async function runningShells(): Promise<string[] | null> {
  const b = shellBridge();
  if (!b) return null;
  try {
    const res = await b.list();
    return res.ok ? res.shells.map((s) => s.id) : null;
  } catch {
    return null;
  }
}

export const newShellId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Close shell `id` for good: its bash and whatever is running in it end. */
export function closeShell(id: string) {
  const s = shells.get(id);
  if (s) {
    s.closing = true;
    s.dispose();
    shells.delete(id);
  }
  void shellBridge()?.close(id);
}

bus.on('agents', (list: AgentView[]) => {
  const before = agents.map((a) => a.name).join();
  agents = list;
  if (agents.map((a) => a.name).join() !== before) sendNames();
  queueMicrotask(() => shells.forEach((s) => s.check()));
});
bus.on('teams', (list: Team[]) => {
  teams = list;
  sendNames();
  queueMicrotask(() => shells.forEach((s) => s.check()));
});
