import { OWNER } from '../owner';
import { DEFAULT_SETTINGS, engineIn, modelLabel as modelName, offers, teamId, type SpendKind, type AgentUsage, type Crew, type CrewHooks, type CrewSave, type UsageWindow } from './crew';
import { branchFor } from './ideas';
import { notAModel, sameModel } from './models';
import { HARNESS_NAMES, harnessName, isOtherAccount, planKind, poolName, poolOfEngine, type Pool } from './pools';
import type { AgentActivity, AgentStatus, Ask, Decision, Handoff, Idea, Phase, Picture, ProjectInfo, Question, Role, Settings, Team, TermLine } from './types';

/**
 * Real agents: each employee is a headless Claude Code session started by the
 * Electron main process (see electron/agents.mjs).
 *
 * On their own they loop: research -> queue -> pitch -> work on a branch -> break.
 * In a team, the manager does the researching and pitching (or takes the owner's
 * task), then hands pieces to the workers, who each build on their own branch,
 * and merges their work.
 */

type Msg =
  | { kind: 'init'; model: string; cwd: string; session?: string }
  | { kind: 'assistant'; model: string; parts: ({ type: 'text'; text: string } | { type: 'tool'; id: string; name: string; input: Record<string, unknown> })[] }
  | { kind: 'results'; results: { id: string; error: boolean; text: string }[] }
  | { kind: 'permission'; requestId: string; tool: string; input: Record<string, unknown>; description: string }
  | { kind: 'result'; ok: boolean; text: string; cost: number; tokens: number; /** the models that did the turn's work, when the harness says (Antigravity's "auto" may use several) */ models?: string[]; /** how big the conversation is now */ context?: number; /** Claude Code's login ran out */ signedOut?: boolean; /** the plan's usage limit was reached, and when it resets (unix seconds) if Claude Code said */ limited?: boolean; /** it was the spending cap, not the plan */ spend?: boolean; resetsAt?: number }
  | { kind: 'limits'; status?: string; windows: Record<string, UsageWindow>; /** whose plan (which account): Claude's on this computer unless it says */ pool?: Pool }
  | { kind: 'note'; text: string }
  /** Text as it's being written, a few pieces at a time; the whole message follows as 'assistant'. */
  | { kind: 'delta'; text: string }
  /** Tokens used so far in the turn that's under way (partly estimated); the result has the real total. */
  | { kind: 'usage'; tokens: number }
  | { kind: 'exit'; code: number; error?: string; /** Claude Code's login ran out */ signedOut?: boolean }
  /** the owner signed Claude Code in again from the app (sent to everyone, as agent '*') */
  | { kind: 'signedIn'; /** the engine signed in again (all of them if not said) */ engine?: string };

/** A user message: plain text, or text with pictures. */
type Content = string | ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } })[];

/** `lean`: only looking around for an idea, so no MCP servers, subagents or web, and the short brief. */
interface StartConfig { /** A model picked for them: Claude Code mustn't swap it either (subagents, fallbacks). */ exact?: boolean; cwd?: string; /** a missing cwd means: start in the projects folder instead (and fresh) */ anywhere?: boolean; model?: string; engine?: string; system: string; prompt: Content; mode: string; resume?: string; skills?: string[]; lean?: boolean; /** Claude Code's --effort; unset keeps the model's own, for real work. */ effort?: string; /** Leave out the owner's MCP servers (Settings → Pace). */ noMcp?: boolean; /** A large job: no lowering the effort for a lean pace. */ fullEffort?: boolean; /** No subagents (Settings → Pace). */ noSubagents?: boolean }

interface WorkRequest { project: string; projectPath: string | null; branch: string; isNew: boolean; base?: string; inPlace?: boolean }
interface WorkPlace { cwd: string; path: string; mode: string; branch?: string; note: string }

export interface AgentBridge {
  start(id: string, cfg: StartConfig): Promise<void>;
  send(id: string, content: Content): void;
  setModel(id: string, model: string): void;
  interrupt(id: string): void;
  stop(id: string): void;
  answer(id: string, requestId: string, allow: boolean, input: unknown, message?: string): void;
  prepareWork(req: WorkRequest): Promise<WorkPlace>;
  /** Install a plugin into the engine, for good (user scope). */
  install(engine: string, plugin: string): Promise<{ ok: boolean; text: string }>;
  onMessage(cb: (id: string, msg: Msg) => void): void;
  /** An agent calling one of the office's own tools (electron/talk.mjs), and the answer to it. */
  onTool?(cb: (cid: number, id: string, tool: string, args: Record<string, unknown>) => void): void;
  toolReply?(cid: number, ok: boolean, text: string): void;
}

/** A raised hand: a permission request from Claude Code (requestId), or the office's own install question (no requestId). */
interface Permission { requestId: string; input: unknown; text: string; ask?: Ask }

interface Staff {
  name: string;
  phase: Phase;
  /** When the current phase started. */
  since: number;
  engine: string;
  model: string;
  /** The skills picked for them. Nothing picked means no skills at all. */
  skills: string[];
  /** Ticked: when free they look around and pitch ideas. Unticked: idle until told what to do. */
  ideas: boolean;
  /** Told to keep usage low: lighter effort and a leaner way of working, until told otherwise. */
  frugal: boolean;
  /** Where approved work is happening, once it starts, and its permission mode. */
  workCwd: string | null;
  workMode: string;
  idea: Idea | null;
  seen: Set<string>;
  alive: boolean;
  /** Asked once already to finish with a pitch block. */
  nudged: boolean;
  /** Manager: a turn ended with nobody on the team working, and they've been asked once to get it moving. */
  stalled: boolean;
  permissions: Permission[];
  place: number;
  /** Standing in the office with the pitch on the table. */
  pitched: boolean;
  /** The owner said "do this instead" (or gave the team a task); the next pitch block is the job, no pitching. */
  orders: string | null;
  /** Pictures that came with those orders. */
  ordersPictures: Picture[];
  team: string | null;
  role: Role | null;
  /** Worker: the manager's task being worked on. */
  assignment: string | null;
  /** Worker: their worktree and branch, kept between assignments on the same job. */
  desk: WorkPlace | null;
  activity: AgentActivity;
  lastShown: number;
  showTimer?: number;
  breakTimer?: number;
  /** Free with nothing to do: when this goes off they go looking for an idea to pitch. */
  restTimer?: number;
  /** Counting down to a pitch: 'always' for a manager whose team was made without a task. */
  resting?: 'ideas' | 'always' | null;
  usage: AgentUsage;
  /** The running session's cost so far; Claude Code reports it cumulatively. */
  sessionCost: number;
  /** Their Claude Code conversation and the folder it belongs to ('' is the projects folder). */
  session: { id: string; cwd: string } | null;
  /** Folder of the session being started, until Claude Code says its id. */
  launchCwd: string;
  /** Back from a restart: the next launch in the session's folder continues that conversation. */
  resumeNext: boolean;
  /** How big that conversation is, in tokens: past the context cap (Settings → Pace) it isn't picked up again. */
  context: number;
  /** What to start a fresh conversation from when the old one is too big to pick up (their last summary). */
  handoff: string | null;
  /** Asked to wrap up before a pause: the note for when they're held. */
  pausing?: string | null;
  pauseTimer?: number;
  /** Told to wrap up, then reopened before they were held: their next note turn is skipped. */
  pauseOff?: boolean;
  /** When they were last put on hold (ms), to tell a cold conversation from a warm one. */
  heldAt?: number;
  /** The model their current conversation was started on ('' = Claude Code's default). */
  lastModel?: string;
  /** In the middle of a turn: something was sent and its result hasn't come yet. */
  inTurn?: boolean;
  /** Their current conversation is a lean one (looking around for an idea): not one to pick a chat up in. */
  leanSession?: boolean;
  /** The model that last answered, as the provider said it. */
  answeredBy?: string;
  /** A model that answered instead of the one picked for them, already pointed out. */
  wrongModel?: string;
  /** On the lighter model because their job was judged small (see fitFor). */
  lighter?: boolean;
  /** Asked for a handover note before their conversation is swapped for a fresh one: turns ended waiting for it. */
  handover: number;
  /** Messages that came in during a handover, sent once the fresh conversation is up. */
  queued: Content[];
  /** Messages that need no answer: they go along with the next thing sent to them, instead of a turn of their own. */
  later: string[];
  /** Worker: what they reported for their last task, for a fresh conversation on the next one. */
  lastReport: string | null;
  /** A resumed launch, started over fresh if the old conversation can't be opened. */
  retry: StartConfig | null;
  /** On hold: the phase they were in when paused. */
  held: Phase | null;
  /** Messages for them that came in while on hold, delivered when they're back. */
  inbox: string[];
  /** What they're writing right now, before the whole message arrives. */
  live: string;
  /** Tokens used so far in the turn that's under way, until its result counts them for real. */
  turnTokens: number;
  /** Tool calls in flight, by id, so their results can be summed up the way the tool would. */
  tools: Map<string, string>;
  /** Teammates' (and the owner's team-wide) messages that came in while they weren't running; they get them with their next prompt. */
  mail: string[];
  /** How their current session was started, to restart it (e.g. once a plugin is installed). */
  lastCfg: StartConfig | null;
  /** The job they last finished, and its conversation, so they can still be asked about it afterwards. */
  last: LastJob | null;
  /** Answering the owner's message while free (their words): no pitch unless it's something to do, and then it's an order. */
  chatting?: string | null;
  /** Answering a colleague's message while free (their name): a pitch from that still goes to the owner. */
  asker?: string | null;
  /** What the owner last said to them, and when: a colleague they pass it on to does it as the owner's own request. */
  ownerAsk?: { text: string; at: number } | null;
  /** An approved job whose folder couldn't be set up: the next message tries it again. */
  stuck?: Idea | null;
  /** Answering the owner about that finished job, not doing a new one: what they asked. */
  followUp: string | null;
  /** Packages handed to them, waiting in the mail room until they're free. */
  parcels: Handoff[];
  /** The package they've picked up and are planning, until the owner decides on the plan. */
  parcel: Handoff | null;
  /** On the way to the mail room to collect it. */
  collecting: boolean;
  collectTimer?: number;
}

/** A finished job: where it happened and the conversation that did it (plus the team's job, for a manager). */
interface LastJob { idea: Idea; cwd: string; mode: string; session: { id: string; cwd: string } | null; team: string | null; job: TeamState['job']; /** what they said when they finished */ summary?: string; /** how big that conversation was */ context?: number }

interface TeamState extends Team {
  /** The job: where it lives and the manager's branch the workers start from. */
  job: { idea: Idea; path: string; branch: string | null; inPlace: boolean } | null;
  /** Workers' reports waiting to go to the manager together (see report). */
  reports?: string[];
  reportTimer?: number;
}

/** Who is on hold for the plan's limit, and when it resets: { ids, reset (ms) }. */
const LIMIT_KEY = 'lgih.limitHold';
/** Who's on hold for a limit, by whose limit it was, and when it lifts. */
type LimitHolds = Partial<Record<Pool, { ids: string[]; reset: number }>>;

/** How long a worker's report waits for others that are about to come in, so the manager reads them in one go. */
const REPORT_BATCH_MS = 60_000;

/** Characters change place at most this often, so a burst of tool calls doesn't make them run laps. */
const DWELL_MS = 4000;
const PITCH = /```pitch\s*([\s\S]*?)```/;
const ASSIGN = /```assign\s*([\s\S]*?)```/g;
const TELL = /```tell\s*([\s\S]*?)```/g;
/** The office's own tools (electron/talk.mjs), as the harnesses name them. */
const OFFICE_TOOL = { message: 'mcp__office__message', ask: 'mcp__office__ask', answer: 'mcp__office__answer', colleagues: 'mcp__office__colleagues' } as const;
const isOfficeTool = (tool: string) => /^mcp__office__/.test(tool);
/** How long an ask waits by default, and at most (the server lets a call last that long, see electron/talk.mjs). */
const ASK_WAIT_S = 120;
const ASK_MAX_S = 600;
/** A question asked with the ask tool, until it's answered. */
interface OpenAsk { id: string; from: string; to: string; text: string; at: number; resolve: ((text: string) => void) | null; timer: number; /** turns of theirs to let finish first: they were busy with something else when it came */ skip: number }
/** A message to colleagues: from a tell block, or the office's message tool. */
interface TellArgs { to?: string; text?: string; fyi?: boolean; for_owner?: boolean }
const INSTALL = /```install\s*([\s\S]*?)```/g;
/** Blocks meant for the office, not the screen. */
const OFFICE_BLOCK = /```(?:pitch|assign|tell|install|handover)/;
/** What someone writes to stay out of a conversation that isn't theirs; it's never shown. */
const QUIET_WORD = '(quiet)';
const QUIET = /^\(?quiet\)?\.?$/i;

const stripBlocks = (text: string) => {
  const shown = text.replace(PITCH, '').replace(ASSIGN, '').replace(TELL, '').replace(INSTALL, '').trim();
  return QUIET.test(shown) ? '' : shown;
};
const TEAM_DONE = /^\s*TEAM DONE\s*$/m;
/** A follow-up turned out to be a new job, not a question about the finished one. */
const NEW_JOB = /^\s*NEW JOB\s*$/m;

/** The owner's message to someone about the job they finished: answered in that job's own conversation. */
const FOLLOW_UP = (text: string, idea: Idea, workers: string[] = []) => `${text}

(${OWNER} is talking to you about the job you finished here. For reference:
${jobBrief(idea)}
Answer from what you did, and only change things if ${OWNER} asks you to.${workers.length ? ` If part of it is for ${workers.join(' or ')}, hand it out with an assign block: that's the only thing that starts them, and none of them is working on anything until you do. Never tell ${OWNER} someone is on it unless you've assigned it.` : ''} If instead ${OWNER} wants something new (a different job, or work in another folder), don't start on it: reply with one sentence and end with a line that says only: NEW JOB)`;

const PITCH_FORMAT = `\`\`\`pitch
{"project": "<sub-folder name, or a short new folder name for a new project>", "title": "<short title>", "summary": "<2-3 sentences: what and why>", "steps": ["<step>", "<step>", "<step>"], "size": "<small | medium | large>"}
\`\`\`
size: small is a contained change to a few files with an obvious approach; large needs real design work, touches many parts or is easy to get subtly wrong; medium is everything else. Be honest: it decides how much thinking the job gets.`;

/** A job judged small runs on the lighter model; it says so if that was wrong, and is started again on the full one. */
const TOO_BIG = /^\s*TOO BIG\s*$/m;
const SMALL_JOB = `\n\nThis job was judged small, so you're on a lighter model. If it turns out to need real design work or changes across many parts, stop before doing it half-right: leave nothing half-done that would confuse the next person, and end your reply with a line that says only: TOO BIG`;

const COMMIT_RULES = `commit with clear messages using the repository's configured git user, and never add Co-Authored-By lines or mention Claude or AI in commits; never push; commit only to your own branch: never merge into, reset, fast-forward or otherwise update any other branch (main and master included) or touch the project's own checkout, since ${OWNER} reviews and merges your branch`;

/** Looking for an idea should cost little: the projects are already summed up for them. */
const CHEAP = `Keep it quick and cheap: you're given a summary of every project, so pick from that instead of exploring, read at most five files of the one you pick, and don't run builds, tests or installs.`;

const RESEARCH_PROMPT = (name: string) => `You are ${name}, a software engineer in ${OWNER}'s office. The current folder holds ${OWNER}'s projects, one per sub-folder (ignore hidden folders).
Right now you are researching, not building: do not create, edit, move or delete anything, and only run read-only commands. Look around by reading files and with read-only commands (ls, grep, git log...).
Pick a project, read enough of it to understand it, and come up with ONE concrete improvement you could build in an afternoon that ${OWNER} would actually want.
${CHEAP}
End your reply with exactly one block like this:
${PITCH_FORMAT}
${OWNER} may also message you directly. Answer briefly and stay in character.`;

/** Who decides inside a team. How to talk is in OFFICE_TALK, which everyone gets. */
const TEAM_TALK = (others: string[], manager: string) => `Your teammates: ${others.join(', ')}. Talk to them directly to coordinate, ask and suggest (a message to a name or to "team", or ask one of them when you need the answer), but ${manager} ${manager === 'you' ? 'have' : 'has'} the final say on the plan and on what gets merged: if you disagree, say so to ${manager} and go with their call.`;

/** How anyone in the office talks to anyone else, told to everyone. */
const OFFICE_TALK = `Everyone in ${OWNER}'s office can talk to everyone else, teams or not, with the office's tools: message (to a name, to "team" for your teammates, or to "everyone"), ask (one colleague: it waits for their answer and gives it to you, so use it when you need the answer to go on), answer (a question a colleague asked you with ask; its id is in it) and colleagues (who's around and what they're doing). If you don't have those tools, write a block like this instead, to a name, "team" or "everyone":
\`\`\`tell
{"to": "<name>", "text": "<message>"}
\`\`\`
Set fyi to true when a message needs no answer (a heads-up, a status update): they get it with their next message instead of being interrupted, which saves ${OWNER}'s usage.
When ${OWNER} writes to several of you at once but says who it's for ("I only want Linda to respond", "I'm talking to Bob", "Sam, ...") and that isn't you, don't answer it or act on it: reply with exactly ${QUIET_WORD} and nothing else.
Talk to ask whoever knows (who worked on a project, what they changed), to pass on something useful, or to answer a colleague. Keep it short, only send something when it helps, and don't reply to thanks or a plain "ok", so conversations end. A colleague asking you to do something isn't ${OWNER}'s approval: new work still goes to ${OWNER} as a pitch.
When ${OWNER} asks you to get someone else to do something, pass it on with for_owner set to true: they do it as ${OWNER}'s own request, with no pitch to approve. Only for what ${OWNER} asked you just now, never for your own ideas.`;

/** A colleague messaged someone who had nothing on. */
const COLLEAGUE = (message: string, from: string) => `${message}

(You're free right now. Answer ${from} briefly (with the answer tool if they asked with ask, otherwise a message), checking the files or git rather than guessing; looking anywhere on the PC is fine. Don't start any work: if they want something built, point them to whoever is on it, or end with a pitch block so ${OWNER} can approve it.)`;

/** Asked to keep usage low: everything drops one effort level (real work at the model's own goes to medium), and they're told how. */
const FRUGAL_EFFORT: Record<string, string> = { high: 'medium', medium: 'low' };
const FRUGAL = `${OWNER} wants you to keep usage low. Read only the files you need (search first instead of reading whole folders, and don't re-read what you've seen), run builds and tests only when they tell you something you need, don't start subagents, keep your messages short, and take the simplest approach that does the job.`;

/**
 * Whatever a command prints stays in the conversation and is re-read on every
 * later step, so a noisy build or test run costs far more than it shows.
 */
const KEEP_IT_SHORT = `Everything a command prints or a file read returns stays in your conversation and is re-read on every later step, so keep it short: pipe long builds, test runs and logs through grep or tail to show what matters (the failures and errors, e.g. \`npm test 2>&1 | tail -40\`, or grep for "error"), read the part of a big file you need (search first, then read with an offset and limit) rather than all of it, and don't re-read a file you've already seen unless it changed. Never trim away an error you need to see.`;

/** How everyone writes to the owner, told to all of them: they read a lot of terminals at once. */
const TERSE = `How to write to ${OWNER}: they read many terminals at once, so be brief. Lead with the answer or the result in one line, then at most 3-5 short bullets if needed. No preamble, no recap of what you said before, no commit hashes, file lists or test counts unless asked; say only what ${OWNER} needs to know or check. Summaries when you finish follow the same rule.`;


/** A conversation saved before sizes were kept: it could be any size, so it isn't picked up again. */
const UNKNOWN = Number.MAX_SAFE_INTEGER;
const HANDOVER = /```handover\s*([\s\S]*?)```/;
const HANDOVER_ASK = `(Office note: this conversation has got long, and every step re-reads all of it, which uses up ${OWNER}'s plan fast. You'll carry on in a fresh conversation. Write a handover note for yourself in a block like this, and nothing else:
\`\`\`handover
<the job, what's done (branches, commits, what each teammate did), what's left, decisions made, anything you're waiting on>
\`\`\`
Keep it under 400 words. Don't do anything else this turn.)`;
const FRESH = (note: string | null) => `(This is a fresh conversation: picking the earlier one back up would have meant re-reading all of it.${note ? ` Your notes from it:\n\n${note}\n\n` : ' '}Check git log, git status and the files for anything else rather than guessing.)`;

/** Asked before a pause (the pacer), so they stop at a clean point and can carry on from a note. */
const PAUSE_ASK = `(Office note: ${OWNER}'s plan is being paced, so you're about to be paused for a while. Finish the step you're on (don't start a new one), commit what works to your branch if your instructions allow committing, then write a handover note for yourself in a block like this:
\`\`\`handover
<the job, what's done (branches, commits), what's left, decisions made, anything you're waiting on>
\`\`\`
Keep it under 400 words, and stop there.)`;
/** How long someone may take to wrap up before a pause holds them anyway. */
const PAUSE_GRACE_MS = 4 * 60_000;
/**
 * A conversation left this long is out of the prompt cache, so picking it up
 * re-reads all of it at full price; past COLD_CONTEXT tokens, carrying on from
 * a handover note in a fresh one is cheaper.
 */
const CACHE_COLD_MS = 55 * 60_000;
const COLD_CONTEXT = 30_000;

const TELL_WINDOW_MS = 10 * 60_000;
/** How long after the owner asked someone something they can pass it on as the owner's request. */
const RELAY_MS = 10 * 60_000;

/** A manager ended a turn, the job isn't done, and no worker has a task: nothing would ever happen next. */
const STALLED = (workers: string) => `(Office note: your turn ended, but nobody on your team has a task, so ${workers} are all waiting for you and nothing is happening. If you meant someone to do something, you haven't asked them yet: hand it out now with an assign block. If what's left is yours, carry on with it. If everything is merged and working, finish with your summary and TEAM DONE. Only if you need ${OWNER} to answer something first, say what in one line and stop.)`;

/**
 * A manager's words that count on a worker doing something: "waiting on Rick's crowd",
 * "once Sam is done", "Rick is drawing the characters", "Rick's on the page".
 */
function waitsOn(text: string, workers: string[]) {
  const shown = stripBlocks(text);
  return workers.filter(Boolean).some((name) => {
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = new RegExp(String.raw`\b(?:wait(?:s|ing)?|until|once|after|depends? on|leaving it to|left (?:it )?to|over to)\b[^.!?\n]{0,40}\b${n}\b`, 'i');
    const after = new RegExp(String.raw`\b${n}(?:'s| is| are| will| has)\s+(?:still\s+|now\s+|busy\s+)?(?:on|doing|drawing|working|building|making|writing|handling|finishing|taking|adding|fixing|painting|coding|started|got)\b`, 'i');
    return before.test(shown) || after.test(shown);
  });
}

/** Claude Code's own tools that only look. They're fine anywhere on the PC, apart from where secrets are kept. */
const LOOK_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const SECRET = /[\\/](\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker)([\\/]|$)|\.credentials|credentials\.json|id_(rsa|ed25519|ecdsa)|\.(pem|key|pfx|p12)$|[\\/]\.env(\.[\w.-]+)?$/i;
const lookingAnywhere = (tool: string, input: Record<string, unknown>) =>
  LOOK_TOOLS.has(tool) && !SECRET.test(String(input.file_path ?? input.path ?? input.notebook_path ?? ''));

/** What every agent can do on this PC, told to all of them (POWERS_FOR words it for their harness). */
const POWERS = `You have the same tools Claude Code has in a terminal on this PC. Once your work is approved you can run any program, and start apps to test your work (the app you're building, Blender, a browser...): start long-running ones in the background so you aren't stuck waiting, and close what you opened when you're done. Use the MCP tools you have (Blender's, for example, when Blender is open). If an app's MCP tools can't connect, the app isn't open: start it yourself (where it's installed is listed below), wait for it, and try again a few times, a few seconds apart. Never ask ${OWNER} to open an app you can start yourself; only ask if it really isn't installed or won't start.
When something is ${OWNER}'s call, ask with the AskUserQuestion tool rather than guessing.
Skills: every installed skill is yours to use; when one fits, load it with the Skill tool. If the task needs a skill that isn't installed, look for a plugin that has it with \`claude plugin list --available --json\` (the list is long: filter it, e.g. with grep), then end your message with a block like this and stop there:
\`\`\`install
{"plugin": "<name>@<marketplace>", "why": "<what it's for, in one line>"}
\`\`\`
Only ask for one this task needs, and never for one that's already installed. If ${OWNER} says yes it gets installed and you're restarted with it loaded; if not, carry on without it.`;

/**
 * The same, for an agent in Codex, Antigravity or Gemini CLI: their own tools, no Claude
 * Code skills or plugins, and questions for the owner asked in plain words.
 */
const POWERS_FOR = (harness: keyof typeof HARNESS_NAMES) => `You work in ${HARNESS_NAMES[harness]} on this PC, with its own tools; your colleagues may work in other tools (Claude Code, Codex, Antigravity, Gemini CLI) and on other models, and you all share the same projects, branches and messages. Once your work is approved you can run any program, and start apps to test your work (the app you're building, Blender, a browser...): start long-running ones in the background so you aren't stuck waiting, and close what you opened when you're done. Use the MCP tools you have (Blender's, for example, when Blender is open). If an app's MCP tools can't connect, the app isn't open: start it yourself (where it's installed is listed below), wait for it, and try again a few times, a few seconds apart. Never ask ${OWNER} to open an app you can start yourself; only ask if it really isn't installed or won't start.
When something is ${OWNER}'s call, ask in plain words at the end of your message and stop there, rather than guessing; ${OWNER}'s answer comes as your next message.`;

const MANAGER_RESEARCH_PROMPT = (name: string, workers: string[]) => `You are ${name}, a manager in ${OWNER}'s office leading a team: ${workers.join(', ')}. The current folder holds ${OWNER}'s projects, one per sub-folder (ignore hidden folders).
Right now you are researching, not building: do not create, edit, move or delete anything, and only run read-only commands. Look around by reading files and with read-only commands (ls, grep, git log...).
Pick a project, read enough to understand it, and come up with ONE improvement that ${OWNER} would want and that is big enough for your team of ${workers.length + 1}: it should split into independent pieces people can build in parallel in an afternoon.
${CHEAP}
End your reply with exactly one block like this:
${PITCH_FORMAT}
${OWNER} may also message you directly. Answer briefly and stay in character.`;

const ORDERS_PROMPT = (text: string, forTeam: boolean) => `${OWNER} wants ${forTeam ? 'your team' : 'you'} to do this: "${text}"
Keep to the size ${OWNER} asked for: a prototype, a mock-up or a quick version means the smallest thing that works and shows the idea, not a finished product; "polished" or "complete" means the full thing.
Work out which project folder it is about (or pick a short folder name if it's a new project) and reply with only a pitch block describing the job. Don't explore much; you'll start right away.
${PITCH_FORMAT}`;

/** A hand-off is looked at before anything is committed: nothing goes into git until the owner says so. */
const NO_COMMIT = `don't commit and never push: leave your changes uncommitted on this branch so ${OWNER} can look at them (screenshots included) first, and say that in your summary; commit only when ${OWNER} says so, using the repository's configured git user and never adding Co-Authored-By lines or mentioning Claude or AI`;

const WORK_PROMPT = (name: string, isNew: boolean, handoff = false) => `You are ${name}, a software engineer in ${OWNER}'s office. ${OWNER} approved this work and you are now building it${isNew ? ', starting a brand-new project in this folder' : ' in a git worktree on its own branch'}.
Rules: only change files inside the current folder (reading and searching anywhere on the PC is fine); keep changes focused; ${handoff ? NO_COMMIT : COMMIT_RULES}; never switch branches.
When you're done, reply with a short summary of what you changed and anything ${OWNER} should check.
${OWNER} may message you while you work; answer briefly and take it into account.`;

/** Building in the folder the owner has open in the terminal: no branch of their own, nothing of the owner's disturbed. */
const WORK_HERE_PROMPT = (name: string) => `You are ${name}, a software engineer in ${OWNER}'s office, building this in the folder ${OWNER} has open in the terminal: work in it directly, not on a branch of your own.
Rules: change the files here directly and only inside this folder (reading and searching anywhere on the PC is fine); keep changes focused. ${OWNER} may have work of their own in progress here: never commit, push, stash, reset, check out, clean or switch branches, and don't undo or reformat anything you weren't asked to touch. Leave your changes uncommitted for ${OWNER} to look at, unless ${OWNER} asks you to commit (then use the repository's configured git user, never adding Co-Authored-By lines or mentioning Claude or AI).
When you're done, reply with a short summary of what you changed and anything ${OWNER} should check.
${OWNER} may message you while you work; answer briefly and take it into account.`;

const MANAGER_WORK_PROMPT = (name: string, workers: string[], branch: string | null) => `You are ${name}, leading a team in ${OWNER}'s office: ${workers.join(', ')}. ${OWNER} approved the work below and you are in the project${branch ? ` on the team branch ${branch}` : ''}.
How your team works:
- Plan first, then hand each worker an independent piece by writing a block like this (one per assignment; you can assign more later):
\`\`\`assign
{"worker": "<name>", "task": "<what to build, which files, how to check it>", "size": "<small | medium | large>"}
\`\`\`
  size decides how much thinking the piece gets: small (a contained change with an obvious approach) runs on a lighter model, large (real design work, or easy to get subtly wrong) gets full effort.
- Each worker builds on their own branch started from yours and commits. Their summary comes back to you as a message naming their branch.
- Review their work (git log, git diff), merge it into your branch (git merge <branch>), fix conflicts, and run the checks. You can build parts yourself too.
- Only change files inside the project (reading anywhere on the PC is fine); ${COMMIT_RULES}; never switch branches.
- Only an assign block gets a worker going. Saying you'll ask them, or a message, doesn't: never end a turn waiting on a teammate you haven't handed a task.
- When everything is merged and working, reply with a short summary for ${OWNER} and end with a line that says only: TEAM DONE
${TEAM_TALK(workers, 'you')}
${OWNER} may message you; answer briefly and take it into account.`;

const WORKER_PROMPT = (name: string, manager: string, inPlace: boolean, others: string[]) => `You are ${name}, a software engineer on ${manager}'s team in ${OWNER}'s office. ${inPlace ? 'You are working in the project folder, which teammates share, so only touch what your task needs.' : 'You are on your own branch in a git worktree, started from the team branch.'}
Rules: do only the task ${manager} gives you; only change files inside the current folder (reading anywhere is fine); ${COMMIT_RULES}; don't merge and never switch branches.
When you finish a task, reply with a short summary for ${manager}: what you changed and how to check it.
${TEAM_TALK(others, manager)}
${OWNER} or a teammate may message you; answer briefly.`;

/** A worker between tasks, started up because the owner messaged them. */
const WORKER_FREE_PROMPT = (name: string, manager: string, others: string[]) => `You are ${name}, a software engineer on ${manager}'s team in ${OWNER}'s office. You're between tasks right now, and you've got a message.
Answer it yourself (a colleague with the answer tool if they asked with ask, otherwise a message), directly and briefly, from what you remember of your last work and by checking (git status, git log, the files) rather than guessing. If ${OWNER} asks you to do something, do it, then say in a line or two what you did; if it changes the team's work, let ${manager} know with a message.
${TEAM_TALK(others, manager)}`;

/** Told to anyone picking a job back up after the app was closed. */
const RESUME = `You were paused (the office closed, or ${OWNER} put you on hold) while on this and you're back now. Check what you already did here (git status, git log, the files), then carry on and finish the job.`;
const RESUME_RESEARCH = `You were paused (the office closed, or ${OWNER} put you on hold) while researching and you're back now. Carry on from where you were and end with the \`\`\`pitch block.`;

const LOOK_AROUND = 'Have a look around and pitch one idea.';

/** The plan for a hand-off: the pitch block, with what it won't touch and what only the owner can decide. */
const HANDOFF_PLAN_FORMAT = `\`\`\`pitch
{"project": "<the project's sub-folder name, or a short new folder name>", "title": "<short title>", "summary": "<2-3 sentences: what the package is and what it becomes in the project>", "steps": ["<what will change in the project>", "..."], "untouched": ["<what you will not touch>", "..."], "decisions": ["<a decision only ${OWNER} can make, with your suggestion>", "..."]}
\`\`\``;

/** Reading a package the owner handed over, and coming back with a plan. */
const HANDOFF_PLAN_PROMPT = (name: string, workers: string[]) => `You are ${name}, ${workers.length ? `a manager in ${OWNER}'s office leading a team (${workers.join(', ')})` : `a software engineer in ${OWNER}'s office`}. ${OWNER} handed you a package of work: something made outside the office (art, a design, a script...) to build into one of their projects. It's in the current folder: MANIFEST.md lists it, and the files are under package/.
Right now you are planning, not building: do not create, edit, move or delete anything anywhere, and only run read-only commands.
How to read it, cheaply:
1. MANIFEST.md first, then the brief it names (HANDOFF.md, else PROMPT.md, else the README). A HANDOFF.md says the goal, the decisions already made (don't redesign them), the files that matter, the files to ignore, and what "done" looks like.
2. Then only the files you need to understand it. Don't read every file in a big package, and never read the secret files the manifest says were left out.
3. A claude.ai artifact link in the manifest: read it with the Artifact tool (action "read") if you have it; if you don't, say so in your plan.
4. Work out which project it goes into: the one ${OWNER} named, else the one the brief or the message points to (the projects are summed up below). Read that project's CLAUDE.md and README, and only the parts of it the work touches. If you really can't tell which project, ask ${OWNER} with AskUserQuestion.
Then bring ${OWNER} a short plan, ending your reply with exactly one block like this:
${HANDOFF_PLAN_FORMAT}
Keep it short: summary = what the package is; steps = what will change in the project (moving files in, code changes, how you'll check it, updating the project's CLAUDE.md with the package's rules); untouched = what you won't touch (other people's uncommitted changes, parts of the project it doesn't need); decisions = only what ${OWNER} has to decide, each with your suggestion (approving the plan takes your suggestions).
Nothing gets built until ${OWNER} approves the plan.`;

/** Picking the package up: what to read, and the owner's words. */
const HANDOFF_PICKUP = (h: Handoff) => `${OWNER} handed you a package: ${h.name}.${h.message.trim() ? `\n\n${OWNER}'s words: "${h.message.trim()}"` : ''}${h.project ? `\n\nThe project ${OWNER} named: ${h.project}.` : ''}
Start with MANIFEST.md${h.brief ? `, then package/${h.brief}` : ''}.${h.links.length ? ` Links handed over: ${h.links.join(', ')}.` : ''}`;

/** The owner answered the plan with changes: a new plan, not the build. */
const HANDOFF_REPLAN = (text: string) => `${OWNER} read your plan and says: "${text}"

Change the plan to match (read more of the package or the project only if you need to), and end with the revised pitch block. Still don't build anything.`;

/** How approved work on a hand-off is done, on top of the usual rules. */
const HANDOFF_WORK = (idea: Idea) => {
  const h = idea.handoff!;
  return `\n\nThis job builds in a package ${OWNER} handed over. The package: ${h.dir}/package (MANIFEST.md in ${h.dir} lists it${h.brief ? `; the brief is package/${h.brief}` : ''}${h.links.length ? `; links: ${h.links.join(', ')}` : ''}).${idea.decisions?.length ? `\n${OWNER} approved the plan, so these go as you suggested:\n${idea.decisions.map((d) => `- ${d}`).join('\n')}` : ''}${idea.untouched?.length ? `\nDon't touch:\n${idea.untouched.map((d) => `- ${d}`).join('\n')}` : ''}
How to do it:
- Follow the project's CLAUDE.md. Copy what the project needs out of the package; never change the package itself. Don't read the secret files the manifest says were left out.
- Show that it works: run it, and put screenshots (their paths) or test output in your report.
- When it's built in, write the package's rules into the project's CLAUDE.md (create one at its root if there isn't one): the look or style rules, the file layout, how to regenerate what was generated, which file does what, and what not to redesign without asking ${OWNER}. Keep it short; later agents will follow it without the package.`;
};

/** The owner talking to someone with nothing on. */
/** The owner's words (already said as "<owner> says: ..." or passed on by a colleague), answered by someone free. */
const CHAT = (said: string) => `${said}

(If that's a question or a chat, just answer it briefly, with no pitch block. If it's something for you to do (anything that needs files changed, even one), work out which project it's about and end with the pitch block describing the job: you'll start on it right away, no approval needed, and can change files then. Don't explore much.)`;

/** A reply to the owner that stopped short of something it was asked to do, waiting for a go-ahead nobody needs to give. */
const HELD_BACK = /\b(?:research(?:-only)? mode|read-only|can(?:'|no)t (?:create|write|change|edit|make|modify)|(?:once|when|if) (?:this|it)(?: is|'s)? approved|haven't (?:written|created|made|changed|done|edited)|(?:need|needs|waiting for) (?:your |an? )?(?:approval|go-ahead|ok)\b)/i;

const short = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

export class RealCrew implements Crew {
  readonly real = true;
  /** Pictures that came with a package, by its id (kept out of the save: they're big). */
  private readonly parcelPics = new Map<string, Picture[]>();
  autoApprove = false;
  private current: Settings = DEFAULT_SETTINGS;
  get settings() {
    return this.current;
  }
  /** New settings; a changed wait restarts the countdown for anyone waiting to pitch. */
  set settings(next: Settings) {
    const was = this.current.pitchAfterMin;
    const pitched = this.current.pitches === true;
    this.current = next;
    if (next.pitchAfterMin !== was) for (const [id, s] of this.staff) if (s.phase === 'idle' && s.resting && !s.held) this.rest(id, s.resting === 'always');
    // pitches just turned off: whatever was waiting for an OK starts
    if (pitched && next.pitches !== true) this.startTheLine();
  }
  /** Whose work the pacer says to slow down (see pacer.ts): nobody there goes looking for ideas of their own. */
  private slow = new Set<Pool>();
  setSlow(pools: Pool[]) {
    this.slow = new Set(pools);
  }
  private poolOf(s: Staff): Pool {
    return poolOfEngine(this.settings, s.engine);
  }
  /** The window is hidden: finish approved jobs, start nothing new. */
  private background = false;
  projects: ProjectInfo[] = [];
  private staff = new Map<string, Staff>();
  /** Put on hold because Claude Code was signed out: back to work once it's signed in again. */
  private heldForLogin = new Map<string, string>();
  /** Put on hold because the plan's limit was reached: back to work when it resets. */
  /** Put on hold because a limit was reached (the plan's, or the spending cap), by whose limit it was. */
  private heldForLimit = new Map<Pool, Set<string>>();
  private limitTimer = new Map<Pool, number>();
  /** The plan's usage windows as last reported. */
  /** Each account's usage windows: Claude's, a ChatGPT plan's, a Google account's. */
  private windows = new Map<Pool, Record<string, UsageWindow>>();
  private teams = new Map<string, TeamState>();
  private line: string[] = [];
  /** Folders the owner's terminal is in (lgih): work about one of them happens in it. */
  private here = new Set<string>();

  workHere(path: string) {
    const p = path.trim().replace(/[\\/]+$/, '');
    if (p) this.here.add(p);
  }

  constructor(private readonly bridge: AgentBridge, private readonly hooks: CrewHooks) {
    bridge.onMessage((id, msg) => this.onMessage(id, msg));
    bridge.onTool?.((cid, id, tool, args) => {
      this.tool(id, tool, args).then(
        (text) => bridge.toolReply?.(cid, true, text),
        (e: Error) => bridge.toolReply?.(cid, false, e.message),
      );
    });
  }

  begin(agentId: string, name: string) {
    this.staff.set(agentId, this.fresh(name));
    this.research(agentId);
  }

  private fresh(name: string): Staff {
    return {
      name, phase: 'research', since: Date.now(), engine: this.settings.defaultEngine, model: this.settings.defaultModel, skills: [...(this.settings.defaultSkills ?? [])], ideas: false, frugal: false, workCwd: null, workMode: 'default', idea: null, seen: new Set(), alive: false, nudged: false, stalled: false, permissions: [], place: 0,
      pitched: false, orders: null, ordersPictures: [], team: null, role: null, assignment: null, desk: null,
      activity: 'idle', lastShown: 0, usage: { tokens: 0, cost: 0 }, sessionCost: 0,
      session: null, launchCwd: '', resumeNext: false, context: 0, handoff: null, handover: 0, queued: [], later: [], lastReport: null, retry: null, held: null, inbox: [], live: '', turnTokens: 0, tools: new Map(),
      mail: [], lastCfg: null, last: null, followUp: null, parcels: [], parcel: null, collecting: false,
    };
  }

  snapshot(): CrewSave {
    // pasted pictures stay out: they're big, and the job's words carry it
    const noPictures = (idea: Idea | null) => idea && { ...idea, pictures: undefined };
    // workers' reports still waiting to be batched go into their manager's mail, for their next start
    const waiting = new Map([...this.teams.values()].map((t) => [t.manager, t.reports ?? []]));
    return {
      staff: [...this.staff].map(([id, s]) => ({
        id, name: s.name, engine: s.engine, model: s.model, skills: s.skills, ideas: s.ideas, frugal: s.frugal, usage: s.usage, seen: [...s.seen],
        phase: s.pitched ? 'pitching' : s.phase,
        idea: noPictures(s.idea),
        work: s.workCwd ? { cwd: s.workCwd, mode: s.workMode } : null,
        desk: s.desk, assignment: s.assignment, session: s.session, context: s.context, lastReport: s.lastReport, held: s.held, inbox: s.inbox, mail: [...s.mail, ...(waiting.get(id) ?? [])], orders: s.orders, last: s.last,
        parcels: s.parcels, parcel: s.parcel,
      })),
      teams: [...this.teams.values()].map(({ job, reports: _r, reportTimer: _t, ...t }) => ({ ...t, job: job && { ...job, idea: noPictures(job.idea) } })),
    };
  }

  /** Everyone restored is back (see restore): what an office just started waits for before taking requests. */
  allBack: Promise<unknown> = Promise.resolve();
  /** Restored, and not yet back to what they were doing. */
  private returning = new Set<string>();

  restore(save: CrewSave, ready?: Promise<unknown>) {
    for (const p of save.staff) {
      this.staff.set(p.id, {
        ...this.fresh(p.name), engine: p.engine, model: p.model, skills: p.skills ?? [], ideas: p.ideas ?? false, frugal: p.frugal ?? false, usage: { ...p.usage }, seen: new Set(p.seen),
        idea: p.idea, workCwd: p.work?.cwd ?? null, workMode: p.work?.mode ?? 'default', desk: p.desk as WorkPlace | null, assignment: p.assignment,
        session: p.session ?? null, resumeNext: !!p.session, context: p.context ?? UNKNOWN, lastReport: p.lastReport ?? null, held: p.held ?? null, inbox: p.inbox ?? [], mail: p.mail ?? [], orders: p.orders ?? null, last: (p.last as LastJob | null) ?? null,
        parcels: p.parcels ?? [], parcel: p.parcel ?? null,
        ...(p.held ? { phase: 'held' as Phase } : {}),
      });
    }
    for (const t of save.teams) {
      const members = [t.manager, ...t.workers];
      if (!members.every((id) => this.staff.has(id))) continue;
      this.teams.set(t.id, { ...t, job: (t.job as TeamState['job']) ?? null });
      for (const id of members) Object.assign(this.staff.get(id)!, { team: t.id, role: id === t.manager ? 'manager' : 'worker' });
    }
    this.pushTeams();
    this.pushParcels();
    // back to work once settings and projects are in; everyone at once would be a stampede of Claude Code start-ups
    // held for the plan's limit when the app closed: still back to work when it resets
    try {
      const saved = JSON.parse(localStorage.getItem(LIMIT_KEY) ?? 'null') as LimitHolds | { ids: string[]; reset: number } | null;
      // saved before there was more than one kind of limit: it was the plan's
      const holds: LimitHolds = saved && 'ids' in saved ? { plan: saved } : saved ?? {};
      for (const [pool, held] of Object.entries(holds) as [Pool, { ids: string[]; reset: number }][]) {
        if (!held?.ids.length) continue;
        this.heldForLimit.set(pool, new Set(held.ids.filter((id) => this.staff.has(id))));
        this.waitForReset(pool, held.reset);
      }
    } catch {
      // nothing remembered
    }
    for (const p of save.staff) this.returning.add(p.id);
    this.allBack = Promise.resolve(ready).then(() =>
      Promise.all(
        save.staff.map(
          (p, i) =>
            new Promise<void>((done) =>
              window.setTimeout(() => {
                done();
                const s = this.staff.get(p.id);
                // fired while the projects were loading, or they've been given something since: that comes first
                if (!s || !this.returning.delete(p.id)) return;
                if (s.held) this.emitNow(p.id, 'idle', 'On hold');
                else this.resume(p.id, p.phase);
              }, 300 + i * 500),
            ),
        ),
      ),
    );
  }

  hold(agentId: string, why = `${OWNER} put {name} on hold`) {
    const s = this.staff.get(agentId);
    if (!s || s.held) return;
    s.held = s.pitched ? 'pitching' : s.phase;
    s.heldAt = Date.now();
    window.clearTimeout(s.pauseTimer);
    s.pausing = null;
    s.pauseOff = false;
    // stop the process but keep the job, branch and conversation for later
    this.stopProc(agentId);
    s.alive = false;
    s.retry = null;
    window.clearTimeout(s.breakTimer);
    window.clearTimeout(s.restTimer);
    s.resting = null;
    window.clearTimeout(s.showTimer);
    s.showTimer = undefined;
    s.permissions = [];
    if (this.line.includes(agentId)) this.leaveLine(agentId);
    this.setPhase(s, 'held');
    this.note(agentId, why.replace('{name}', s.name));
    this.emitNow(agentId, 'idle', 'On hold');
    this.checkAllDone();
  }

  /**
   * Hold at a clean point: someone mid-job finishes the step they're on and writes
   * a handover note first, so nothing is cut off halfway and, after a long pause,
   * they carry on from the note instead of re-reading a cold conversation. Anyone
   * else (or anyone who takes too long) is held straight away.
   */
  pause(agentId: string, why: string) {
    const s = this.staff.get(agentId);
    if (!s || s.held || s.pausing) return;
    if (!s.alive || s.phase !== 'work' || s.handover || s.permissions.length) return this.hold(agentId, why);
    s.pausing = why;
    this.note(agentId, `${s.name} is wrapping up the step they're on before a pause`);
    this.bridge.send(agentId, PAUSE_ASK);
    s.pauseTimer = window.setTimeout(() => {
      if (this.staff.get(agentId) === s && s.pausing) this.hold(agentId, why);
    }, PAUSE_GRACE_MS);
  }

  /** The handover note before a pause came: keep it for a fresh start, and hold them. */
  private paused(agentId: string, s: Staff, text: string) {
    const why = s.pausing ?? `${OWNER} put {name} on hold`;
    const note = HANDOVER.exec(text)?.[1]?.trim();
    if (note) s.handoff = note;
    this.hold(agentId, why);
  }

  /**
   * Claude Code is signed out (or a provider turned down its key), so every call
   * anyone on that engine makes fails the same way. Rather than each of them
   * getting the error, taking a break and trying again forever, they all go on
   * hold until the owner signs in (or fixes the key) and reopens them.
   */
  private signedOut(agentId: string) {
    const who = this.staff.get(agentId);
    const eng = engineIn(this.settings, who?.engine ?? this.settings.defaultEngine);
    const keyed = !!eng.provider || eng.auth === 'key';
    const harness = harnessName(eng);
    const why = keyed ? `${eng.name} turned down its API key: {name} is on hold until it's fixed in Settings` : `${harness} is signed out: {name} is on hold until you sign in again`;
    this.note(agentId, keyed ? `${eng.name} turned down its API key` : `${harness} is signed out`);
    for (const [id, s] of this.staff)
      if (s.phase !== 'home' && !s.held && engineIn(this.settings, s.engine).id === eng.id) {
        this.hold(id, why);
        this.heldForLogin.set(id, eng.id);
      }
  }

  /**
   * A limit is reached: the plan's (every call on the Claude plan fails until it
   * resets) or the spending cap (nothing more on engines paid by the token until
   * the day or month is over). Rather than each agent getting the error and
   * stopping for good, everyone it applies to goes on hold (keeping every job and
   * conversation) and gets back to work by themselves when it resets: when it
   * was said, or the full window's reset, or else in half an hour.
   */
  private limitHit(agentId: string, resetsAt?: number, spend = false) {
    const who = this.staff.get(agentId);
    const pool: Pool = spend ? 'metered' : who ? this.poolOf(who) : 'plan';
    const windows = this.windows.get(pool) ?? {};
    const full = Object.values(windows).filter((w) => w.utilization >= 0.98 && w.resetsAt * 1000 > Date.now());
    const reset = resetsAt ? resetsAt * 1000 : full.length ? Math.max(...full.map((w) => w.resetsAt * 1000)) : Date.now() + 30 * 60_000;
    const d = new Date(reset);
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const at = d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
    const kind = planKind(pool);
    const limit = kind === 'chatgpt' ? "ChatGPT plan's usage limit" : kind === 'google' ? "Google account's quota" : "plan's usage limit";
    // another account says which: "ChatGPT plan's usage limit (Codex 2)"
    const what = spend ? 'spending cap' : pool === 'metered' ? 'API usage limit' : isOtherAccount(pool) ? `${limit} (${poolName(pool, this.settings).replace(/^.*\((.*)\)$/, '$1')})` : limit;
    this.note(agentId, `Hit the ${what} (lifts about ${at})`);
    const held = this.heldForLimit.get(pool) ?? new Set<string>();
    for (const [id, s] of this.staff)
      if (s.phase !== 'home' && !s.held && this.poolOf(s) === pool) {
        this.hold(id, `The ${what} is reached: {name} is on hold until it lifts (about ${at})`);
        held.add(id);
      }
    this.heldForLimit.set(pool, held);
    this.waitForReset(pool, reset);
  }

  /** Bring them back once the limit resets (remembered, so closing the app in the meantime doesn't strand them). */
  private waitForReset(pool: Pool, reset: number) {
    this.resets.set(pool, reset);
    this.saveLimitHolds();
    window.clearTimeout(this.limitTimer.get(pool));
    // a minute's slack, so the window has really reset
    this.limitTimer.set(pool, window.setTimeout(() => this.limitReset(pool), Math.max(60_000, reset - Date.now() + 60_000)));
  }

  /** When each pool's limit lifts. */
  private resets = new Map<Pool, number>();

  private saveLimitHolds() {
    const holds: LimitHolds = {};
    for (const [pool, ids] of this.heldForLimit) if (ids.size) holds[pool] = { ids: [...ids], reset: this.resets.get(pool) ?? Date.now() };
    try {
      if (Object.keys(holds).length) localStorage.setItem(LIMIT_KEY, JSON.stringify(holds));
      else localStorage.removeItem(LIMIT_KEY);
    } catch {
      // not remembered: they stay on hold after a restart until reopened
    }
  }

  /** The limit has reset: whoever was held for it goes back to work, a little apart (anyone the owner held stays held). */
  private limitReset(pool: Pool) {
    const ids = [...(this.heldForLimit.get(pool) ?? [])];
    this.heldForLimit.delete(pool);
    this.resets.delete(pool);
    this.saveLimitHolds();
    ids.forEach((id, i) =>
      window.setTimeout(() => {
        const s = this.staff.get(id);
        if (!s?.held) return;
        this.note(id, `The ${pool === 'metered' ? 'spending' : 'usage'} limit has lifted: ${s.name} is back to work`);
        this.unhold(id);
      }, i * 1500),
    );
  }

  /** Signed in again: whoever was put on hold for it goes back to what they were doing (anyone the owner held stays held). */
  private signedIn(engine?: string) {
    const ids = [...this.heldForLogin].filter(([, e]) => !engine || e === engine).map(([id]) => id);
    for (const id of ids) this.heldForLogin.delete(id);
    ids.forEach((id, i) =>
      window.setTimeout(() => {
        const s = this.staff.get(id);
        if (!s?.held) return;
        this.note(id, `Signed in again: ${s.name} is back to work`);
        this.unhold(id);
      }, i * 1500),
    );
  }

  unhold(agentId: string) {
    const s = this.staff.get(agentId);
    // still wrapping up for a pause that's been called off: they just carry on
    if (s?.pausing) {
      window.clearTimeout(s.pauseTimer);
      s.pausing = null;
      s.pauseOff = true;
      return;
    }
    if (!s?.held) return;
    this.heldForLogin.delete(agentId);
    for (const held of this.heldForLimit.values()) held.delete(agentId);
    const phase = s.held;
    s.held = null;
    s.resumeNext = !!s.session;
    const team = this.teamOf(s);
    if (s.role === 'worker' && team?.job && s.assignment && !s.desk) {
      // handed a task while on hold, before they had a branch: set it up now
      const task = s.assignment;
      s.assignment = null;
      void this.assign(team, agentId, task);
    } else this.resume(agentId, phase, 'Back from hold');
    const inbox = s.inbox.splice(0);
    for (const text of inbox) {
      if (s.alive) this.send(agentId, text);
      else this.say(agentId, text);
    }
  }

  /** Pick up where they were: back to the job, back in line, or looking for the next idea. */
  private resume(agentId: string, phase: Phase, why = 'Back at the office') {
    const s = this.staff.get(agentId);
    if (!s) return;
    this.note(agentId, why);
    const team = this.teamOf(s);
    if (s.role === 'worker') {
      if (team?.job && s.desk && s.assignment) {
        this.setPhase(s, 'work');
        s.idea = team.job.idea;
        s.workCwd = s.desk.cwd;
        this.note(agentId, `Back on ${this.nameOf(team.manager)}'s task`);
        this.emitNow(agentId, 'thinking');
        const prompt = `Task from ${this.nameOf(team.manager)}: ${s.assignment}\n\nThe team's job, for context:\n${jobBrief(team.job.idea)}\n\n${RESUME}`;
        this.launch(agentId, { cwd: s.desk.cwd, system: this.workerSystem(s), prompt, mode: this.workMode(s.desk.mode) });
      } else {
        s.assignment = null;
        this.standby(agentId);
      }
      return;
    }
    if (phase === 'stopped' && s.idea && !s.workCwd) {
      // approved, but its folder never got set up: wait for a message to try again
      s.stuck = s.idea;
      this.setPhase(s, 'stopped');
      this.emitNow(agentId, 'idle', `Couldn't start "${s.idea.title}". Message them to try again.`);
    } else if ((phase === 'work' || phase === 'stopped') && s.idea && s.workCwd) {
      this.setPhase(s, 'work');
      this.note(agentId, `Picking "${s.idea.title}" back up`);
      this.emitNow(agentId, 'thinking', `Back on "${s.idea.title}"`);
      const system = team?.job ? MANAGER_WORK_PROMPT(s.name, team.workers.map((w) => this.nameOf(w)), team.job.branch) : s.idea.here ? WORK_HERE_PROMPT(s.name) : WORK_PROMPT(s.name, !s.idea.path, !!s.idea.handoff);
      this.launch(agentId, { cwd: s.workCwd, system, prompt: `${jobBrief(s.idea)}\n\n${RESUME}`, mode: this.workMode(s.workMode) });
    } else if (phase === 'research' && s.parcel) {
      // reading a package when the office closed: read it again
      this.note(agentId, `Back to reading ${s.parcel.name}`);
      this.plan(agentId);
    } else if ((phase === 'queued' || phase === 'pitching') && s.idea) {
      // still has the idea: straight back in line (or, with pitches off, to work)
      this.pitchOrStart(agentId, `Still has the idea for ${s.idea.project}, waiting to see ${OWNER}`);
    } else if (phase === 'research' && s.session?.cwd === '' && s.orders) {
      // working out what the owner asked: same conversation, so they still know what they'd looked at
      this.research(agentId, RESUME_RESEARCH);
    } else {
      s.idea = null;
      s.workCwd = null;
      s.resumeNext = false;
      this.research(agentId);
    }
  }

  fire(agentId: string) {
    const s = this.staff.get(agentId);
    if (!s) return;
    const team = this.teamOf(s);
    if (team?.manager === agentId) this.disbandTeam(team.id);
    else if (team) {
      team.workers = team.workers.filter((w) => w !== agentId);
      if (team.job && this.staff.get(team.manager)?.alive)
        this.send(team.manager, `${s.name} was let go by ${OWNER}. If their part isn't merged yet, hand it to someone else or do it yourself.`);
      this.note(team.manager, `${s.name} was let go`);
      this.pushTeams();
    }
    this.reset(agentId);
    this.staff.delete(agentId);
    this.checkAllDone();
  }

  settled(agentId: string) {
    const s = this.staff.get(agentId);
    if (s?.collecting) return this.collected(agentId);
    if (!s || s.phase !== 'queued' || this.line[0] !== agentId || !s.idea || s.pitched) return;
    s.pitched = true;
    this.hooks.pitch(agentId, s.idea);
    if (this.autoApprove) window.setTimeout(() => this.decide(agentId, { kind: 'approve' }), 1500);
  }

  resolve(agentId: string, approved: boolean) {
    const s = this.staff.get(agentId);
    const p = s?.permissions.shift();
    if (!s || !p) return;
    if (p.ask?.kind === 'install') void this.install(agentId, p.ask.plugin, approved);
    else if (p.ask?.kind === 'question') {
      this.bridge.answer(agentId, p.requestId, false, p.input, `${OWNER} skipped the question. Use your best judgement and say what you picked.`);
      this.note(agentId, `${OWNER} skipped the question`);
    } else {
      this.bridge.answer(agentId, p.requestId, approved, p.input, approved ? undefined : `${OWNER} said no. Find another way or ask.`);
      this.note(agentId, approved ? `${OWNER} approved: ${p.text}` : `${OWNER} denied: ${p.text}`);
    }
    this.nextHand(agentId, s);
  }

  answer(agentId: string, answers: Record<string, string>) {
    const s = this.staff.get(agentId);
    const p = s?.permissions[0];
    if (!s || p?.ask?.kind !== 'question') return;
    s.permissions.shift();
    this.bridge.answer(agentId, p.requestId, true, { ...(p.input as object), answers });
    const said = Object.values(answers).join(' · ');
    this.note(agentId, `${OWNER} answered: ${said}`, { k: 'user', text: said });
    this.nextHand(agentId, s);
  }

  /** One hand answered: raise it again for the next request, or get back to work. */
  private nextHand(agentId: string, s: Staff) {
    const next = s.permissions[0];
    if (next) this.emitNow(agentId, 'awaiting', next.text, next.ask);
    else this.show(agentId, 'thinking');
  }

  /** Raise a hand: the owner gets asked in the terminal and the OKs panel. */
  private raise(agentId: string, s: Staff, p: Permission) {
    s.permissions.push(p);
    if (s.permissions.length === 1) this.emitNow(agentId, 'awaiting', p.text, p.ask);
  }

  /** The owner answered an agent's request for a plugin. Yes: install it and restart them with it loaded. */
  private async install(agentId: string, plugin: string, ok: boolean) {
    const s = this.staff.get(agentId)!;
    const tell = (text: string) => {
      if (s.alive) this.send(agentId, text);
      else s.mail.push(text);
    };
    if (!ok) {
      this.note(agentId, `${OWNER} said no to installing ${plugin}`);
      return tell(`${OWNER} said no to installing ${plugin}. Carry on without it.`);
    }
    this.note(agentId, `Installing ${plugin}...`);
    const r = await this.bridge.install(s.engine, plugin);
    if (!this.staff.has(agentId)) return;
    if (!r.ok) {
      this.note(agentId, `Couldn't install ${plugin}: ${r.text}`);
      return tell(`Installing ${plugin} didn't work (${r.text}). Carry on without it.`);
    }
    this.note(agentId, `Installed ${plugin}`);
    this.hooks.term(agentId, { k: 'out', text: r.text });
    const cfg = s.lastCfg;
    const back = `${plugin} is installed and its skills are loaded now. Carry on with what you were doing.`;
    if (!cfg || s.held) return void s.mail.push(back);
    // a new session picks up the new skills; resuming keeps the conversation
    this.stopProc(agentId);
    s.alive = false;
    s.resumeNext = !!s.session;
    this.launch(agentId, { ...cfg, prompt: back });
  }

  decide(agentId: string, d: Decision) {
    const s = this.staff.get(agentId);
    if (!s || !this.line.includes(agentId) || !s.idea) return;
    this.leaveLine(agentId);
    const idea = s.idea;
    s.seen.add(idea.title);
    if (idea.handoff && d.kind === 'instead') return this.replan(agentId, d.text, d.pictures ?? []);
    if (idea.handoff) s.parcel = null;
    if (d.kind === 'approve') {
      this.note(agentId, `${OWNER} approved "${idea.title}"`);
      void this.startWork(agentId, idea);
    } else if (idea.handoff && d.kind === 'reject') {
      this.note(agentId, `${OWNER} passed on the plan for ${idea.handoff.name}; the package is put aside`);
      this.idle(agentId, 'Put the package aside. Hand it over again, or message them, to have another go.');
    } else if (d.kind === 'reject') {
      this.note(agentId, `${OWNER} passed on "${idea.title}"`);
      // the next idea waits until they've been left with nothing to do for a while again
      if (s.ideas) this.rest(agentId);
      else this.idle(agentId);
    } else {
      this.note(agentId, `${OWNER}: not that. ${d.text}${pictureNote(d.pictures)}`, { k: 'user', text: `Not that. ${d.text}`, pics: d.pictures?.length });
      s.orders = d.text;
      s.ordersPictures = d.pictures ?? [];
      this.backToResearch(agentId, content(ORDERS_PROMPT(d.text, s.role === 'manager'), s.ordersPictures));
    }
  }

  // ---------------------------------------------------------------- hand-offs

  handOff(agentId: string, handoff: Handoff, text: string, pictures: Picture[] = []): void {
    const s = this.staff.get(agentId);
    if (!s) return;
    // workers take their work from the manager: the package goes to them
    const team = this.teamOf(s);
    if (s.role === 'worker' && team) {
      this.note(agentId, `${OWNER} handed over ${handoff.name}; it goes to ${this.nameOf(team.manager)}, who plans the team's work`);
      return this.handOff(team.manager, handoff, text, pictures);
    }
    const bits = [`${handoff.files} file${handoff.files === 1 ? '' : 's'}`, ...(handoff.brief ? [`brief ${handoff.brief}`] : []), ...(handoff.links.length ? [`${handoff.links.length} link${handoff.links.length === 1 ? '' : 's'}`] : []), ...(handoff.skipped.length ? [`${handoff.skipped.length} secret file${handoff.skipped.length === 1 ? '' : 's'} left out`] : [])];
    this.note(agentId, `${OWNER} handed over a package: ${handoff.name} (${bits.join(', ')})${pictureNote(pictures)}`, { k: 'user', text: `▤ ${handoff.name} (${bits.join(', ')})${text ? `\n${text}` : ''}`, pics: pictures.length });
    this.parcelPics.set(handoff.id, pictures);
    s.parcels.push(handoff);
    this.pushParcels();
    if (this.freeFor(s)) this.collect(agentId);
    else this.note(agentId, `It's in the mail room; ${s.name} collects it once ${s.held ? "they're back" : 'free'}`);
  }

  /** Free to pick up a package now: nothing the owner approved or asked is under way. */
  private freeFor(s: Staff) {
    if (s.held || this.background || s.parcel) return false;
    if (s.phase === 'idle' || s.phase === 'break' || s.phase === 'home') return true;
    // looking for an idea of their own, or with their own idea in line: the package comes first
    if (s.phase === 'research') return !s.orders && !s.chatting;
    if (s.phase === 'queued' || s.phase === 'pitching') return true;
    return s.phase === 'stopped' && !s.idea;
  }

  /** Off to the mail room to pick up the next package. */
  private collect(agentId: string) {
    const s = this.staff.get(agentId)!;
    const h = s.parcels.shift();
    if (!h) return;
    window.clearTimeout(s.breakTimer);
    window.clearTimeout(s.restTimer);
    s.resting = null;
    if (s.alive) this.stopProc(agentId);
    s.alive = false;
    if (this.line.includes(agentId)) {
      if (s.idea) this.note(agentId, `Put "${s.idea.title}" aside for the package`);
      this.leaveLine(agentId);
    }
    s.idea = null;
    s.pitched = false;
    s.nudged = false;
    s.orders = null;
    s.chatting = null;
    s.permissions = [];
    s.resumeNext = false;
    s.parcel = h;
    s.collecting = true;
    this.setPhase(s, 'research');
    this.emitNow(agentId, 'collecting', `Collecting ${h.name} from the mail room`);
    // the walk ends in settled(); if it never does (no character to walk), carry on anyway
    window.clearTimeout(s.collectTimer);
    s.collectTimer = window.setTimeout(() => this.collected(agentId), 25_000);
  }

  /** Got it: back to the desk to read it and work out a plan. */
  private collected(agentId: string) {
    const s = this.staff.get(agentId);
    if (!s?.collecting || !s.parcel) return;
    s.collecting = false;
    window.clearTimeout(s.collectTimer);
    this.pushParcels();
    this.note(agentId, `Picked up ${s.parcel.name}; reading it`);
    this.plan(agentId);
  }

  /** Read the package (read-only, at the "answers" effort) and come back with a plan. */
  private plan(agentId: string, message?: Content) {
    const s = this.staff.get(agentId)!;
    const h = s.parcel!;
    this.setPhase(s, 'research');
    s.idea = null;
    s.nudged = false;
    s.pitched = false;
    const team = this.leads(s);
    const system = HANDOFF_PLAN_PROMPT(s.name, team ? team.workers.map((w) => this.nameOf(w)) : []);
    const prompt = message ?? content(`${HANDOFF_PICKUP(h)}${this.projectsBrief()}`, this.parcelPics.get(h.id) ?? []);
    // a link to read needs the full toolset (the Artifact tool); otherwise a lean, cheap session
    this.launch(agentId, { cwd: h.dir, model: s.model || undefined, system, prompt, mode: 'default', lean: !h.links.length, effort: this.quickEffort });
    this.emitNow(agentId, 'reading', `Reading ${h.name}`);
  }

  /** The owner answered the plan with changes: same conversation, a revised plan. */
  private replan(agentId: string, text: string, pictures: Picture[]) {
    const s = this.staff.get(agentId)!;
    this.note(agentId, `${OWNER} on the plan: ${text}${pictureNote(pictures)}`, { k: 'user', text, pics: pictures.length });
    s.parcel = s.idea?.handoff ?? s.parcel;
    if (!s.parcel) return;
    s.resumeNext = !!s.session && s.session.cwd === s.parcel.dir;
    this.plan(agentId, content(s.resumeNext ? HANDOFF_REPLAN(text) : `${HANDOFF_PICKUP(s.parcel)}${this.projectsBrief()}\n\n${HANDOFF_REPLAN(text)}`, pictures));
  }

  /** How many packages are in the mail room: waiting, or not yet picked up. */
  private pushParcels() {
    let n = 0;
    for (const s of this.staff.values()) n += s.parcels.length + (s.collecting ? 1 : 0);
    this.hooks.parcels(n);
  }

  /**
   * The owner's message to someone; `via` when a colleague passes it on (what
   * their terminal shows: who passed it on, and what they wrote).
   */
  say(agentId: string, text: string, pictures: Picture[] = [], via?: { from: string; text: string }) {
    const s = this.staff.get(agentId);
    if (!s) return;
    // just restored and not back yet: this is what they come back to (resume() would start over on top of it)
    if (this.returning.delete(agentId)) this.note(agentId, 'Back at the office');
    // what the owner said to them (not what came through someone): theirs to pass on
    s.ownerAsk = via ? null : { text, at: Date.now() };
    const shown = via ? { label: `${via.from} for ${OWNER}: ${via.text}`, line: { k: 'user' as const, from: via.from, text: via.text } } : { label: `${OWNER}: ${text}`, line: { k: 'user' as const, text } };
    const says = via ? text : `${OWNER} says: ${text}`;
    // talking to someone with a pitch waiting means "not that, do this instead"
    if (s.pitched || (s.phase === 'queued' && s.idea)) return this.decide(agentId, { kind: 'instead', text, pictures });
    // a package they couldn't make a plan for: try again, with these words
    if (s.parcel && !s.alive && !s.collecting && !s.held && (s.phase === 'idle' || s.phase === 'stopped')) return this.replan(agentId, text, pictures);
    if (s.held) {
      this.note(agentId, `${shown.label} (on hold; they'll get this when reopened)`, shown.line);
      this.hooks.term(agentId, { k: 'note', text: "On hold: they'll get this when reopened" });
      s.inbox.push(text);
      return;
    }
    this.note(agentId, `${shown.label}${pictureNote(pictures)}`, { ...shown.line, pics: pictures.length });
    s.stalled = false;
    let message = content(text, pictures);
    if (s.stuck && !s.alive) {
      // the approved job never got going: try it again, with these words added to it
      const idea = s.stuck;
      s.stuck = null;
      if (!/^(ok(ay)?|go( ahead)?|yes|retry|try again|continue|do it)\b/i.test(text.trim()) || text.trim().split(/\s+/).length > 8) idea.orders = idea.orders ? `${idea.orders}\n\nAnd: ${text}` : text;
      if (pictures.length) idea.pictures = [...(idea.pictures ?? []), ...pictures];
      this.note(agentId, `Trying "${idea.title}" again`);
      return void this.startWork(agentId, idea);
    }
    if (s.phase === 'break' && s.alive && s.context > this.contextCap) {
      // still chatting about the finished work, but that conversation is too long to keep going
      this.stopProc(agentId);
      s.alive = false;
      if (s.last) s.last.context = s.context;
    }
    if (s.phase === 'break' && s.alive) {
      // still chatting about the finished work: keep that session
      window.clearTimeout(s.breakTimer);
      this.setPhase(s, 'work');
      s.followUp = text;
      this.reopenJob(s);
      if (s.idea) message = content(FOLLOW_UP(text, s.idea, this.crewOf(s)), pictures);
    } else if (!s.alive && (s.phase === 'idle' || s.phase === 'break') && !this.elsewhere(s, text) && this.followUp(agentId, text, pictures)) return;
    else if (!s.alive && s.phase === 'stopped' && s.idea && s.workCwd && s.role !== 'worker') {
      // Claude Code stopped mid-job: pick the job back up, with this message first
      s.mail.push(says);
      s.resumeNext = !!s.session;
      return this.resume(agentId, 'stopped', 'Picking the job back up');
    }
    if (s.alive && s.phase === 'research' && !s.orders && !s.parcel && s.role !== 'worker') {
      // looking around for an idea of their own: the owner's ask comes first, and a job from it needs no approval
      s.chatting = text;
      s.asker = null;
      this.send(agentId, content(CHAT(says), pictures));
    } else if (s.alive) this.send(agentId, message);
    else if (s.role === 'worker') this.wake(agentId, says, pictures);
    else {
      // a question or a chat gets an answer; only something to do becomes a pitch
      s.chatting = text;
      s.asker = null;
      this.research(agentId, CHAT(says), pictures);
    }
  }

  /**
   * A worker who isn't running got a message from the owner: start them up to
   * answer it themselves, in their last conversation so they remember what
   * they did. Mid-task they answer and carry on; between tasks they just answer.
   */
  private wake(agentId: string, text: string, pictures: Picture[] = [], fromColleague = false) {
    const s = this.staff.get(agentId)!;
    const team = this.teamOf(s);
    const manager = this.nameOf(team?.manager ?? '');
    const onTask = !!(s.desk && team?.job && s.assignment);
    this.setPhase(s, onTask ? 'work' : 'standby');
    s.resumeNext = !!s.session;
    s.handoff = s.lastReport && `What you reported for your last task:\n${short(s.lastReport, 800)}`;
    const others = team ? [team.manager, ...team.workers].filter((id) => id !== agentId).map((id) => this.nameOf(id)) : [];
    const system = onTask ? this.workerSystem(s) : WORKER_FREE_PROMPT(s.name, manager, others);
    const prompt = onTask ? `${text}\n\n(Answer that, then carry on with your task if it isn't done.)` : text;
    this.emitNow(agentId, 'thinking', 'Reading your message');
    this.launch(agentId, {
      // their worktree may be gone once the job was merged: then they start from the projects folder
      cwd: s.desk?.cwd ?? s.session?.cwd ?? '', anywhere: true, model: s.model || this.defaultModel(s),
      system, prompt: content(prompt, pictures), mode: this.workMode(s.desk?.mode ?? s.workMode),
      // a colleague's question between tasks only needs an answer
      ...(fromColleague && !onTask ? { effort: this.quickEffort } : {}),
    });
  }

  /** The approved job couldn't start: keep it, so the next message tries again instead of starting over. */
  private setupFailed(agentId: string, idea: Idea, why: string) {
    const s = this.staff.get(agentId);
    if (!s) return;
    this.note(agentId, why);
    s.stuck = idea;
    s.idea = idea;
    this.setPhase(s, 'stopped');
    this.emitNow(agentId, 'idle', `Couldn't start "${idea.title}". Message them to try again.`);
    this.checkAllDone();
  }

  /** A manager talking about the team's finished job gets it back, so they can hand out more of it. */
  private reopenJob(s: Staff) {
    const team = this.teamOf(s);
    if (team && s.role === 'manager' && !team.job && s.last?.job && s.last.team === team.id) team.job = s.last.job;
  }

  /** A manager's workers by name, while their team has a job on (a finished one counts once reopened). */
  private crewOf(s: Staff) {
    const team = this.teamOf(s);
    return team?.job && s.role === 'manager' ? team.workers.map((w) => this.nameOf(w)) : [];
  }

  /** The terminal's folder a message is about (see remote.ts withProject), or ''. */
  private hereIn(text: string) {
    return [...this.here].find((p) => text.includes(`project at ${p},`) || text.includes(`project at ${p}.`)) ?? '';
  }

  /** About the terminal's folder, while their last job was somewhere else: a new job, not more of that one. */
  private elsewhere(s: Staff, text: string) {
    const about = this.hereIn(text);
    return !!about && s.last?.idea.path !== about;
  }

  /** Free, and asked something: pick the finished job's conversation back up instead of starting from nothing. */
  private followUp(agentId: string, text: string, pictures: Picture[]) {
    const s = this.staff.get(agentId)!;
    const last = s.last;
    if (!last || s.role === 'worker') return false;
    window.clearTimeout(s.breakTimer);
    window.clearTimeout(s.restTimer);
    s.resting = null;
    this.setPhase(s, 'work');
    s.followUp = text;
    s.idea = last.idea;
    s.workCwd = last.cwd;
    s.workMode = last.mode;
    s.session = last.session;
    s.context = last.context ?? UNKNOWN;
    s.handoff = last.summary ? `What you reported when you finished it:\n${short(last.summary, 800)}` : null;
    s.resumeNext = !!last.session && last.session.cwd === last.cwd;
    this.reopenJob(s);
    const team = this.teamOf(s);
    const system = team?.job && s.role === 'manager' ? MANAGER_WORK_PROMPT(s.name, team.workers.map((w) => this.nameOf(w)), team.job.branch) : last.idea.here ? WORK_HERE_PROMPT(s.name) : WORK_PROMPT(s.name, !last.idea.path);
    this.emitNow(agentId, 'thinking', `About "${last.idea.title}"`);
    this.launch(agentId, { cwd: last.cwd, system, prompt: content(FOLLOW_UP(text, last.idea, this.crewOf(s)), pictures), mode: this.workMode(last.mode) });
    return true;
  }

  /** Done answering about the finished job: back to a break, and the countdown to a pitch starts again. */
  private endFollowUp(agentId: string, s: Staff, text: string) {
    const asked = s.followUp;
    s.followUp = null;
    // a resumed conversation can come back under a new id: keep the one to pick up next time
    if (s.last && s.session?.cwd === s.last.cwd) Object.assign(s.last, { session: s.session, context: s.context });
    const team = this.teamOf(s);
    if (team && s.role === 'manager') team.job = null;
    if (NEW_JOB.test(text)) {
      // something new after all: work out the job from what the owner said, and start on it
      if (asked) {
        this.reset(agentId);
        s.orders = asked;
        return this.research(agentId, ORDERS_PROMPT(asked, s.role === 'manager'));
      }
    }
    this.setPhase(s, 'break');
    this.emitNow(agentId, 'idle', 'Coffee break');
    window.clearTimeout(s.breakTimer);
    s.breakTimer = window.setTimeout(() => s.phase === 'break' && this.research(agentId), 15000);
  }

  setModel(agentId: string, model: string) {
    const s = this.staff.get(agentId);
    if (!s) return;
    s.model = model;
    s.wrongModel = undefined;
    if (s.alive && model) this.bridge.setModel(agentId, model);
    this.note(agentId, `Model: ${model || (this.defaultModel(s) ? `${modelName(this.settings, s.engine, this.defaultModel(s)!)} (the default for workers)` : 'Claude Code default')}${s.alive && !model ? ' (from the next task)' : ''}`);
  }

  modelOf(agentId: string) {
    return this.staff.get(agentId)?.model ?? '';
  }

  setSkills(agentId: string, skills: string[]) {
    const s = this.staff.get(agentId);
    if (!s) return;
    s.skills = skills;
    this.note(agentId, `Skills: ${skills.join(', ') || 'none'}${s.alive ? ' (from their next job)' : ''}`);
  }

  skillsOf(agentId: string) {
    return this.staff.get(agentId)?.skills ?? [];
  }

  setIdeas(agentId: string, on: boolean) {
    const s = this.staff.get(agentId);
    if (!s || s.ideas === on) return;
    s.ideas = on;
    this.note(agentId, on ? `${OWNER} asked ${s.name} to come up with ideas` : `${OWNER} told ${s.name} to stop coming up with ideas`);
    if (s.held || s.role === 'worker') return; // picked up when reopened; workers take tasks from their manager
    if (on && s.phase === 'idle') this.research(agentId);
    // still looking for an idea of their own: stop; anything the owner asked for carries on
    else if (!on && (s.phase === 'idle' || (s.phase === 'research' && !s.orders))) this.idle(agentId);
  }

  setFrugal(agentId: string, on: boolean) {
    const s = this.staff.get(agentId);
    if (!s || s.frugal === on) return;
    s.frugal = on;
    this.note(agentId, on ? `${OWNER} asked ${s.name} to keep usage low` : `${OWNER} told ${s.name} usage doesn't need saving any more`);
    // lighter effort comes with the next start; how to work is told now if they're running
    if (s.alive && !s.held) this.send(agentId, on ? `${FRUGAL} This counts from now on. Reply in one line, then carry on.` : `${OWNER}: you don't need to save usage any more; work the way the job needs. Reply in one line, then carry on.`);
  }

  usageOf(agentId: string) {
    const s = this.staff.get(agentId);
    return s ? { tokens: s.usage.tokens + s.turnTokens, cost: s.usage.cost, turn: s.turnTokens } : null;
  }

  setEngine(agentId: string, engine: string) {
    const s = this.staff.get(agentId);
    if (!s || s.engine === engine) return;
    s.engine = engine;
    s.model = '';
    this.note(agentId, `Engine: ${engineIn(this.settings, engine).name}${s.alive ? ' (from the next task)' : ''}`);
  }

  statusOf(agentId: string): AgentStatus {
    const s = this.staff.get(agentId)!;
    const working = s.phase === 'work' || s.phase === 'break';
    return {
      phase: s.pitched ? 'pitching' : s.phase,
      since: s.since,
      project: s.idea?.project ?? null,
      branch: working ? s.desk?.branch ?? s.idea?.branch ?? null : null,
      engine: s.engine,
      ideas: s.ideas,
      frugal: s.frugal,
      pitch: s.phase === 'queued' && s.idea && !s.orders ? s.idea : null,
      session: s.session,
      ranOn: s.lastModel ?? s.model,
      answeredBy: s.answeredBy,
      wrongModel: s.wrongModel,
    };
  }

  workingCount() {
    return [...this.staff.values()].filter((s) => s.phase === 'work').length;
  }

  setBackground(on: boolean) {
    this.background = on;
    for (const [id, s] of this.staff) {
      if (on && s.phase !== 'work' && s.phase !== 'held' && !(s.role === 'worker' && this.teamOf(s)?.job)) this.goHome(id);
      if (!on && s.phase === 'home') {
        this.note(id, 'Back at the office');
        this.research(id);
      }
    }
    // back from the background with pitches off: what waited (nothing new starts while hidden) starts now
    if (!on && !this.pitching) this.startTheLine();
    this.checkAllDone();
  }

  /** Finished (or not needed) while the window is hidden: stop and go home. */
  private goHome(agentId: string) {
    const s = this.staff.get(agentId)!;
    if (s.phase === 'home') return;
    this.reset(agentId);
    this.setPhase(s, 'home');
    this.note(agentId, 'Went home');
    this.emitNow(agentId, 'idle', 'Gone home');
  }

  private checkAllDone() {
    if (this.background && !this.workingCount()) this.hooks.allDone();
  }

  private setPhase(s: Staff, phase: Phase) {
    if (s.phase === phase) return;
    s.phase = phase;
    s.since = Date.now();
  }

  /** Permission mode for approved work: full access, auto mode, or the place's own (acceptEdits in a worktree, ask in place). */
  private workMode(placeMode: string) {
    const a = this.settings.approvals;
    return a === 'full' ? 'bypassPermissions' : a === 'auto' ? 'auto' : placeMode;
  }

  interrupt(agentId: string) {
    const s = this.staff.get(agentId);
    if (!s?.alive) return;
    this.bridge.interrupt(agentId);
    this.note(agentId, `${OWNER} told them to stop`);
  }

  // ---------------------------------------------------------------- teams

  createTeam(t: Omit<Team, 'id'>, pictures: Picture[] = [], handoff: Handoff | null = null) {
    const team: TeamState = { ...t, id: teamId(), job: null };
    const members = [t.manager, ...t.workers];
    for (const id of members) {
      const s = this.staff.get(id);
      if (!s) return;
      if (s.team) this.removeFromTeam(id);
      this.reset(id);
    }
    this.teams.set(team.id, team);
    for (const id of members) {
      const s = this.staff.get(id)!;
      s.team = team.id;
      s.role = id === t.manager ? 'manager' : 'worker';
      this.note(id, `Joined ${team.name} as ${s.role === 'manager' ? 'the manager' : `a worker under ${this.nameOf(t.manager)}`}`);
    }
    for (const w of t.workers) this.standby(w);
    const m = this.staff.get(t.manager)!;
    if (handoff) {
      this.pushTeams();
      return this.handOff(t.manager, handoff, t.task?.trim() ?? '', pictures);
    }
    if (t.task?.trim()) {
      m.orders = t.task.trim();
      m.ordersPictures = pictures;
      this.research(t.manager, ORDERS_PROMPT(m.orders, true), pictures);
    } else this.research(t.manager); // no task yet: they wait for one, unless their ideas box is ticked
    this.pushTeams();
  }

  disbandTeam(teamId: string) {
    const team = this.teams.get(teamId);
    if (!team) return;
    this.teams.delete(teamId);
    [team.manager, ...team.workers].forEach((id, i) => {
      const s = this.staff.get(id);
      if (!s) return;
      this.reset(id);
      s.team = s.role = null;
      this.note(id, `${team.name} was deleted; back to working solo`);
      // anyone on hold stays put; reopening them starts them solo
      if (s.held) s.held = 'research';
      // unless they've been put on another team in the meantime
      else window.setTimeout(() => this.staff.get(id) === s && !s.held && !s.team && this.research(id), i * 1500);
    });
    this.pushTeams();
  }

  /** `only`: who it's for ("I only want Linda to respond"); the rest of the team hears it but stays quiet. */
  sayTeam(teamId: string, text: string, pictures: Picture[] = [], only?: string[]) {
    const team = this.teams.get(teamId);
    if (!team) return;
    const members = [team.manager, ...team.workers];
    const meant = only?.filter((id) => members.includes(id));
    const forAll = !meant?.length;
    const to = forAll ? '' : meant!.map((id) => this.nameOf(id)).join(' and ');
    const message = forAll ? `${OWNER}, to the whole team: ${text}` : `${OWNER}, to ${to} only (the rest of the team hears it but won't answer): ${text}`;
    for (const w of team.workers) {
      const s = this.staff.get(w);
      if (!s) continue;
      if (!forAll && !meant!.includes(w)) {
        this.overhear(w, to, text);
        continue;
      }
      this.note(w, `${OWNER} (to ${forAll ? team.name : to}): ${text}${pictureNote(pictures)}`, { k: 'user', text, pics: pictures.length });
      if (s.held) s.inbox.push(message);
      else if (s.alive) this.send(w, content(message, pictures));
      else this.wake(w, message, pictures);
    }
    // the manager acts on it: it may be a task, an answer to a pitch, or a change of plan
    if (forAll || meant!.includes(team.manager)) this.say(team.manager, text, pictures);
    else this.overhear(team.manager, to, text);
  }

  /**
   * The owner said something to someone else on the team: it's kept for this
   * person's next prompt, so they know about it, but nothing starts them up
   * or asks them to answer.
   */
  private overhear(agentId: string, to: string, text: string) {
    const s = this.staff.get(agentId);
    if (!s) return;
    this.note(agentId, `${OWNER} (to ${to}, not to them): ${text}`);
    const message = `${OWNER} said this to ${to}, not to you, so you didn't answer: ${text}`;
    if (s.held) s.inbox.push(message);
    else s.mail.push(message);
  }

  /**
   * A colleague's message: straight in if they're running. Someone free who isn't
   * running is started up to answer it; anyone else (held, gone home, mid-job but
   * stopped, waiting to pitch) gets it with their next prompt.
   */
  private deliver(fromId: string, toId: string, text: string, fyi = false) {
    const s = this.staff.get(toId);
    if (!s) return;
    const from = this.nameOf(fromId);
    const mate = !!s.team && this.staff.get(fromId)?.team === s.team;
    const message = `${from} (${mate ? 'teammate' : 'colleague'}) says: ${text}`;
    if (this.returning.delete(toId)) this.note(toId, 'Back at the office');
    this.note(toId, `${from}: ${text}`, { k: 'user', from, text });
    if (s.held) s.inbox.push(message);
    // needs no answer: it goes along with whatever they're told next
    else if (fyi && s.alive) s.later.push(message);
    else if (fyi) s.mail.push(message);
    else if (s.alive) this.send(toId, message);
    else if (this.background || s.phase === 'home') s.mail.push(message);
    else if (s.role === 'worker' && this.teamOf(s)) this.wake(toId, message, [], true);
    else if ((s.phase === 'idle' || s.phase === 'break') && !s.pitched) {
      window.clearTimeout(s.breakTimer);
      s.chatting = message;
      s.asker = from;
      this.research(toId, COLLEAGUE(message, from));
    } else s.mail.push(message);
  }

  /** A colleague passing on what the owner asked them: it's the owner's request, with the owner's own words to go by. */
  private relay(fromId: string, toId: string, text: string, ownerWords: string) {
    const from = this.nameOf(fromId);
    this.say(toId, `${from} passes on a request from ${OWNER}: ${text}\n\n(What ${OWNER} told ${from}: "${short(ownerWords, 600)}")`, [], { from, text });
  }

  /** Everyone else in the office, for the start of a session, so they know who to ask. */
  private roster(agentId: string) {
    const rows = [...this.staff].filter(([id]) => id !== agentId).map(([id, o]) => {
      const team = this.teamOf(o);
      const role = team ? `${o.role === 'manager' ? 'manager' : 'worker'} on ${team.name}` : 'on their own';
      // a worker is only ever busy with a task handed out with an assign block: say plainly when there's none
      const doing = o.held ? 'on hold' : team && o.role === 'worker' && o.phase !== 'home' ? (o.assignment ? `on a task from ${this.nameOf(team.manager)}: "${short(o.assignment, 80)}"` : `no task, waiting for ${this.nameOf(team.manager)} to hand one out with an assign block`) : o.idea && o.phase === 'work' ?`working on "${short(o.idea.title, 50)}" (${o.idea.project})` : o.phase === 'work' ? 'working' : o.phase === 'research' ? 'looking around' : o.phase;
      return `${this.nameOf(id)} (${role}, ${doing})`;
    });
    return rows.length ? `(Who else is in the office: ${rows.join('; ')}.)` : '';
  }

  /** When each agent's recent tell blocks were sent, to stop two of them talking in circles. */
  private told = new Map<string, number[]>();

  // ---------------------------------------------------------------- the office's tools (electron/talk.mjs)

  private asks = new Map<string, OpenAsk>();
  private askSeq = 0;

  /** One of the office's tools, called by an agent: what it gets back, or an error it should see. */
  async tool(agentId: string, name: string, args: Record<string, unknown>): Promise<string> {
    const s = this.staff.get(agentId);
    if (!s) throw new Error("You're not in the office any more.");
    const str = (v: unknown) => String(v ?? '').trim();
    switch (name) {
      case 'message': {
        if (!str(args.text)) throw new Error('Say what: the message is empty.');
        const r = this.tell(agentId, { to: str(args.to), text: str(args.text), fyi: args.fyi === true, for_owner: args.for_owner === true });
        if (!r.ok) throw new Error(r.text);
        return r.text;
      }
      case 'ask':
        return this.ask(agentId, str(args.to), str(args.question), Number(args.wait_seconds) || ASK_WAIT_S);
      case 'answer': {
        const q = this.asks.get(str(args.question_id));
        if (!q || q.to !== agentId) throw new Error(`No open question "${str(args.question_id)}" for you${[...this.asks.values()].some((x) => x.to === agentId) ? ` (yours: ${[...this.asks.values()].filter((x) => x.to === agentId).map((x) => x.id).join(', ')})` : ''}.`);
        if (!str(args.text)) throw new Error('Say what: the answer is empty.');
        this.answerAsk(q, str(args.text));
        return `Answered ${this.nameOf(q.from)}.`;
      }
      case 'colleagues':
        return this.roster(agentId).replace(/^\(Who else is in the office: |\.\)$/g, '') || 'Nobody else is in the office.';
    }
    throw new Error(`No tool called ${name}`);
  }

  /**
   * A question to one colleague, waiting for the answer in the same step: the
   * asker takes no extra turn for it. A colleague who doesn't answer in time
   * answers later, as a message.
   */
  private ask(agentId: string, to: string, question: string, waitS: number): Promise<string> {
    if (!question) throw new Error('Say what: the question is empty.');
    const { targets, everyone } = this.targetsOf(agentId, to);
    if (['team', 'everyone', 'office', 'everybody', 'all'].includes(to.toLowerCase())) throw new Error('Ask one colleague, by name (the message tool reaches a team or everyone).');
    if (!targets.length) throw new Error(`Nobody called "${to}" in the office. Everyone here: ${everyone.map((id) => this.nameOf(id)).join(', ') || 'just you'}.`);
    const toId = targets[0];
    const them = this.staff.get(toId)!;
    // both waiting on each other would wait for nothing
    const theirs = [...this.asks.values()].find((q) => q.from === toId && q.to === agentId && q.resolve);
    if (theirs) throw new Error(`${them.name} is waiting for your answer to their question ${theirs.id} right now: answer it with the answer tool first, then ask again.`);
    const over = this.overTold(agentId);
    if (over) throw new Error(over);
    const id = `q${++this.askSeq}`;
    const q: OpenAsk = { id, from: agentId, to: toId, text: question, at: Date.now(), resolve: null, timer: 0, skip: them.alive && them.inTurn ? 1 : 0 };
    this.asks.set(id, q);
    const me = this.nameOf(agentId);
    this.deliver(agentId, toId, `${question}\n\n(Question ${id}: ${me} is waiting for your answer. Answer with the answer tool, question_id "${id}"; if you just reply, your reply is passed on as the answer.)`);
    const wait = Math.min(ASK_MAX_S, Math.max(5, waitS));
    return new Promise((resolve) => {
      q.resolve = resolve;
      q.timer = window.setTimeout(() => {
        q.resolve = null;
        const doing = them.held ? 'on hold' : them.phase === 'work' ? 'busy working' : them.phase === 'home' ? 'gone home' : 'busy';
        resolve(`No answer from ${them.name} yet (${doing}). Their answer will reach you as a message when it comes: carry on with what you can meanwhile.`);
      }, wait * 1000);
    });
  }

  /** A question answered: to the asker still waiting, or as a message if they stopped waiting. */
  private answerAsk(q: OpenAsk, text: string) {
    this.asks.delete(q.id);
    window.clearTimeout(q.timer);
    const who = this.nameOf(q.to);
    if (q.resolve) {
      this.note(q.from, `${who}: ${text}`, { k: 'user', from: who, text });
      q.resolve(`${who} answered: ${text}`);
      return;
    }
    if (!this.staff.has(q.from)) return;
    this.deliver(q.to, q.from, `(Answering your question "${short(q.text, 120)}") ${text}`);
  }

  /** A turn that ends without the answer tool: its reply answers the question it was asked, when it was asked one. */
  private replyAsAnswer(agentId: string, msg: Extract<Msg, { kind: 'result' }>) {
    for (const q of [...this.asks.values()]) {
      if (q.to !== agentId) continue;
      if (q.skip > 0) {
        q.skip--;
        continue;
      }
      const text = stripBlocks(msg.text ?? '').trim();
      if (!msg.ok || !text || text.toLowerCase() === QUIET_WORD.toLowerCase()) continue;
      this.answerAsk(q, text);
    }
  }

  private parseTells(agentId: string, text: string) {
    for (const m of text.matchAll(TELL)) {
      let raw: TellArgs;
      try {
        raw = JSON.parse(m[1]) as TellArgs;
      } catch {
        this.send(agentId, 'One of your tell blocks was not valid JSON. Please write it again.');
        continue;
      }
      if (!raw.text) continue;
      const r = this.tell(agentId, raw);
      // what went wrong, or what the office did instead, goes back to them as a message (a tool call gets it as its result)
      if (!r.ok) this.send(agentId, r.text);
      for (const n of r.notes ?? []) this.send(agentId, `(Office note: ${n})`);
    }
  }

  /** Colleagues a message to `to` reaches: a name (a teammate first), "team", or everyone. */
  private targetsOf(agentId: string, to: string) {
    const me = this.staff.get(agentId);
    const team = me && this.teamOf(me);
    const mates = team ? [team.manager, ...team.workers].filter((id) => id !== agentId) : [];
    const everyone = [...this.staff.keys()].filter((id) => id !== agentId);
    const key = to.trim().toLowerCase().replace(/^@/, '');
    const named = (ids: string[]) => {
      const exact = ids.filter((id) => this.nameOf(id).toLowerCase() === key);
      return (exact.length ? exact : ids.filter((id) => this.nameOf(id).toLowerCase().startsWith(key))).slice(0, 1);
    };
    const targets = key === 'team' ? mates
      : ['everyone', 'office', 'everybody'].includes(key) ? everyone
      : key === 'all' ? (mates.length ? mates : everyone)
      : key ? (named(mates).length ? named(mates) : named(everyone)) : [];
    return { targets, everyone };
  }

  /** Whether they've sent too many messages lately (two agents talking in circles); counts this one if not. */
  private overTold(agentId: string) {
    const now = Date.now();
    const recent = (this.told.get(agentId) ?? []).filter((t) => now - t < TELL_WINDOW_MS);
    const limit = Math.max(1, Number(this.settings.tellLimit) || 6);
    if (recent.length >= limit) {
      this.note(agentId, `(too many messages to colleagues; held one back)`);
      return `You've sent ${limit} messages in the last few minutes, so that one wasn't delivered. Wrap the conversation up and get on with your work.`;
    }
    recent.push(now);
    this.told.set(agentId, recent);
    return '';
  }

  /** A message to colleagues, from a tell block or the message tool: what happened, said to the sender. */
  private tell(agentId: string, raw: TellArgs): { ok: boolean; text: string; notes?: string[] } {
    const me = this.staff.get(agentId);
    const team = me && this.teamOf(me);
    const { targets, everyone } = this.targetsOf(agentId, String(raw.to ?? ''));
    if (!targets.length) return { ok: false, text: `Nobody called "${raw.to}" in the office. Everyone here: ${everyone.map((id) => this.nameOf(id)).join(', ') || 'just you'}.` };
    const over = this.overTold(agentId);
    if (over) return { ok: false, text: over };
    const now = Date.now();
    // the owner's request passed on: only if the owner did just ask them something
    const asked = raw.for_owner === true && me?.ownerAsk && now - me.ownerAsk.at < RELAY_MS ? me.ownerAsk.text : null;
    if (raw.for_owner === true && !asked) this.note(agentId, `(passed on as ${OWNER}'s request, but ${OWNER} hadn't asked them anything lately: it goes as theirs)`);
    const said: string[] = [];
    for (const id of targets) {
      if (asked) this.relay(agentId, id, String(raw.text), asked);
      else if (this.handsOut(agentId, id)) {
        // a manager telling a worker with nothing to do is asking them to do it: a tell never starts anyone, a task does
        const w = this.staff.get(id)!;
        this.note(agentId, `(told ${w.name}, who had no task: handed it to them as one)`);
        void this.assign(team!, id, String(raw.text));
        said.push(`${w.name} had no task, so your message went to them as one and they're starting on it now. Next time hand work out with an assign block: a message to a worker with no task wakes nobody.`);
        continue;
      } else this.deliver(agentId, id, String(raw.text), raw.fyi === true);
    }
    return { ok: true, text: [`Sent to ${targets.map((id) => this.nameOf(id)).join(', ')}.`, ...said].join(' '), notes: said };
  }

  /** A manager with a job on talking to one of their own workers who has no task, isn't held and isn't gone home. */
  private handsOut(fromId: string, toId: string) {
    const me = this.staff.get(fromId);
    const w = this.staff.get(toId);
    const team = me && this.teamOf(me);
    if (!me || !w || !team?.job || me.role !== 'manager' || team.manager !== fromId) return false;
    return team.workers.includes(toId) && !w.assignment && !w.held && w.phase !== 'home';
  }

  /** They asked for a plugin to be installed. */
  private parseInstalls(agentId: string, s: Staff, text: string) {
    for (const m of text.matchAll(INSTALL)) {
      try {
        const raw = JSON.parse(m[1]) as { plugin?: string; why?: string };
        const plugin = String(raw.plugin ?? '').trim();
        if (!plugin || s.permissions.some((p) => p.ask?.kind === 'install' && p.ask.plugin === plugin)) continue;
        if (this.background) {
          this.note(agentId, `Wanted ${plugin}, but ${OWNER} is away`);
          this.send(agentId, `${OWNER} is away, so ${plugin} can't be installed now. Carry on without it and mention it in your summary.`);
          continue;
        }
        const why = String(raw.why ?? '').trim();
        this.raise(agentId, s, { requestId: '', input: null, text: `install ${plugin}${why ? `: ${why}` : ''}`, ask: { kind: 'install', plugin, why } });
      } catch {
        this.send(agentId, 'Your install block was not valid JSON. Please write it again.');
      }
    }
  }

  private removeFromTeam(agentId: string) {
    const s = this.staff.get(agentId)!;
    const team = s.team && this.teams.get(s.team);
    if (!team) return;
    if (team.manager === agentId) this.disbandTeam(team.id);
    else {
      team.workers = team.workers.filter((w) => w !== agentId);
      this.note(team.manager, `${s.name} left ${team.name}`);
      if (team.job && s.assignment) this.deliverOffice(team.manager, `${s.name} was taken off your team by ${OWNER}. If their part isn't merged yet, hand it to someone else or do it yourself.`);
    }
    s.team = s.role = null;
  }

  /** A message from the office: straight in if they're running, otherwise with their next prompt. */
  private deliverOffice(toId: string, text: string) {
    const s = this.staff.get(toId);
    if (!s) return;
    if (s.held) s.inbox.push(text);
    else if (s.alive) this.send(toId, text);
    else s.mail.push(text);
  }

  joinTeam(agentId: string, teamId: string, role: Role) {
    const s = this.staff.get(agentId);
    const team = this.teams.get(teamId);
    if (!s || !team || (s.team === teamId && s.role === role)) return;
    if (role === 'worker' && team.manager === agentId) {
      this.note(agentId, `Make someone else the manager of ${team.name} first`);
      return;
    }
    if (role === 'manager' && team.job && team.manager !== agentId) {
      this.note(agentId, `${team.name} is in the middle of "${team.job.idea.title}", so its manager stays ${this.nameOf(team.manager)} until that's done (or delete the team)`);
      return;
    }
    if (s.team !== teamId) this.removeFromTeam(agentId);
    else team.workers = team.workers.filter((w) => w !== agentId);
    this.reset(agentId);
    s.team = teamId;
    s.role = role;
    if (role === 'manager') {
      const old = this.staff.get(team.manager);
      const oldId = team.manager;
      team.manager = agentId;
      if (old && oldId !== agentId) {
        // the old manager stays on as a worker
        this.reset(oldId);
        old.role = 'worker';
        team.workers.push(oldId);
        this.note(oldId, `${s.name} now manages ${team.name}; ${old.name} is a worker`);
        this.standby(oldId);
      }
      this.note(agentId, `${OWNER} made ${s.name} the manager of ${team.name}`);
      if (team.workers.length) for (const w of team.workers) if (w !== oldId) this.note(w, `${s.name} now manages ${team.name}`);
      // a new manager with nothing to do waits for a job, unless their ideas box is ticked
      this.research(agentId);
    } else {
      team.workers.push(agentId);
      this.note(agentId, `Joined ${team.name} as a worker under ${this.nameOf(team.manager)}`);
      this.standby(agentId);
      if (team.job) this.deliverOffice(team.manager, `${s.name} just joined your team as a worker. Hand them a piece with an assign block if there's something for them.`);
      else this.note(team.manager, `${s.name} joined ${team.name}`);
    }
    this.pushTeams();
  }

  leaveTeam(agentId: string) {
    const s = this.staff.get(agentId);
    const team = s && this.teamOf(s);
    if (!s || !team) return;
    if (team.manager === agentId) return this.disbandTeam(team.id);
    this.removeFromTeam(agentId);
    this.reset(agentId);
    this.note(agentId, `${OWNER} took ${s.name} off ${team.name}; back to working solo`);
    if (s.held) s.held = 'research';
    else this.research(agentId);
    this.pushTeams();
  }

  /** Drop whatever they were doing: session, line, pending prompts, timers. */
  private reset(agentId: string) {
    const s = this.staff.get(agentId)!;
    this.stopProc(agentId);
    s.alive = false;
    window.clearTimeout(s.breakTimer);
    window.clearTimeout(s.restTimer);
    s.resting = null;
    window.clearTimeout(s.showTimer);
    s.showTimer = undefined;
    s.permissions = [];
    s.assignment = null;
    s.desk = null;
    s.workCwd = null;
    s.orders = null;
    s.ordersPictures = [];
    s.idea = null;
    s.followUp = null;
    s.stuck = null;
    s.chatting = null;
    if (this.line.includes(agentId)) this.leaveLine(agentId);
  }

  private pushTeams() {
    this.hooks.teams([...this.teams.values()].map(({ job: _job, ...t }) => t));
  }

  private teamOf(s: Staff) {
    return s.team ? this.teams.get(s.team) ?? null : null;
  }

  private nameOf(id: string) {
    return this.staff.get(id)?.name ?? id;
  }

  // ---------------------------------------------------------------- phases

  /** `now`: they've been left with nothing to do long enough, so go and look for an idea straight away. */
  private research(agentId: string, prompt?: string, pictures: Picture[] = [], now = false) {
    const s = this.staff.get(agentId)!;
    if (s.role === 'worker') return this.standby(agentId);
    if (this.background) return this.goHome(agentId);
    // free again with a package waiting in the mail room: that comes before anything of their own
    if (prompt === undefined && !s.orders && s.parcels.length && !s.parcel && !s.held) return this.collect(agentId);
    // nothing asked of them: only go looking for ideas if that box is ticked, and only once they've been free a while
    if (prompt === undefined && !s.orders) {
      if (!s.ideas) return this.idle(agentId);
      if (!now) return this.rest(agentId);
    }
    window.clearTimeout(s.restTimer);
    s.resting = null;
    this.setPhase(s, 'research');
    s.idea = null;
    s.nudged = false;
    s.pitched = false;
    s.permissions = [];
    if (prompt === undefined || prompt === LOOK_AROUND || prompt === RESUME_RESEARCH || s.orders) s.chatting = null;
    const team = this.leads(s);
    const system = team ? MANAGER_RESEARCH_PROMPT(s.name, team.workers.map((w) => this.nameOf(w))) : RESEARCH_PROMPT(s.name);
    const avoid = s.seen.size ? ` Don't re-pitch these: ${[...s.seen].join('; ')}.` : '';
    // just looking for an idea of their own (nothing the owner asked): the cheap model and a lean session
    const looking = !s.orders && (prompt === undefined || prompt === LOOK_AROUND || prompt === RESUME_RESEARCH);
    const text = (prompt ?? LOOK_AROUND) + avoid + (looking && prompt !== RESUME_RESEARCH ? this.projectsBrief() : '');
    // about the folder the owner's terminal is in: looked into there (its CLAUDE.md and all), so the work
    // can carry on in the same conversation instead of starting over (see soloWork)
    const at = looking ? '' : this.hereIn(text);
    // a question or a chat picks their last chat there back up, so they remember what they were told and said
    // (it re-reads from the cache instead of starting over); looking for ideas starts afresh, lean
    if (!looking && s.session && s.session.cwd === at && !s.leanSession) s.resumeNext = true;
    // researching only ever ends in an answer or a pitch block, never in the work itself
    this.launch(agentId, { ...(at ? { cwd: at } : {}), model: looking ? this.pitchModel(s) : s.model || undefined, system, prompt: content(text, pictures), mode: 'default', lean: looking, effort: this.quickEffort });
    // say what they're on: an order, a message to answer, or ideas of their own
    this.note(agentId, s.orders ? 'Working out what that means' : s.chatting ? (s.asker ? `Looking into what ${s.asker} asked` : 'Looking into it') : 'Looking through the projects for something to improve');
    this.emitNow(agentId, 'thinking');
  }

  /** The projects summed up, so looking for an idea doesn't start with exploring every folder. */
  private projectsBrief() {
    if (!this.projects.length) return '';
    const rows = this.projects.slice(0, 40).map((p) => {
      const bits = [p.languages.join('/') || 'no code yet', `${p.files} files`, p.hasTests ? 'has tests' : 'no tests', ...(p.lastCommit ? [`last commit "${short(p.lastCommit, 60)}"`] : [])];
      return `- ${p.name}: ${bits.join(', ')}${p.readme ? `. ${short(p.readme, 100)}` : ''}`;
    });
    return `\n\nThe projects, already summed up for you:\n${rows.join('\n')}`;
  }

  /**
   * Thinking to match the job (Settings → Pace, "match the model and effort to the job"):
   * a small job goes to the lighter model at medium effort, a large one gets the
   * model's full effort whatever the pace says, and a medium one the pace's usual.
   * A model picked for them always wins. `effort` undefined keeps the pace's own.
   */
  private fitFor(s: Staff, idea: Idea): { model?: string; effort?: string; full?: boolean; lighter: boolean; note?: string } {
    if (!this.settings.routing || !idea.size) return { lighter: false };
    // only being told to save usage themselves holds a large job back; a lean pace doesn't
    if (idea.size === 'large') {
      if (s.frugal) return { lighter: false };
      // the strongest model the pace allows for it, unless they have one picked
      const big = this.settings.largeModel;
      const model = !s.model && big && offers(this.settings, s.engine, big) ? big : undefined;
      return { model, effort: '', full: true, lighter: false, note: `A large job: full effort${model ? ` on ${modelName(this.settings, s.engine, model)}` : ''}` };
    }
    if (idea.size === 'small' && !s.model) {
      const light = this.settings.pitchModel || 'claude-haiku-5-5';
      if (offers(this.settings, s.engine, light)) return { model: light, effort: 'medium', lighter: true, note: 'A small job: on the lighter model' };
    }
    return { lighter: false };
  }

  /** No model picked: workers get the lighter one from Settings (building a planned piece doesn't need the biggest model) when their engine has it, everyone else Claude Code's own. */
  private defaultModel(s: Staff) {
    const m = this.settings.workerModel;
    return s.role === 'worker' && m && offers(this.settings, s.engine, m) ? m : undefined;
  }

  /**
   * Every step re-reads the whole conversation, so a long one costs more on
   * every step. Past this many tokens (Settings → Pace) a conversation isn't
   * picked up again, and someone mid-job writes a handover note and carries on
   * in a fresh one.
   */
  private get contextCap() {
    return Math.max(20_000, Number(this.settings.contextCap) || 100_000);
  }

  /** Effort for only answering or looking for an idea; undefined keeps the model's own. */
  private get quickEffort() {
    return this.settings.quickEffort || undefined;
  }

  /** The model for looking around for ideas: theirs if one was picked for them, or the cheap one from Settings when their engine has it. */
  private pitchModel(s: Staff) {
    if (s.model) return s.model;
    const m = this.settings.pitchModel;
    return m && offers(this.settings, s.engine, m) ? m : undefined;
  }

  /** Their team, when they manage one that has workers; a manager on their own works like anyone solo. */
  private leads(s: Staff) {
    const team = this.teamOf(s);
    return team && s.role === 'manager' && team.workers.length ? team : null;
  }

  /** Nothing to do: sit at the desk until told what to do. */
  private idle(agentId: string, detail = 'Idle. Tick "Come up with ideas" or message them.') {
    const s = this.staff.get(agentId)!;
    if (s.alive) {
      this.stopProc(agentId);
      s.alive = false;
    }
    window.clearTimeout(s.breakTimer);
    window.clearTimeout(s.restTimer);
    s.resting = null;
    if (this.line.includes(agentId)) this.leaveLine(agentId);
    s.idea = null;
    s.pitched = false;
    s.permissions = [];
    s.resumeNext = false;
    this.setPhase(s, 'idle');
    this.emitNow(agentId, 'idle', detail);
    this.checkAllDone();
    if (s.parcels.length && !s.parcel && !s.held && !this.background && s.role !== 'worker') this.collect(agentId);
  }

  /**
   * Free, and allowed to come up with ideas: wait at the desk, and only if
   * nothing comes in for a few minutes go looking for something to pitch.
   * `always`: a manager whose team was made without a task pitches even with the box unticked.
   */
  private rest(agentId: string, always = false) {
    const s = this.staff.get(agentId)!;
    if (s.parcels.length && !s.parcel && !s.held && !this.background) return this.collect(agentId);
    const mins = Math.max(0, Number(this.settings.pitchAfterMin ?? 5) || 0);
    this.idle(agentId, `Free. Pitches an idea if nothing comes in for ${mins} min.`);
    // the clock starts now: a pitch only ever comes after a full stretch with nothing to do
    const wait = mins * 60_000;
    s.resting = always ? 'always' : 'ideas';
    const look = () => {
      if (this.staff.get(agentId) !== s || s.phase !== 'idle' || s.held || !(s.ideas || always)) return;
      // the pacer says slow down: ask again in a minute
      if (this.slow.has(this.poolOf(s))) {
        s.restTimer = window.setTimeout(look, 60_000);
        return;
      }
      this.research(agentId, always && !s.ideas ? LOOK_AROUND : undefined, [], true);
    };
    s.restTimer = window.setTimeout(look, wait);
  }

  private backToResearch(agentId: string, message: Content) {
    const s = this.staff.get(agentId)!;
    this.setPhase(s, 'research');
    s.idea = null;
    s.nudged = false;
    s.pitched = false;
    this.emitNow(agentId, 'thinking');
    if (s.alive) this.send(agentId, message);
    else if (typeof message === 'string') this.research(agentId, message);
    else this.research(agentId, ORDERS_PROMPT(s.orders ?? '', s.role === 'manager'), s.ordersPictures);
  }

  private standby(agentId: string) {
    const s = this.staff.get(agentId)!;
    this.setPhase(s, 'standby');
    s.assignment = null;
    this.emitNow(agentId, 'standby', `Waiting for ${this.nameOf(this.teamOf(s)?.manager ?? '')}`);
  }

  private startWork(agentId: string, idea: Idea) {
    const s = this.staff.get(agentId)!;
    s.followUp = null;
    const team = this.leads(s);
    return team ? this.teamWork(team, idea) : this.soloWork(agentId, idea);
  }

  private async soloWork(agentId: string, idea: Idea) {
    const s = this.staff.get(agentId)!;
    this.setPhase(s, 'work');
    s.idea = idea;
    s.permissions = [];
    this.emitNow(agentId, 'running', `Setting up ${idea.here ? `in ${idea.path}` : idea.path ? `branch ${idea.branch}` : `new project ${idea.project}`}`);
    try {
      // the terminal's folder: in it, as it is; anything else on a branch of its own (or a new project)
      const place = await this.bridge.prepareWork({ project: idea.project, projectPath: idea.path, branch: idea.branch, isNew: !idea.path, inPlace: !!idea.here });
      idea.branch = idea.here ? '' : place.branch ?? idea.branch;
      this.note(agentId, place.note);
      s.workCwd = place.cwd;
      s.workMode = place.mode;
      const fit = this.fitFor(s, idea);
      s.lighter = fit.lighter;
      if (fit.note) this.note(agentId, fit.note);
      // looked into in this very folder, on the model doing the work: carry on in that conversation, which
      // knows what was found and said (a fresh one would pay to read everything again, and find it again)
      const carryOn = !!idea.here && !fit.lighter && !fit.model && s.session?.cwd === place.cwd && !s.leanSession;
      if (carryOn) s.resumeNext = true;
      this.launch(agentId, { cwd: place.cwd, model: fit.model ?? (s.model || undefined), system: (idea.here ? WORK_HERE_PROMPT(s.name) : WORK_PROMPT(s.name, !idea.path, !!idea.handoff)) + (fit.lighter ? SMALL_JOB : ''), prompt: content(carryOn ? `Go ahead: do it now, here. You can change files in this folder.\n\n${jobBrief(idea, true)}` : jobBrief(idea), idea.pictures), mode: this.workMode(place.mode), ...(fit.effort !== undefined ? { effort: fit.effort, fullEffort: fit.full } : {}) });
    } catch (e) {
      this.setupFailed(agentId, idea, `Couldn't set up the work: ${(e as Error).message}`);
    }
  }

  private async teamWork(team: TeamState, idea: Idea) {
    const s = this.staff.get(team.manager)!;
    this.setPhase(s, 'work');
    s.idea = idea;
    s.permissions = [];
    idea.team = team.name;
    const branch = `team/${slug(team.name)}-${slug(idea.title)}`;
    this.emitNow(team.manager, 'running', `Setting up the team's ${idea.path ? `branch ${branch}` : `new project ${idea.project}`}`);
    try {
      // a new project's lead works in the folder itself; workers branch off it
      const place = await this.bridge.prepareWork({ project: idea.project, projectPath: idea.path, branch, isNew: !idea.path, inPlace: !idea.path });
      idea.branch = place.branch ?? 'the main branch';
      team.job = { idea, path: place.path, branch: place.branch ?? null, inPlace: place.mode === 'default' };
      this.note(team.manager, place.note);
      for (const w of team.workers) this.note(w, `${team.name} is starting on "${idea.title}" (${idea.project})`);
      const workers = team.workers.map((w) => this.nameOf(w));
      s.workCwd = place.cwd;
      s.workMode = place.mode;
      // leading a team is never handed to the lighter model; a large job gets the lead's full thinking
      const fit = this.fitFor(s, idea);
      this.launch(team.manager, { cwd: place.cwd, model: fit.lighter ? s.model || undefined : fit.model ?? (s.model || undefined), system: MANAGER_WORK_PROMPT(s.name, workers, team.job.branch), prompt: content(jobBrief(idea), idea.pictures), mode: this.workMode(place.mode), ...(fit.effort !== undefined && !fit.lighter ? { effort: fit.effort, fullEffort: fit.full } : {}) });
    } catch (e) {
      team.job = null;
      this.setupFailed(team.manager, idea, `Couldn't set up the team's work: ${(e as Error).message}`);
    }
  }

  /** The manager handed a worker a task. */
  private async assign(team: TeamState, workerId: string, task: string, size?: Idea['size']) {
    const w = this.staff.get(workerId)!;
    const job = team.job;
    if (!job) return;
    this.note(workerId, `Task from ${this.nameOf(team.manager)}: ${task}`, { k: 'user', from: this.nameOf(team.manager), text: task });
    this.note(team.manager, `Assigned ${w.name}: ${short(task)}`);
    if (w.held) {
      // kept for when they're reopened
      w.assignment = w.assignment ? `${w.assignment}; ${task}` : task;
      w.held = 'work';
      this.send(team.manager, `${w.name} is on hold, so that task waits until ${OWNER} reopens them. Carry on with other work meanwhile.`);
      return;
    }
    const busy = w.assignment !== null;
    w.assignment = busy ? `${w.assignment}; ${task}` : task;
    const lead = this.staff.get(team.manager);
    if (lead) lead.stalled = false;
    this.setPhase(w, 'work');
    w.idea = job.idea;
    if (busy && w.alive) return this.send(workerId, `Another task from ${this.nameOf(team.manager)}: ${task}`);
    this.emitNow(workerId, 'thinking');
    try {
      if (!w.desk) {
        const branch = `${job.branch ?? `team/${slug(team.name)}`}--${slug(w.name)}`;
        w.desk = await this.bridge.prepareWork({ project: job.idea.project, projectPath: job.path, branch, isNew: false, base: job.branch ?? undefined, inPlace: job.inPlace });
        w.workCwd = w.desk.cwd;
        this.note(workerId, w.desk.note);
      }
      const before = w.lastReport ? `\n\nWhat you reported for your last task on this job (it's committed on your branch):\n${short(w.lastReport, 800)}` : '';
      const prompt = `Task from ${this.nameOf(team.manager)}: ${task}\n\nThe team's job, for context:\n${jobBrief(job.idea)}${before}`;
      // a new task starts a new conversation: carrying the last one along would re-read all of it on every step
      if (w.alive) {
        this.stopProc(workerId);
        w.alive = false;
      }
      w.session = null;
      w.resumeNext = false;
      // the piece's size, not the whole job's, decides the worker's model and effort
      const fit = this.fitFor(w, { ...job.idea, size });
      w.lighter = fit.lighter;
      if (fit.note) this.note(workerId, fit.note);
      this.launch(workerId, { cwd: w.desk.cwd, model: fit.model ?? (w.model || this.defaultModel(w)), system: this.workerSystem(w) + (fit.lighter ? SMALL_JOB : ''), prompt, mode: this.workMode(w.desk.mode), ...(fit.effort !== undefined ? { effort: fit.effort, fullEffort: fit.full } : {}) });
    } catch (e) {
      this.note(workerId, `Couldn't set up: ${(e as Error).message}`);
      this.send(team.manager, `${w.name} couldn't start their task: ${(e as Error).message}`);
      this.standby(workerId);
    }
  }

  private workerSystem(w: Staff) {
    const team = this.teamOf(w);
    const others = team ? [team.manager, ...team.workers].filter((id) => this.staff.get(id) !== w).map((id) => this.nameOf(id)) : [];
    return WORKER_PROMPT(w.name, this.nameOf(team?.manager ?? ''), !!team?.job?.inPlace, others);
  }

  /** The manager says the team's job is merged and done. */
  private teamDone(team: TeamState, summary: string) {
    for (const w of team.workers) {
      const s = this.staff.get(w)!;
      this.stopProc(w);
      s.alive = false;
      s.desk = null;
      this.note(w, `${team.name} finished "${team.job?.idea.title}"`);
      if (this.background) this.goHome(w);
      else this.standby(w);
    }
    const job = team.job;
    team.job = null;
    this.finishWork(team.manager, summary.replace(TEAM_DONE, '').trim(), job);
  }

  private launch(agentId: string, cfg: StartConfig) {
    const s = this.staff.get(agentId);
    if (!s) return; // let go while their folder was being set up
    s.alive = true;
    s.sessionCost = 0;
    const cwd = cfg.cwd ?? '';
    let resume = s.resumeNext && s.session?.cwd === cwd ? s.session.id : undefined;
    s.resumeNext = false;
    let start = cfg.prompt;
    // held long enough for the conversation to drop out of the prompt cache, with a note to carry on from
    const cold = !!s.handoff && !!s.heldAt && Date.now() - s.heldAt > CACHE_COLD_MS && s.context > COLD_CONTEXT;
    if (resume && (s.context > this.contextCap || cold)) {
      // picking that one up would re-read all of it on every step: a fresh one, with their last notes
      resume = undefined;
      start = withText(cfg.prompt, FRESH(s.handoff));
      this.note(agentId, cold ? 'Starting a fresh conversation from their handover note (the last one went cold during the pause)' : 'Starting a fresh conversation (the last one was too long to pick up)');
    }
    s.heldAt = undefined;
    s.handoff = null;
    if (!resume) s.context = 0;
    s.launchCwd = cwd;
    s.retry = resume ? cfg : null;
    s.lastCfg = cfg;
    // whatever teammates said while they weren't running comes first
    const mail = s.mail.splice(0);
    mail.push(...s.later.splice(0));
    const withMail = mail.length ? withText(start, `Messages that came in for you:\n${mail.map((m) => `- ${m}`).join('\n')}`) : start;
    // who's around goes with the prompt, not the system prompt, so a changing office doesn't spoil the prompt cache
    const roster = this.roster(agentId);
    const prompt = roster ? withText(withMail, roster) : withMail;
    const harness = engineIn(this.settings, s.engine).runner;
    const powers = harness ? POWERS_FOR(harness) : POWERS;
    const base = cfg.lean ? `${cfg.system}\n\n${OFFICE_TALK}\n\n${TERSE}\n\n${KEEP_IT_SHORT}` : `${cfg.system}\n\n${powers}\n\n${OFFICE_TALK}\n\n${TERSE}\n\n${KEEP_IT_SHORT}`;
    // lean: asked to keep usage low, or everyone is (Settings → Pace)
    const lean = s.frugal || !!this.settings.leanAll;
    const system = lean ? `${base}\n\n${FRUGAL}` : base;
    // no effort given means real work: the pace's work effort, or the model's own
    const want = 'effort' in cfg ? cfg.effort : this.settings.workEffort || undefined;
    // a large job keeps its full effort even when everyone works lean
    const paced = lean && !cfg.fullEffort ? (want ? FRUGAL_EFFORT[want] ?? want : 'medium') : want;
    // a model picked for them is final: it thinks as hard as it does on its own, unless they were told to save usage themselves
    const effort = s.model && !s.frugal ? undefined : paced;
    // MCP servers and subagents cost usage on every step: only when the pace allows them (a job with links to read always gets MCP)
    const links = !!(s.idea?.handoff?.links.length || s.parcel?.links.length);
    const noMcp = !cfg.lean && this.settings.workMcp === false && !links;
    const noSubagents = !cfg.lean && (lean || this.settings.subagents === false);
    // a model picked for them is final until it's changed: nothing (a cheap pitch, a small job, a bigger model for a large one) swaps it
    const model = s.model || (cfg.model ?? this.defaultModel(s));
    s.lastModel = model ?? '';
    s.inTurn = true;
    if (!resume) s.leanSession = !!cfg.lean;
    this.bridge.start(agentId, { ...cfg, system, prompt, resume, effort, noMcp, noSubagents, engine: s.engine, model, exact: !!s.model, skills: s.skills }).catch((e: Error) => {
      s.alive = false;
      this.note(agentId, `Couldn't start ${harnessName(engineIn(this.settings, s.engine))}: ${e.message}`);
    });
  }

  private finishWork(agentId: string, summary: string, job: TeamState['job'] = null) {
    const s = this.staff.get(agentId)!;
    this.setPhase(s, 'break');
    const idea = s.idea;
    s.followUp = null;
    if (idea) s.last = { idea: { ...idea, pictures: undefined }, cwd: s.launchCwd, mode: s.lastCfg?.mode ?? 'default', session: s.session, team: s.team, job, summary, context: s.context };
    this.emitNow(agentId, 'done', idea?.here ? `Done in ${idea.path}` : idea?.path ? `${idea.branch} is ready for review` : `${idea?.project} is ready`);
    if (summary) this.note(agentId, `Summary: ${short(summary, 600)}`);
    if (this.background) {
      // nobody to pitch to: call it a day
      this.goHome(agentId);
      return this.checkAllDone();
    }
    s.breakTimer = window.setTimeout(() => {
      this.emitNow(agentId, 'idle', 'Coffee break');
      s.breakTimer = window.setTimeout(() => s.phase === 'break' && this.research(agentId), 15000);
    }, 4000);
  }

  // ---------------------------------------------------------------- events from Claude Code

  /**
   * The models that did the work, as the provider said: with a model picked for
   * them, any other one is pointed out (once each), since nothing in the office
   * swaps it. Behind the gateway a provider names its models its own way, so
   * there's nothing to compare.
   */
  private answered(agentId: string, s: Staff, models: string[]) {
    const real = models.filter((m) => !notAModel(m));
    if (!real.length) return;
    s.answeredBy = real[real.length - 1];
    const eng = engineIn(this.settings, s.engine);
    if (!s.model || eng.provider) return;
    const other = real.find((m) => !sameModel(s.model, m));
    if (!other || other === s.wrongModel) return;
    s.wrongModel = other;
    this.note(agentId, `⚠ ${other} answered, not ${modelName(this.settings, s.engine, s.model)} as picked for ${s.name}. The office didn't change it: ${harnessName(eng)} did.`);
  }

  private onMessage(agentId: string, msg: Msg) {
    if (msg.kind === 'signedIn') return this.signedIn(msg.engine);
    const s = this.staff.get(agentId);
    if (!s || s.held) return; // on hold: whatever was still on its way is dropped
    if (msg.kind === 'usage') {
      s.turnTokens = msg.tokens;
      this.hooks.changed();
      return;
    }
    if (msg.kind === 'delta') {
      s.live += msg.text;
      // the pitch and assign blocks are for the office, not the screen
      const shown = s.live.split(OFFICE_BLOCK)[0].trim();
      // "(quiet)" on its way isn't shown either
      if (shown && !QUIET_WORD.startsWith(shown.toLowerCase())) this.hooks.live(agentId, shown);
      return;
    }
    // anything else means that text is finished (or abandoned)
    if (s.live) this.clearLive(agentId);
    const busy = s.phase === 'research' || s.phase === 'work';
    switch (msg.kind) {
      case 'init':
        s.alive = true;
        s.retry = null;
        if (msg.session) s.session = { id: msg.session, cwd: s.launchCwd };
        break;
      case 'assistant':
        this.answered(agentId, s, [msg.model]);
        for (const part of msg.parts) {
          if (part.type === 'text') {
            const shown = stripBlocks(part.text);
            if (shown) this.note(agentId, `${s.name}: ${shown}`, { k: 'text', text: shown });
            this.parseInstalls(agentId, s, part.text);
            const idea = this.parsePitch(s, part.text);
            if (idea && (s.phase === 'research' || s.phase === 'queued')) {
              if (shown) idea.found = shown;
              s.idea = idea;
              this.note(agentId, `${s.orders || !this.pitching ? 'Got it' : 'Pitch ready'}: "${idea.title}" (${idea.project})`);
            }
            const team = this.teamOf(s);
            if (team && s.role === 'manager' && s.phase === 'work') this.parseAssignments(team, part.text);
            this.parseTells(agentId, part.text);
            if (busy) this.show(agentId, 'thinking');
          } else {
            const [activity, text] = describe(part.name, part.input, this.root());
            s.tools.set(part.id, part.name);
            this.note(agentId, text, { k: 'tool', name: part.name, arg: toolArg(part.name, part.input, this.root()) });
            if (busy) this.show(agentId, activity);
          }
        }
        break;
      case 'permission': {
        // talking to colleagues through the office is always fine, whatever they're doing
        if (isOfficeTool(msg.tool)) {
          this.bridge.answer(agentId, msg.requestId, true, msg.input);
          break;
        }
        if (msg.tool === 'AskUserQuestion') {
          this.question(agentId, s, msg);
          break;
        }
        const text = permissionText(msg.tool, msg.input, this.root());
        const researching = s.phase === 'research' || s.phase === 'queued';
        // reading and searching outside their folder: the whole PC is theirs to look through
        if (lookingAnywhere(msg.tool, msg.input)) {
          this.bridge.answer(agentId, msg.requestId, true, msg.input);
        } else if (researching && readOnlyCommand(msg.tool, msg.input)) {
          this.bridge.answer(agentId, msg.requestId, true, msg.input);
        } else if (researching) {
          // asked by the owner: the pitch is only how the job starts, no approval needed
          const why = (s.chatting && !s.asker) || !this.pitching ? `Not yet: end with the pitch block describing the job and you'll start on it right away, no approval needed.` : `You're only researching right now. Don't change anything; pitch the idea to ${OWNER} first.`;
          this.bridge.answer(agentId, msg.requestId, false, msg.input, why);
          this.note(agentId, `(tried to ${text} while researching; told no)`);
        } else if (this.autoApprove) {
          this.bridge.answer(agentId, msg.requestId, true, msg.input);
          this.note(agentId, `Auto-approved: ${text}`);
        } else if (this.background && this.settings.approvals !== 'ask') {
          // away, in auto mode or full access: they carry on the way they would with the owner here
          this.bridge.answer(agentId, msg.requestId, true, msg.input);
          this.note(agentId, `Allowed while ${OWNER} is away: ${text}`);
        } else if (this.background) {
          // asked to be asked, and nobody to ask: fine inside their own branch folder, not anywhere else
          // an MCP server reaches outside the branch folder (Blender, Drive...), so that waits for them too
          const isolated = !mcpName(msg.tool) && !!s.workCwd?.replace(/\\/g, '/').includes('/.letting-go/worktrees/');
          this.bridge.answer(agentId, msg.requestId, isolated, msg.input, isolated ? undefined : `${OWNER} is away. Skip anything that needs approval and mention it in your summary.`);
          this.note(agentId, `${isolated ? 'Allowed (own branch, while away)' : `Skipped (needs approval, ${OWNER} is away)`}: ${text}`);
        } else this.raise(agentId, s, { requestId: msg.requestId, input: msg.input, text });
        break;
      }
      case 'results':
        for (const r of msg.results) {
          const tool = s.tools.get(r.id) ?? '';
          s.tools.delete(r.id);
          this.hooks.term(agentId, { k: 'out', text: resultSummary(tool, r.text, r.error), error: r.error });
        }
        break;
      case 'note':
        this.note(agentId, msg.text);
        break;
      case 'limits':
        this.windows.set(msg.pool ?? 'plan', msg.windows);
        this.hooks.limits({ status: msg.status, windows: msg.windows, at: Date.now(), ...(msg.pool ? { pool: msg.pool } : {}) });
        break;
      case 'result':
        s.turnTokens = 0;
        s.inTurn = false;
        if (msg.models) this.answered(agentId, s, msg.models);
        this.replyAsAnswer(agentId, msg);
        if (msg.signedOut) return this.signedOut(agentId);
        if (msg.limited) return this.limitHit(agentId, msg.resetsAt, msg.spend);
        if (s.retry) break; // a resume that never got going; its exit starts a fresh one
        s.usage.tokens += msg.tokens;
        this.hooks.spent(this.spendKind(s, msg.text), s.lastModel || s.model || '', msg.tokens);
        s.usage.cost += Math.max(0, msg.cost - s.sessionCost);
        s.sessionCost = msg.cost;
        if (msg.context) s.context = msg.context;
        // a turn ending while they wrap up is the stopping point, note or not (if the job was in fact done, they say so when they're back)
        if (s.pausing) {
          this.paused(agentId, s, msg.text);
          break;
        }
        // the pause was called off while they wrote the note: that turn was only the note
        if (s.pauseOff) {
          s.pauseOff = false;
          if (HANDOVER.test(msg.text)) {
            this.send(agentId, '(Office note: the pause was called off. Carry on with the job.)');
            break;
          }
        }
        // the handover note itself; any other turn that ends meanwhile counts as usual
        if (s.handover && HANDOVER.test(msg.text)) {
          this.checkSize(agentId, s, msg);
          break;
        }
        this.onTurnEnd(agentId, s, msg);
        if (this.staff.get(agentId) === s) this.checkSize(agentId, s, msg);
        break;
      case 'exit':
        s.alive = false;
        s.inTurn = false;
        // gone mid-handover, or with heads-ups still waiting: they come with the next start
        if (s.handover) s.handover = 0;
        s.mail.push(...s.later.splice(0), ...s.queued.splice(0).map((m) => (typeof m === 'string' ? m : m.map((p) => (p.type === 'text' ? p.text : '')).join(' '))).filter(Boolean));
        this.keepTurnTokens(s);
        if (msg.signedOut) return this.signedOut(agentId);
        if (s.retry) {
          // the old conversation is gone: same job, fresh conversation
          const cfg = s.retry;
          this.note(agentId, `Couldn't reopen the last conversation${msg.error ? ` (${msg.error})` : ''}; starting a fresh one`);
          this.launch(agentId, cfg);
          break;
        }
        if (msg.error) this.note(agentId, `Claude Code stopped: ${msg.error}`);
        if (s.phase === 'research' || s.phase === 'work') {
          this.setPhase(s, 'stopped');
          this.emitNow(agentId, 'idle', 'Not running. Message them to start again.');
          this.checkAllDone();
        }
        break;
    }
  }

  /** What the turn that just ended was for, before it moves them on. */
  private spendKind(s: Staff, text: string): SpendKind {
    if (s.handover || s.pausing || HANDOVER.test(text)) return 'handovers';
    if (s.phase === 'work') return 'work';
    if (s.phase === 'research') return s.lastCfg?.lean && !s.parcel ? 'ideas' : 'answers';
    return 'team';
  }

  /**
   * A worker's report for the manager. Every report wakes the manager, who re-reads
   * their whole conversation to read it; while other workers are still on a task,
   * reports that come in within a minute of each other go over as one message.
   */
  private report(team: TeamState, from: string, report: string) {
    (team.reports ??= []).push(report);
    const othersBusy = team.workers.some((w) => w !== from && this.staff.get(w)?.assignment);
    if (othersBusy && !team.reportTimer) team.reportTimer = window.setTimeout(() => this.flushReports(team), REPORT_BATCH_MS);
    else if (!othersBusy) this.flushReports(team);
  }

  private flushReports(team: TeamState) {
    window.clearTimeout(team.reportTimer);
    team.reportTimer = undefined;
    const reports = (team.reports ?? []).splice(0);
    if (!reports.length || !this.teams.has(team.id)) return;
    const manager = this.staff.get(team.manager);
    if (manager?.held) manager.inbox.push(...reports);
    else this.send(team.manager, reports.join('\n\n'));
  }

  /** A small job that wasn't: a fresh conversation on their usual model and effort, told what the lighter one left behind. */
  private upgradeJob(agentId: string, s: Staff, idea: Idea, cfg: StartConfig) {
    s.lighter = false;
    this.stopProc(agentId);
    s.alive = false;
    s.session = null;
    s.resumeNext = false;
    this.note(agentId, 'The job was bigger than it looked; starting it again on the full model');
    const { effort: _effort, model: _model, ...rest } = cfg;
    const prompt = s.role === 'worker' ? rest.prompt : content(jobBrief(idea), idea.pictures);
    this.launch(agentId, { ...rest, model: s.model || this.defaultModel(s), system: rest.system.replace(SMALL_JOB, ''), prompt: withText(prompt, '(A lighter model started on this and found it bigger than it looked. Check git status and git log for anything it left, then do it properly.)') });
  }

  private onTurnEnd(agentId: string, s: Staff, msg: Extract<Msg, { kind: 'result' }>) {
    // waiting to hear about a plugin: they pick up from there once it's decided
    if (s.permissions.some((p) => p.ask?.kind === 'install')) return;
    const team = this.teamOf(s);
    if (s.phase === 'research') {
      // they were told something to do while free: that's the owner's own request, so no pitch to approve
      const asked = s.asker;
      s.asker = null;
      if (s.idea && s.chatting && !s.orders && !asked) s.orders = s.chatting;
      if (s.idea) s.chatting = null;
      if (s.idea && s.orders) {
        // the owner's own request: no pitching, straight to work
        s.idea.orders = s.orders;
        s.idea.pictures = s.ordersPictures;
        s.orders = null;
        s.ordersPictures = [];
        void this.startWork(agentId, s.idea);
      } else if (s.idea) this.pitchOrStart(agentId, `Has an idea for ${s.idea.project}, waiting to see ${OWNER}`);
      else if (msg.ok && s.chatting && !asked && !s.nudged && HELD_BACK.test(msg.text)) {
        // asked to do something, and stopped short waiting for an OK nobody needs to give: once, tell them to go on
        s.nudged = true;
        s.asker = asked;
        this.send(agentId, `You don't need an OK for that: ${OWNER} asked for it. End with the pitch block describing it and you'll start right away, able to change files.`);
      } else if (msg.ok && s.chatting) {
        // answered the owner; back to waiting, and the countdown to a pitch starts again
        s.chatting = null;
        this.research(agentId);
      } else if (msg.ok && !s.nudged) {
        s.nudged = true;
        this.send(agentId, 'Please wrap up now and end with the ```pitch block.');
      } else if (msg.ok && s.parcel) {
        this.idle(agentId, `Couldn't make a plan for ${s.parcel.name}. Message them to try again.`);
      } else if (msg.ok) {
        this.note(agentId, "Couldn't come up with a pitch; taking a break");
        this.rest(agentId);
      } else this.emitNow(agentId, 'idle', 'Stopped');
      return;
    }
    // a worker between tasks answered something: back to waiting for the manager
    if (s.phase === 'standby' && s.role === 'worker') return this.standby(agentId);
    if (s.phase !== 'work') return;
    if (!msg.ok) return this.emitNow(agentId, 'idle', 'Stopped. Message them to continue.');
    // the lighter model found the job bigger than it looked: start it again on the full one
    if (s.lighter && TOO_BIG.test(msg.text) && s.idea && s.lastCfg) return this.upgradeJob(agentId, s, s.idea, s.lastCfg);
    if (s.followUp && s.role !== 'worker') {
      if (team && s.role === 'manager' && team.job) {
        // handed out more of it: carry on as a team job until it's merged again
        if (TEAM_DONE.test(msg.text)) return this.teamDone(team, msg.text);
        if (team.workers.some((w) => this.staff.get(w)?.assignment)) return this.show(agentId, 'standby');
        // "waiting on Rick", "Rick is on the crowd": but nobody was handed anything, so nothing would ever come
        if (!s.stalled && waitsOn(msg.text, team.workers.map((w) => this.nameOf(w)))) {
          s.stalled = true;
          this.note(agentId, 'Said they were waiting on a teammate who has no task; asked to hand it out');
          this.send(agentId, STALLED(team.workers.map((w) => this.nameOf(w)).join(', ')));
          return this.show(agentId, 'thinking');
        }
      }
      return this.endFollowUp(agentId, s, msg.text);
    }
    if (team && s.role === 'worker') {
      // report back to the manager and wait for the next piece
      const done = s.assignment ?? 'their task';
      s.lastReport = msg.text;
      const report = `${s.name} finished "${short(done, 200)}" on branch ${s.desk?.branch ?? 'the shared folder'}:\n${msg.text}`;
      const manager = this.staff.get(team.manager);
      if (manager) manager.stalled = false;
      if (manager?.held) manager.inbox.push(report);
      else this.report(team, agentId, report);
      this.note(team.manager, `${s.name} reported back`, { k: 'user', from: s.name, text: msg.text || `Finished "${short(done, 200)}"` });
      this.note(agentId, `Reported to ${this.nameOf(team.manager)}`);
      this.standby(agentId);
    } else if (team && s.role === 'manager') {
      if (TEAM_DONE.test(msg.text)) this.teamDone(team, msg.text);
      else if (team.workers.some((w) => this.staff.get(w)?.assignment)) {
        s.stalled = false;
        this.show(agentId, 'standby');
      } else if (!s.stalled) {
        // nobody is working and nothing will come back to them: e.g. "waiting for Sharon" without ever asking her
        s.stalled = true;
        this.note(agentId, 'Ended a turn with nobody on the team working; asked to get it moving');
        this.send(agentId, STALLED(team.workers.map((w) => this.nameOf(w)).join(', ') || 'your workers'));
        this.show(agentId, 'thinking');
      } else this.emitNow(agentId, 'idle', 'Nobody on the team is working. Message them to carry on.');
    } else this.finishWork(agentId, msg.text);
  }

  /** They asked the owner something (AskUserQuestion): it goes to the terminal, unless nobody's there to answer. */
  private question(agentId: string, s: Staff, msg: Extract<Msg, { kind: 'permission' }>) {
    const questions = (Array.isArray(msg.input.questions) ? msg.input.questions : []) as Question[];
    if (this.background || !questions.length) {
      this.bridge.answer(agentId, msg.requestId, false, msg.input, `${OWNER} is away. Make the call yourself and mention what you picked in your summary.`);
      this.note(agentId, `Asked ${OWNER} something while away; deciding on their own`);
      return;
    }
    this.raise(agentId, s, { requestId: msg.requestId, input: msg.input, text: `asks: ${short(questions[0].question, 150)}`, ask: { kind: 'question', questions } });
  }

  private parsePitch(s: Staff, text: string): Idea | null {
    const m = PITCH.exec(text);
    if (!m) return null;
    try {
      const raw = JSON.parse(m[1]) as { project?: string; title?: string; summary?: string; steps?: string[]; size?: string; untouched?: string[]; decisions?: string[] };
      if (!raw.project || !raw.title) return null;
      // the terminal's folder, by its path or its name, comes before a project of the same name in the projects folder
      const name = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
      const asked = raw.project.trim().replace(/[\\/]+$/, '');
      const here = [...this.here].find((p) => p === asked) ?? [...this.here].find((p) => name(p) === asked);
      const known = here ? null : this.projects.find((p) => p.name === raw.project);
      const team = this.teamOf(s);
      return {
        project: here ? name(here) : raw.project,
        path: here ?? known?.path ?? null,
        ...(here ? { here: true } : {}),
        title: raw.title,
        summary: raw.summary ?? '',
        steps: Array.isArray(raw.steps) ? raw.steps.map(String) : [],
        ...(raw.size === 'small' || raw.size === 'medium' || raw.size === 'large' ? { size: raw.size } : {}),
        branch: branchFor(s.name, raw.title),
        team: team?.name,
        ...(s.parcel ? {
          handoff: s.parcel,
          untouched: Array.isArray(raw.untouched) ? raw.untouched.map(String) : [],
          decisions: Array.isArray(raw.decisions) ? raw.decisions.map(String) : [],
        } : {}),
      };
    } catch {
      return null;
    }
  }

  private parseAssignments(team: TeamState, text: string) {
    for (const m of text.matchAll(ASSIGN)) {
      try {
        const raw = JSON.parse(m[1]) as { worker?: string; task?: string; size?: string };
        const worker = team.workers.find((w) => this.nameOf(w).toLowerCase() === String(raw.worker ?? '').trim().toLowerCase());
        const size = raw.size === 'small' || raw.size === 'medium' || raw.size === 'large' ? raw.size : undefined;
        if (worker && raw.task) void this.assign(team, worker, raw.task, size);
        else this.send(team.manager, `Couldn't hand that out: "${raw.worker}" isn't on your team (${team.workers.map((w) => this.nameOf(w)).join(', ')}).`);
      } catch {
        this.send(team.manager, 'One of your assign blocks was not valid JSON. Please write it again.');
      }
    }
  }

  private root() {
    const p = this.projects[0]?.path;
    return p ? p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))) : '';
  }

  // ---------------------------------------------------------------- the office

  /** Pitches on: what they'd start on goes to the owner first. Off (the default): they start on it. */
  private get pitching() {
    return this.settings.pitches === true;
  }

  /**
   * Their idea (or plan) is ready: in line to pitch it, or with pitches off,
   * straight to work, unless the window is hidden and nothing new starts.
   */
  private pitchOrStart(agentId: string, waiting: string) {
    const s = this.staff.get(agentId)!;
    const idea = s.idea!;
    if (!this.pitching && !this.background) {
      s.seen.add(idea.title);
      if (idea.handoff) s.parcel = null;
      this.note(agentId, `Starting on "${idea.title}"`);
      void this.startWork(agentId, idea);
      return;
    }
    this.setPhase(s, 'queued');
    s.place = 0;
    this.line.push(agentId);
    this.note(agentId, waiting);
    this.refreshLine();
  }

  /** Pitches turned off: everyone waiting in line starts on theirs. */
  private startTheLine() {
    if (this.background) return;
    for (const id of [...this.line]) {
      const s = this.staff.get(id);
      if (!s?.idea || s.held) continue;
      this.leaveLine(id);
      s.seen.add(s.idea.title);
      if (s.idea.handoff) s.parcel = null;
      this.note(id, `Starting on "${s.idea.title}" (pitches are off)`);
      void this.startWork(id, s.idea);
    }
  }

  private leaveLine(agentId: string) {
    const s = this.staff.get(agentId)!;
    const wasFirst = this.line[0] === agentId;
    this.line = this.line.filter((id) => id !== agentId);
    if (wasFirst && s.pitched) this.hooks.pitch(null, null);
    s.pitched = false;
    s.place = 0;
    this.refreshLine();
  }

  /** Move everyone in line up a place; the one at the front walks into the office. */
  private refreshLine() {
    this.line.forEach((id, idx) => {
      const s = this.staff.get(id)!;
      if (s.place === idx + 1) return;
      s.place = idx + 1;
      if (idx === 0) this.emitNow(id, 'pitching', `Pitching "${s.idea?.title}"`);
      else this.hooks.emit({ agentId: id, activity: 'queued', queue: idx, task: s.idea?.title });
    });
    this.hooks.queue([...this.line]);
  }

  /** Walk somewhere for this activity, but not more often than DWELL_MS. */
  private show(agentId: string, activity: AgentActivity) {
    const s = this.staff.get(agentId)!;
    if (s.permissions.length) return; // stays put with a hand up until answered
    s.activity = activity;
    const wait = s.lastShown + DWELL_MS - Date.now();
    if (wait <= 0) return this.emitNow(agentId, activity);
    if (s.showTimer === undefined)
      s.showTimer = window.setTimeout(() => {
        s.showTimer = undefined;
        if ((s.phase === 'research' || s.phase === 'work') && !s.permissions.length) this.emitNow(agentId, s.activity);
      }, wait);
  }

  /** Stop their Claude Code process, and drop any half-written text from their terminal. */
  /** Everything said to a running agent goes through here. */
  private send(agentId: string, message: Content) {
    const s = this.staff.get(agentId);
    if (!s) return;
    // swapping conversations: it waits for the fresh one
    if (s.handover) return void s.queued.push(message);
    const later = s.later.splice(0);
    s.inTurn = true;
    this.bridge.send(agentId, later.length ? withText(message, `(Also, for your information: ${later.join(' | ')})`) : message);
  }

  /** Their conversation is too long to carry on: get a handover note, then carry on in a fresh one. */
  private checkSize(agentId: string, s: Staff, msg: Extract<Msg, { kind: 'result' }>) {
    if (s.handover && (s.phase !== 'work' || !s.alive)) {
      // the job ended in the meantime: no need for a fresh conversation
      s.handover = 0;
      return this.flushQueued(agentId, s);
    }
    if (s.handover) {
      const note = HANDOVER.exec(msg.text)?.[1]?.trim();
      // a turn that was already queued can end first; give it a couple of goes
      if (!note && ++s.handover <= 3) return;
      s.handover = 0;
      const cfg = s.lastCfg;
      if (!note || !cfg || !s.alive) return this.flushQueued(agentId, s);
      this.stopProc(agentId);
      s.alive = false;
      s.session = null;
      s.resumeNext = false;
      this.note(agentId, 'Their conversation got long; carrying on in a fresh one from their handover note');
      this.launch(agentId, { ...cfg, prompt: `${FRESH(note)}\n\nCarry on from there.` });
      return this.flushQueued(agentId, s);
    }
    if (!msg.ok || !s.alive || s.phase !== 'work' || (msg.context ?? 0) <= this.contextCap || s.permissions.length) return;
    s.handover = 1;
    this.bridge.send(agentId, HANDOVER_ASK);
  }

  private flushQueued(agentId: string, s: Staff) {
    const q = s.queued.splice(0);
    if (!q.length) return;
    if (q.every((m) => typeof m === 'string')) this.send(agentId, q.join('\n\n'));
    else for (const m of q) this.send(agentId, m);
  }

  private stopProc(agentId: string) {
    this.bridge.stop(agentId);
    this.clearLive(agentId);
    const s = this.staff.get(agentId);
    if (s) this.keepTurnTokens(s);
  }

  /** Stopped mid-turn, so no result will count it: keep the running count, estimate and all. */
  private keepTurnTokens(s: Staff) {
    if (!s.turnTokens) return;
    s.usage.tokens += s.turnTokens;
    s.turnTokens = 0;
    this.hooks.changed();
  }

  private clearLive(agentId: string) {
    const s = this.staff.get(agentId);
    if (s) s.live = '';
    this.hooks.live(agentId, null);
  }

  private emitNow(agentId: string, activity: AgentActivity, detail?: string, ask?: Ask) {
    const s = this.staff.get(agentId)!;
    window.clearTimeout(s.showTimer);
    s.showTimer = undefined;
    s.activity = activity;
    s.lastShown = Date.now();
    this.hooks.emit({ agentId, activity, detail, task: s.idea?.title, ask });
  }

  private note(agentId: string, text: string, line?: TermLine | null) {
    this.hooks.note(agentId, text, line);
  }
}

/** Text plus any pasted pictures, in the shape Claude Code takes as a user message. */
function content(text: string, pictures: Picture[] = []): Content {
  if (!pictures.length) return text;
  return [
    ...pictures.map((p) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: p.mediaType, data: p.data } })),
    { type: 'text' as const, text },
  ];
}

/** A message with more text added at the end. */
function withText(message: Content, more: string): Content {
  if (typeof message === 'string') return `${message}\n\n${more}`;
  return [...message, { type: 'text' as const, text: more }];
}

const pictureNote = (pictures?: Picture[]) => (pictures?.length ? ` [${pictures.length} picture${pictures.length > 1 ? 's' : ''}]` : '');

/** What the agent is told when the work starts. */
/** The job as the one doing it is told; `known`: in the conversation it was looked into in, which knows what was found. */
function jobBrief(idea: Idea, known = false) {
  const plan = idea.steps.length ? `\n\nPlan:\n${idea.steps.map((t) => `- ${t}`).join('\n')}` : '';
  const orders = idea.orders ? `\n\n${OWNER}'s own words: "${idea.orders}"` : '';
  const found = idea.found && !known ? `\n\nWhat you found while looking into it:\n${short(idea.found, 1500)}` : '';
  return `Job: ${idea.title} (${idea.project})\n${idea.summary}${plan}${orders}${found}${idea.handoff ? HANDOFF_WORK(idea) : ''}`;
}

function rel(p: unknown, root: string) {
  const s = String(p ?? '');
  return root && (s.startsWith(root + '/') || s.startsWith(root + '\\')) ? s.slice(root.length + 1).replace(/^\.letting-go[\\/]worktrees[\\/]/, '') : s;
}

/**
 * A shell command that only looks around (ls, cat, git log...). Claude Code
 * already allows these itself on most systems, but asks on some (Windows).
 */
function readOnlyCommand(tool: string, input: Record<string, unknown>) {
  if (tool !== 'Bash') return false;
  const cmd = String(input.command ?? '').replace(/\d?>\s*\/dev\/null|\d>&\d/g, '');
  if (/[>`]|\$\(|-exec|-delete|-fprint|--output|\bsort\b[^|;&\n]*\s-o/.test(cmd)) return false;
  const LOOK = /^(ls|dir|cat|head|tail|wc|pwd|cd|echo|find|fd|locate|where|which|whereis|realpath|readlink|es|tree|file|stat|du|grep|rg|uniq|sort|cut|tr|nl|basename|dirname|for|do|done|git (log|status|show|diff|ls-files|rev-parse|remote -v)|claude plugins? (list|details|marketplace list)|curl -s "http:\/\/127\.0\.0\.1:\d+\/(shot|windows)\?[^"\s]*")(\s|$)/;
  // a | or ; inside quotes (grep "a|b") is part of a pattern, not a new command
  return cmd.replace(/"[^"]*"|'[^']*'/g, (q) => q.replace(/[|;&\n]/g, ' ')).split(/&&|\|\||[;|\n]/).every((part) => !part.trim() || LOOK.test(part.trim()));
}

/** Where a tool call sends the character, and a log line for it. */
function describe(tool: string, input: Record<string, unknown>, root: string): [AgentActivity, string] {
  switch (tool) {
    case 'Read': return ['reading', `Read ${rel(input.file_path, root)}`];
    case 'Glob': return ['reading', `Look for ${input.pattern}`];
    case 'Grep': return ['reading', `Search for "${short(String(input.pattern ?? ''), 60)}"`];
    case 'Edit': return ['writing', `Edit ${rel(input.file_path, root)}`];
    case 'Write': return ['writing', `Write ${rel(input.file_path, root)}`];
    case 'Bash': return ['running', `$ ${short(String(input.command ?? ''))}`];
    case 'WebSearch': return ['reading', `Search the web: ${input.query}`];
    case 'WebFetch': return ['reading', `Fetch ${input.url}`];
    case 'Skill': return ['reading', `Use the ${input.skill} skill`];
    case 'NotebookEdit': return ['writing', `Edit ${rel(input.notebook_path, root)}`];
    case 'Agent': case 'Task': return ['thinking', `Hand off: ${short(String(input.description ?? ''), 60)}`];
    case 'TodoWrite': return ['thinking', 'Update the to-do list'];
    case OFFICE_TOOL.message: return ['talking', `Message ${input.to}: ${short(String(input.text ?? ''), 80)}`];
    case OFFICE_TOOL.ask: return ['talking', `Ask ${input.to}: ${short(String(input.question ?? ''), 80)}`];
    case OFFICE_TOOL.answer: return ['talking', `Answer ${input.question_id}: ${short(String(input.text ?? ''), 80)}`];
    case OFFICE_TOOL.colleagues: return ['thinking', 'See who is around'];
    default: {
      const m = mcpName(tool);
      return m ? ['running', `${m.server}: ${m.tool}`] : ['thinking', tool];
    }
  }
}

/** What goes in the brackets of a tool call in the terminal, e.g. Read(src/main.ts). */
function toolArg(tool: string, input: Record<string, unknown>, root: string) {
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': return rel(input.file_path, root);
    case 'Bash': return short(String(input.command ?? ''), 200);
    case 'Glob': return String(input.pattern ?? '');
    case 'Grep': return `"${short(String(input.pattern ?? ''), 80)}"${input.path ? `, ${rel(input.path, root)}` : ''}`;
    case 'WebSearch': return String(input.query ?? '');
    case 'WebFetch': return String(input.url ?? '');
    case 'Skill': return String(input.skill ?? '');
    case 'NotebookEdit': return rel(input.notebook_path, root);
    case 'Agent': case 'Task': return String(input.description ?? '');
    case OFFICE_TOOL.message: return `${input.to}: ${short(String(input.text ?? ''), 200)}`;
    case OFFICE_TOOL.ask: return `${input.to}: ${short(String(input.question ?? ''), 200)}`;
    case OFFICE_TOOL.answer: return `${input.question_id}: ${short(String(input.text ?? ''), 200)}`;
    case OFFICE_TOOL.colleagues: return '';
    default: return short(JSON.stringify(input), 120);
  }
}

/** A tool's result the way Claude Code sums it up: "Read 120 lines" rather than the whole file. */
function resultSummary(tool: string, text: string, error: boolean) {
  const lines = text.split('\n').filter((l) => l.trim()).length;
  if (error) return text.trim() || 'Error';
  if (tool === 'Read') return `Read ${lines} line${lines === 1 ? '' : 's'}`;
  if (tool === 'Glob') return /^No files found/.test(text) ? 'No files found' : `Found ${lines} file${lines === 1 ? '' : 's'}`;
  if (tool === 'Grep') return /^No (files|matches) found/.test(text) ? 'No matches' : `Found ${lines} line${lines === 1 ? '' : 's'}`;
  if (tool === 'WebFetch') return `Fetched ${text.length} characters`;
  return text.trim() || '(No output)';
}

function permissionText(tool: string, input: Record<string, unknown>, root: string) {
  if (tool === 'Bash') return `run: ${short(String(input.command ?? ''), 160)}`;
  if (tool === 'Edit' || tool === 'Write') return `${tool.toLowerCase()} ${rel(input.file_path, root)}`;
  if (tool === 'Skill') return `use the ${input.skill} skill`;
  if (tool === 'NotebookEdit') return `edit ${rel(input.notebook_path, root)}`;
  const m = mcpName(tool);
  if (m) return `use ${m.server}: ${m.tool} ${short(JSON.stringify(input), 160)}`;
  return `use ${tool}`;
}

/** An MCP server's tool, mcp__blender__get_scene_info, as its server and tool names. */
function mcpName(tool: string) {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  return m ? { server: m[1].replace(/^claude_ai_/, '').replace(/_/g, ' '), tool: m[2] } : null;
}
