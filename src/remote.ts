// The office as the terminal sees it: requests from `lgih` (and the MCP server
// built on it) come in through the app (electron/remote.mjs), are carried out
// with the same messages the panels send, and what happens in the office goes
// back out as events. Nothing here does anything the app's own buttons can't.
import { bus } from './bus';
import { harnessName, poolOfEngine } from './agents/pools';
import { readingOf, type Paced, type PaceReading } from './agents/pacer';
import { knobsFor, paceOf, PLANS, STYLES, type PacerMode, type Plan, type Style } from './agents/pace';
import { engineIn } from './agents/crew';
import { engineLine, QUICK, quickAdd, quickSignIn, type QuickRunner } from './ui/quickadd';
import { OWNER } from './owner';
import { LABEL, type AgentView, type ApprovalView, type PitchView } from './ui/hud';
import type { Decision, Settings, SkillInfo, Team, TermEntry } from './agents/types';

interface RemoteBridge {
  onCall(cb: (cid: number, method: string, params: Record<string, unknown>) => void): void;
  reply(cid: number, ok: boolean, value: unknown): void;
  event(name: string, data: unknown): void;
}
const remote = (window as { office?: { remote?: RemoteBridge } }).office?.remote;

// ---------------------------------------------------------------- what the office last said

let agents: AgentView[] = [];
let approvals: ApprovalView[] = [];
let pitch: PitchView | null = null;
let queue: string[] = [];
let teams: Team[] = [];
let settings: Settings | null = null;
/** Jobs shipped, once the office has said (null until then, so the count it starts with isn't news). */
let shipped: number | null = null;
let autoApprove = false;
let pace: { readings: Partial<Record<Paced, PaceReading>>; mode: PacerMode } | null = null;

/** A request the office can't carry out, said the way the terminal shows it. */
class Refused extends Error {}

const norm = (s: string) => s.trim().toLowerCase();

/** Someone by id or name, or the start of a name only one person's starts with. */
function agentOf(who: unknown): AgentView {
  const key = norm(String(who ?? ''));
  if (!key) throw new Refused('Say who: an agent’s name.');
  const exact = agents.find((a) => a.id === key || norm(a.name) === key);
  if (exact) return exact;
  const starts = agents.filter((a) => norm(a.name).startsWith(key));
  if (starts.length === 1) return starts[0];
  if (starts.length > 1) throw new Refused(`“${who}” could be ${starts.map((a) => a.name).join(' or ')}.`);
  throw new Refused(`Nobody called “${who}” works here${agents.length ? ` (there’s ${agents.map((a) => a.name).join(', ')})` : ' yet: hire someone first'}.`);
}

/** A team by id or name (or its start), or null if nothing is called that. */
function teamOf(what: unknown): Team | null {
  const key = norm(String(what ?? ''));
  if (!key) return null;
  return teams.find((t) => t.id === key || norm(t.name) === key) ?? (teams.filter((t) => norm(t.name).startsWith(key)).length === 1 ? teams.find((t) => norm(t.name).startsWith(key))! : null);
}

/** An engine by id or name. */
function engineOf(what: unknown) {
  const key = norm(String(what ?? ''));
  const e = settings?.engines.find((x) => x.id === key || norm(x.name) === key);
  if (!e) throw new Refused(`No engine called “${what}” (there’s ${settings?.engines.map((x) => x.name).join(', ') ?? 'none'}).`);
  return e;
}

const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

/** One agent as a line of the status: what they're doing, on what, for whom. */
function summary(a: AgentView) {
  const team = a.team ? teams.find((t) => t.id === a.team) : undefined;
  const eng = settings?.engines.find((e) => e.id === a.status.engine);
  return {
    id: a.id,
    name: a.name,
    activity: a.activity,
    doing: LABEL[a.activity] ?? a.activity,
    detail: a.detail,
    task: a.task,
    phase: a.status.phase,
    since: a.status.since,
    project: a.status.project,
    branch: a.status.branch,
    engine: eng?.name ?? a.status.engine,
    engineId: a.status.engine,
    harness: eng ? harnessName(eng) : 'Claude Code',
    model: a.model,
    /** The model that last answered, and one that answered instead of the picked one. */
    answeredBy: a.status.answeredBy ?? null,
    wrongModel: a.status.wrongModel ?? null,
    skills: a.skills,
    ideas: a.status.ideas,
    team: team?.name ?? null,
    role: a.role ?? null,
    tokens: a.usage?.tokens ?? 0,
    /** This turn's tokens so far, climbing as they work. */
    turn: a.usage?.turn ?? 0,
    needsYou: approvals.some((p) => p.id === a.id) || pitch?.id === a.id,
    pitch: a.status.pitch ? { title: a.status.pitch.title, project: a.status.pitch.project } : null,
    lastLine: a.term.length ? a.term[a.term.length - 1].n : -1,
  };
}

function approvalsView() {
  return approvals.map((p) => ({ agent: p.id, name: p.name, detail: p.detail, ask: p.ask ?? null }));
}

function pitchView() {
  return pitch ? { agent: pitch.id, name: pitch.name, idea: pitch.idea } : null;
}

function teamsView() {
  return teams.map((t) => ({ id: t.id, name: t.name, manager: nameOf(t.manager), workers: t.workers.map(nameOf), task: t.task ?? null }));
}

function status() {
  const pools = settings ? [...new Set(agents.map((a) => poolOfEngine(settings!, a.status.engine)))].filter((p) => p !== 'free') : [];
  return {
    agents: agents.map(summary),
    teams: teamsView(),
    approvals: approvalsView(),
    pitch: pitchView(),
    queue,
    shipped: shipped ?? 0,
    autoApprove,
    pitches: settings?.pitches === true,
    keepWarm: settings?.keepWarm ?? { on: false, minutes: 55, hours: 12 },
    pacer: pace ? { mode: pace.mode, pools: Object.fromEntries((pools as Paced[]).map((p) => [p, readingOf(p)])) } : null,
    projectsRoot: settings?.projectsRoot ?? null,
  };
}

/** A message as the agent reads it: about the project the terminal is in, if it said. */
/**
 * A message as the agent reads it: about the folder the terminal is in, if it
 * said. That folder is where the work happens (the office keeps it, see
 * RealCrew.workHere): a pitch block names it by its full path.
 */
function withProject(text: string, project?: unknown) {
  if (!project) return text;
  const where = String(project);
  bus.emit('project:here', where);
  return `(This is about the project at ${where}, the folder ${OWNER} has open in the terminal. Work there, in that folder itself; in a pitch block, "project" is "${where}".)\n\n${text}`;
}

/** Wait for something the office does next, or give up. */
function next<T>(event: string, pick: (...args: never[]) => T | undefined, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const on = (...args: never[]) => {
      const v = pick(...args);
      if (v === undefined) return;
      bus.off(event, on);
      clearTimeout(timer);
      resolve(v);
    };
    const timer = window.setTimeout(() => {
      bus.off(event, on);
      resolve(undefined);
    }, ms);
    bus.on(event, on);
  });
}

/** How to pick someone's conversation up yourself in a terminal (electron/resume.mjs), or why there's no way to. */
type Resume = { command: string; note?: string };
async function resumeOf(a: AgentView): Promise<Resume> {
  const office = (window as { office?: { agents?: { resume?(engine: string, session: unknown, model: string): Promise<Resume> } } }).office;
  if (!a.status.session) return { command: '', note: 'They have no conversation yet.' };
  return (await office?.agents?.resume?.(a.status.engine, a.status.session, a.status.ranOn ?? a.model ?? '')) ?? { command: '', note: 'The office can’t say.' };
}

// ---------------------------------------------------------------- settings, from the terminal

/** A setting the terminal's panel shows as a row and steps through with ←→. */
type Row = { key: string; label: string; value: string | boolean; options: [string | boolean, string][]; hint?: string };

const ON_OFF = (on: string, off: string): [boolean, string][] => [[false, off], [true, on]];
const planEngine = (s: Settings, runner: string) => s.engines.some((e) => e.runner === runner && (e.auth ?? 'plan') === 'plan' && !e.ownLogin);

/**
 * The settings the terminal can change, each with its choices: the ones that
 * matter day to day (the app's Settings window has the rest). The office says
 * what the rows are, so the terminal only shows them.
 */
function settingsView(s: Settings) {
  const def = engineIn(s, s.defaultEngine);
  const rows: Row[] = [
    { key: 'defaultEngine', label: 'New hires work in', value: def.id, options: s.engines.map((e) => [e.id, e.name]) },
    { key: 'defaultModel', label: 'New hires use', value: s.defaultModel ?? '', options: def.models.map((m) => [m.id, m.label]) },
    {
      key: 'approvals',
      label: 'Approvals',
      value: s.approvals,
      options: [['auto', 'auto mode: only risky things ask'], ['ask', 'ask me before anything changes files'], ['full', 'full access: nothing is asked']],
      hint: s.approvals === 'full' ? 'Full access: agents can do anything on this PC, deleting files included.' : undefined,
    },
    { key: 'pitches', label: 'Before they start', value: s.pitches === true, options: ON_OFF('it waits for my OK (pitches)', 'they start straight away') },
    { key: 'plan', label: 'Your Claude plan', value: s.plan, options: (Object.keys(PLANS) as Plan[]).map((p) => [p, PLANS[p].label]), hint: PLANS[s.plan]?.hint },
    {
      key: 'pace',
      label: 'Pace',
      value: s.pace,
      options: [...(Object.keys(STYLES) as Style[]).map((st): [string, string] => [st, STYLES[st].label]), ...(s.pace === 'custom' ? [['custom', 'custom (set in the app)'] as [string, string]] : [])],
      hint: s.pace in STYLES ? STYLES[s.pace as Style].hint : 'Your own mix, set in the app’s Settings → Pace & usage.',
    },
    { key: 'leanAll', label: 'Everyone works lean', value: !!s.leanAll, options: ON_OFF('on: only what they need, short messages', 'off') },
    { key: 'keepWarm', label: 'Keep idle caches warm', value: !!s.keepWarm?.on, options: ON_OFF(`on (${s.keepWarm?.minutes ?? 55} min, up to ${s.keepWarm?.hours ?? 12} h)`, 'off') },
    {
      key: 'onClose',
      label: 'Closing the window',
      value: s.onClose,
      options: [['ask', 'ask me'], ['finish', 'let them finish'], ['stop', 'stop them and close'], ['hide', 'keep running in the background']],
    },
  ];
  return {
    engines: s.engines.map((e) => ({ id: e.id, line: engineLine(e), runner: e.runner ?? null, default: e.id === def.id })),
    quick: (Object.keys(QUICK) as QuickRunner[]).map((runner) => ({ runner, label: QUICK[runner], has: planEngine(s, runner) })),
    rows,
  };
}

/** One setting changed as the app's Settings window would change it; the rest stay. */
function changed(s: Settings, key: string, value: unknown): Settings {
  const row = settingsView(s).rows.find((r) => r.key === key);
  if (!row) throw new Refused(`No setting called “${key}” here (the app’s Settings window has the rest).`);
  if (!row.options.some(([v]) => v === value)) throw new Refused(`“${String(value)}” isn’t one of: ${row.options.map(([, l]) => l).join(', ')}.`);
  const next = structuredClone(s);
  switch (key) {
    case 'defaultEngine':
      next.defaultEngine = String(value);
      next.defaultModel = '';
      break;
    case 'plan':
      next.plan = value as Plan;
      // picking another plan resizes the style's knobs for it
      if (next.pace !== 'custom') Object.assign(next, knobsFor(next.plan, next.pace as Style));
      break;
    case 'pace':
      if (value === 'custom') break;
      Object.assign(next, knobsFor(next.plan, value as Style), { pace: value });
      break;
    case 'leanAll':
      next.leanAll = !!value;
      next.pace = paceOf(next);
      break;
    case 'keepWarm':
      next.keepWarm = { ...(next.keepWarm ?? { minutes: 55, hours: 12 }), on: !!value };
      break;
    default:
      (next as unknown as Record<string, unknown>)[key] = value;
  }
  return next;
}

/** Save, and answer with the settings once the office has them (the app may adjust what's saved). */
async function saved(wanted: Settings) {
  const got = next('settings', (s: Settings) => s, 5000);
  bus.emit('settings:save', wanted);
  return settingsView((await got) ?? wanted);
}

// ---------------------------------------------------------------- what the terminal can ask

type Params = Record<string, unknown>;
const METHODS: Record<string, (p: Params) => unknown> = {
  status,

  /** The last lines of someone's terminal. */
  log(p) {
    const a = agentOf(p.agent);
    const n = Math.min(500, Math.max(1, Number(p.lines) || 40));
    return { agent: a.id, name: a.name, status: summary(a), term: a.term.slice(-n) };
  },

  /** A message to someone, or to a team (its manager decides what happens next). */
  say(p) {
    const text = String(p.text ?? '').trim();
    if (!text) throw new Refused('Say what: the message is empty.');
    const team = teamOf(p.to);
    if (team) {
      const only = Array.isArray(p.only) ? (p.only as unknown[]).map((w) => agentOf(w).id) : undefined;
      bus.emit('team:say', { id: team.id, text: withProject(text, p.project), only });
      return { to: team.name, team: true };
    }
    const a = agentOf(p.to);
    bus.emit('agent:say', { id: a.id, text: withProject(text, p.project) });
    return { to: a.name, agent: a.id };
  },

  /** Someone new on the floor (on an engine and model, if asked), with a first job if given one. */
  async hire(p) {
    const engine = p.engine ? engineOf(p.engine).id : undefined;
    const id = await new Promise<string | null>((done) => bus.emit('hire', { engine, model: p.model ? String(p.model) : undefined, done }));
    if (!id) throw new Refused('The floor is full: let someone go first.');
    // they walk in from the elevator first: the job waits until they're on the books
    if (!agents.some((a) => a.id === id)) await next('agents', (views: AgentView[]) => (views.some((v) => v.id === id) ? true : undefined), 15_000);
    const task = String(p.task ?? '').trim();
    if (task) bus.emit('agent:say', { id, text: withProject(task, p.project) });
    return { agent: id, name: nameOf(id) };
  },

  /** How to pick someone's conversation up yourself; everyone's, without a name. */
  async resume(p) {
    const list = p.agent ? [agentOf(p.agent)] : agents.filter((a) => a.status.session);
    return Promise.all(list.map(async (a) => ({ agent: a.id, name: a.name, ...(await resumeOf(a)) })));
  },

  /** Let someone go: the command to pick their conversation up comes back, since the office forgets it. */
  async fire(p) {
    const a = agentOf(p.agent);
    const resume = await resumeOf(a);
    bus.emit('agent:fire', a.id);
    return { agent: a.id, name: a.name, resume };
  },
  /**
   * Put someone on hold. `self`: the owner is picking their conversation up in
   * a terminal, so the office stays out of it until they're reopened.
   */
  async hold(p) {
    const a = agentOf(p.agent);
    const resume = await resumeOf(a);
    bus.emit('agent:hold', { id: a.id, on: true, why: p.why ? String(p.why) : undefined });
    return { agent: a.id, name: a.name, resume };
  },
  reopen(p) {
    const a = agentOf(p.agent);
    bus.emit('agent:hold', { id: a.id, on: false });
    return { agent: a.id, name: a.name };
  },
  async stop(p) {
    const a = agentOf(p.agent);
    bus.emit('agent:stop', a.id);
    return { agent: a.id, name: a.name, resume: await resumeOf(a) };
  },

  /** Yes or no to what someone is waiting on you for (running something, or a plugin). */
  approve: (p) => decideAsk(p, true),
  deny: (p) => decideAsk(p, false),
  /** Answers to the questions someone asked, by question (or by its number, from 1). */
  answer(p) {
    const a = agentOf(p.agent);
    const ask = approvals.find((x) => x.id === a.id)?.ask;
    if (ask?.kind !== 'question') throw new Refused(`${a.name} hasn’t asked you anything.`);
    const given = (p.answers ?? {}) as Record<string, string>;
    const answers: Record<string, string> = {};
    ask.questions.forEach((q, i) => {
      const v = given[q.question] ?? given[String(i + 1)] ?? given[q.header ?? ''];
      if (v === undefined) return;
      // a number picks an option, anything else is a typed answer
      const pick = /^\d+$/.test(String(v)) ? q.options[Number(v) - 1]?.label : undefined;
      answers[q.question] = pick ?? String(v);
    });
    if (!Object.keys(answers).length) throw new Refused(`Answer ${a.name}’s question${ask.questions.length > 1 ? 's' : ''}: ${ask.questions.map((q, i) => `${i + 1}. ${q.question}`).join(' ')}`);
    bus.emit('approval:answer', { id: a.id, answers });
    return { agent: a.id, name: a.name, answers };
  },

  /** The pitch in the office (or someone's in line): approve, reject, or do this instead. */
  pitch(p) {
    const a = p.agent ? agentOf(p.agent) : pitch ? agentOf(pitch.id) : null;
    if (!a) throw new Refused('Nobody is pitching right now.');
    const kind = String(p.decision ?? '');
    let decision: Decision;
    if (kind === 'approve' || kind === 'reject') decision = { kind };
    else if (kind === 'instead') {
      const text = String(p.text ?? '').trim();
      if (!text) throw new Refused('Say what to do instead.');
      decision = { kind: 'instead', text };
    } else throw new Refused('Decide: approve, reject, or instead with what to do.');
    if (pitch?.id !== a.id && !a.status.pitch) throw new Refused(`${a.name} has nothing to pitch.`);
    bus.emit('pitch:decide', { id: a.id, decision });
    return { agent: a.id, name: a.name, decision: kind };
  },

  /** A team: a manager and workers, with a task or (without one) the manager pitches. */
  'team.create'(p) {
    const manager = agentOf(p.manager);
    const workers = ((p.workers as unknown[]) ?? []).map((w) => agentOf(w));
    if (!workers.length) throw new Refused('A team needs at least one worker besides the manager.');
    const name = String(p.name ?? '').trim() || `${manager.name}’s team`;
    bus.emit('team:create', { name, manager: manager.id, workers: workers.map((w) => w.id), task: p.task ? withProject(String(p.task), p.project) : undefined });
    return { team: name, manager: manager.name, workers: workers.map((w) => w.name) };
  },
  'team.disband'(p) {
    const t = teamOf(p.team);
    if (!t) throw new Refused(`No team called “${p.team}”.`);
    bus.emit('team:disband', t.id);
    return { team: t.name };
  },
  'team.join'(p) {
    const a = agentOf(p.agent);
    const t = teamOf(p.team);
    if (!t) throw new Refused(`No team called “${p.team}”.`);
    bus.emit('team:join', { id: a.id, team: t.id, role: p.role === 'manager' ? 'manager' : 'worker' });
    return { agent: a.name, team: t.name };
  },
  'team.leave'(p) {
    const a = agentOf(p.agent);
    bus.emit('team:leave', a.id);
    return { agent: a.name };
  },

  model(p) {
    const a = agentOf(p.agent);
    bus.emit('agent:model', { id: a.id, model: String(p.model ?? '') });
    return { agent: a.name, model: String(p.model ?? '') };
  },
  engine(p) {
    const a = agentOf(p.agent);
    const e = engineOf(p.engine);
    bus.emit('agent:engine', { id: a.id, engine: e.id });
    return { agent: a.name, engine: e.name };
  },
  ideas(p) {
    const a = agentOf(p.agent);
    bus.emit('agent:ideas', { id: a.id, on: !!p.on });
    return { agent: a.name, ideas: !!p.on };
  },
  /** Pitches on (what they'd start on waits for an OK) or off (they start straight away; whatever's waiting starts). */
  pitches(p) {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    const on = !!p.on;
    bus.emit('settings:save', { ...settings, pitches: on });
    return { pitches: on };
  },
  /** Keeping idle agents' caches warm (off by default), and optionally when and for how long. */
  warm(p) {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    const was = settings.keepWarm ?? { on: false, minutes: 55, hours: 12 };
    const num = (v: unknown, min: number, max: number, dflt: number) => (v === undefined || v === null || v === '' ? dflt : Math.min(max, Math.max(min, Math.round(Number(v) || dflt))));
    const keepWarm = { on: p.on === undefined ? was.on : !!p.on, minutes: num(p.minutes, 5, 58, was.minutes), hours: num(p.hours, 1, 72, was.hours) };
    bus.emit('settings:save', { ...settings, keepWarm });
    return { keepWarm };
  },
  autoapprove(p) {
    bus.emit('autoapprove', !!p.on);
    return { autoApprove: !!p.on };
  },
  engines() {
    return (settings?.engines ?? []).map((e) => ({
      id: e.id,
      name: e.name,
      harness: harnessName(e),
      default: e.id === settings?.defaultEngine,
      models: e.models.filter((m) => m.id).map((m) => m.id),
      labels: Object.fromEntries(e.models.filter((m) => m.id).map((m) => [m.id, m.label])),
      // Claude Code's skills and plugins: another harness has none to pick from
      skills: !e.runner,
    }));
  },

  /** The settings the terminal's panel shows (F6). */
  settings() {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    return settingsView(settings);
  },
  'settings.set'(p) {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    return saved(changed(settings, String(p.key ?? ''), p.value));
  },
  /** GPT (Codex) or Gemini (Antigravity) on the plan signed in on this computer, with every model it offers: as the app's + buttons. */
  async 'engines.add'(p) {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    const runner = String(p.runner ?? '') as QuickRunner;
    if (!(runner in QUICK)) throw new Refused(`Say which: ${Object.keys(QUICK).join(' or ')}.`);
    const got = next('settings', (s: Settings) => s, 5000);
    const r = await quickAdd(settings, runner);
    if (!r.ok) return { ok: false, why: r.why, text: r.text };
    const s = (await got) ?? settings;
    return { ok: true, added: r.added, engine: r.engine.name, models: r.engine.models.filter((m) => m.id).map((m) => m.label), view: settingsView(s) };
  },
  /** Its own sign-in (a browser page opens on this computer); then add it again. */
  async 'engines.signin'(p) {
    if (!settings) throw new Refused('The office hasn’t loaded its settings yet.');
    const runner = String(p.runner ?? '') as QuickRunner;
    if (!(runner in QUICK)) throw new Refused(`Say which: ${Object.keys(QUICK).join(' or ')}.`);
    return { ok: await quickSignIn(settings.engines, runner) };
  },

  /** The skills someone could use (what's installed on their engine), and the ones picked for them. */
  async skills(p) {
    const a = agentOf(p.agent);
    const office = (window as { office?: { skills?: { list(engine: string): Promise<{ skills: SkillInfo[]; error?: string }> } } }).office;
    const got = (await office?.skills?.list(a.status.engine)) ?? { skills: [] };
    return { agent: a.id, name: a.name, chosen: a.skills, skills: got.skills, error: got.error ?? null };
  },
  /** Pick someone's skills: exactly these (none means any installed skill that fits). */
  'skills.set'(p) {
    const a = agentOf(p.agent);
    const skills = Array.isArray(p.skills) ? [...new Set((p.skills as unknown[]).map(String).filter(Boolean))] : [];
    bus.emit('agent:skills', { id: a.id, skills });
    return { agent: a.id, name: a.name, skills };
  },
};

function decideAsk(p: Params, ok: boolean) {
  const a = p.agent ? agentOf(p.agent) : approvals.length === 1 ? agentOf(approvals[0].id) : null;
  if (!a) throw new Refused(approvals.length ? `Say whose: ${approvals.map((x) => x.name).join(', ')} are waiting.` : 'Nobody is waiting for your OK.');
  const waiting = approvals.find((x) => x.id === a.id);
  if (!waiting) throw new Refused(`${a.name} isn’t waiting for your OK.`);
  if (waiting.ask?.kind === 'question') throw new Refused(`${a.name} asked a question: answer it instead.`);
  bus.emit('approval:resolve', { id: a.id, ok });
  return { agent: a.id, name: a.name, approved: ok, what: waiting.detail };
}

// ---------------------------------------------------------------- what goes out

/**
 * Answers wait until the office has loaded (its settings, and its staff back at
 * their desks): an office just started by lgih would otherwise look empty.
 */
let loaded: () => void;
const ready = new Promise<void>((resolve) => (loaded = resolve));
bus.once('office:loaded', () => window.setTimeout(() => loaded(), 300));
// never wait for ever: an office that can't load still answers what it can
window.setTimeout(() => loaded(), 15_000);

if (remote) {
  remote.onCall(async (cid, method, params) => {
    const run = METHODS[method];
    if (!run) return remote.reply(cid, false, `Unknown request: ${method}`);
    await ready;
    try {
      remote.reply(cid, true, await run(params ?? {}));
    } catch (e) {
      remote.reply(cid, false, e instanceof Refused ? e.message : `Something went wrong: ${(e as Error).message}`);
    }
  });

  bus.on('term:entry', ({ id, name, entry }: { id: string; name: string; entry: TermEntry }) => remote.event('line', { agent: id, name, entry }));
  // the office's state changes often (a running token count): only what a terminal shows goes out, and only when it changes
  let last = '';
  // the running token counts, for the terminal's live lines: at most about once a second, and only when they move
  let lastUsage = '';
  let usageTimer = 0;
  const sendUsage = () => {
    usageTimer = 0;
    const now = agents.map((a) => ({ agent: a.id, turn: a.usage?.turn ?? 0, tokens: a.usage?.tokens ?? 0 }));
    const key = JSON.stringify(now);
    if (key === lastUsage) return;
    lastUsage = key;
    remote.event('usage', now);
  };
  bus.on('agents', (views: AgentView[]) => {
    agents = views;
    if (!usageTimer) usageTimer = window.setTimeout(sendUsage, 800);
    const now = JSON.stringify(views.map((a) => [a.id, a.activity, a.detail, a.task, a.status.phase, a.status.project, a.team, a.role, a.status.engine, a.model, a.skills, a.status.ideas, a.status.answeredBy, a.status.wrongModel]));
    if (now === last) return;
    last = now;
    remote.event('agents', agents.map(summary));
  });
  bus.on('approvals', (list: ApprovalView[]) => {
    approvals = list;
    remote.event('approvals', approvalsView());
  });
  bus.on('pitch', (v: PitchView | null) => {
    pitch = v;
    remote.event('pitch', pitchView());
  });
  bus.on('teams', (list: Team[]) => {
    teams = list;
    remote.event('teams', teamsView());
  });
  bus.on('queue', (names: string[]) => (queue = names));
  bus.on('shipped', (n: number) => {
    if (shipped !== null && n > shipped) remote.event('shipped', n);
    shipped = n;
  });
  bus.on('autoapprove', (on: boolean) => {
    if (on !== autoApprove) remote.event('autoapprove', on);
    autoApprove = on;
  });
  bus.on('settings', (s: Settings) => (settings = s));
  // the plan's pace, for the terminal's status bar: only when what it shows changes (a whole percent, or the state)
  let lastPace = '';
  bus.on('pacer', (readings: Partial<Record<Paced, PaceReading>>, mode: PacerMode) => {
    pace = { readings, mode };
    const view = status().pacer;
    const now = JSON.stringify(view && Object.entries(view.pools).map(([k, r]) => [k, r?.state, Math.round((r?.used ?? 0) * 100)]));
    if (now === lastPace) return;
    lastPace = now;
    remote.event('pace', view);
  });
}
