/**
 * What an agent is doing right now. This is the contract between whatever
 * drives the agents (the simulator today, real Claude agents later) and the office.
 */
export type AgentActivity =
  | 'idle' | 'thinking' | 'reading' | 'writing' | 'running' | 'awaiting' | 'talking' | 'done'
  /** Has an idea and is waiting for a turn in the owner's office. */
  | 'queued'
  /** In the owner's office, pitching an idea. */
  | 'pitching'
  /** On a team, at their desk waiting for the manager to hand them something. */
  | 'standby'
  /** Walking to the mail room to pick up a package the owner handed over. */
  | 'collecting';

export interface AgentEvent {
  agentId: string;
  activity: AgentActivity;
  /** One line for the log, e.g. "Read src/login.ts" or "$ npm test". */
  detail?: string;
  /** The task the agent is working on. */
  task?: string;
  /** For 'queued': place in line, 1 = next to go in. */
  queue?: number;
  /** For 'awaiting': what they want, when it's more than a yes or no to a command. */
  ask?: Ask;
}

/** A multiple-choice question from an agent, as Claude Code's AskUserQuestion tool puts it. */
export interface Question {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** A raised hand that isn't a plain yes/no: questions to answer, or a plugin they'd like installed. */
export type Ask =
  | { kind: 'question'; questions: Question[] }
  | { kind: 'install'; plugin: string; why: string };

/** A folder in the projects root, as the machine described it. */
export interface ProjectInfo {
  name: string;
  path: string;
  languages: string[];
  files: number;
  /** Largest source file, relative to the project. */
  biggest: string | null;
  hasTests: boolean;
  hasReadme: boolean;
  /** First meaningful line of the README. */
  readme: string | null;
  isGit: boolean;
  lastCommit: string | null;
  hasCi: boolean;
}

/** What an agent brings to the owner's office. */
export interface Idea {
  project: string;
  /** Absolute folder, or null for a project that doesn't exist yet. */
  path: string | null;
  title: string;
  summary: string;
  steps: string[];
  /** How big the job is, as whoever pitched it judged it: it decides the model and effort when matching is on. */
  size?: 'small' | 'medium' | 'large';
  /** The git branch the work will happen on. */
  branch: string;
  /** What they said along with the pitch: what they found looking into it, so the work doesn't find it all again. */
  found?: string;
  /** Set when a team manager pitches for the whole team. */
  team?: string;
  /** The owner's own words, when the work is what they asked for rather than the agent's idea. */
  orders?: string;
  /** Pictures the owner pasted along with those words. */
  pictures?: Picture[];
  /** The package this plan is for, when the owner handed one over. */
  handoff?: Handoff;
  /** The folder the owner has open in the terminal (lgih): the work happens in it, not on a branch of its own. */
  here?: boolean;
  /** A hand-off plan: what in the project it won't touch. */
  untouched?: string[];
  /** A hand-off plan: what only the owner can decide, each with the agent's suggestion. Approving the plan takes the suggestions. */
  decisions?: string[];
}

/**
 * A package of work the owner handed over: files, a folder or links (a
 * claude.ai artifact, say), copied into a hand-off folder in the app's data
 * with a MANIFEST.md. See electron/handoff.mjs.
 */
export interface Handoff {
  id: string;
  /** The hand-off folder: MANIFEST.md, and what was handed over under package/. */
  dir: string;
  /** What it's called: the dropped folder or file, or the link. */
  name: string;
  /** The brief inside it (HANDOFF.md, else PROMPT.md, else a README), relative to package/. */
  brief: string | null;
  /** Files copied in. */
  files: number;
  /** Big binary files referenced where they are instead of copied. */
  linked: number;
  /** Secret files (.env, keys, .ssh...) left out: never copied or read. */
  skipped: string[];
  /** Links handed over (claude.ai artifacts and the like). */
  links: string[];
  /** The owner's words that came with it. */
  message: string;
  /** The project the owner named, if they did. */
  project: string | null;
  at: number;
}

/** What the "Make a hand-off" form writes into HANDOFF.md. */
export interface HandoffBrief {
  goal: string;
  decisions: string;
  files?: string;
  ignore?: string;
  done: string;
}

/** The owner's answer to a pitch. */
export type Decision =
  | { kind: 'approve' }
  | { kind: 'reject' }
  /** Not that: do this instead. The agent works out the project from the text and starts right away. */
  | { kind: 'instead'; text: string; pictures?: Picture[] };

/** A picture pasted into a message, as base64. */
export interface Picture { mediaType: string; data: string }

export type Role = 'manager' | 'worker';

/** A group of agents: one manager who plans and merges, workers who each build a piece. */
export interface Team {
  id: string;
  name: string;
  manager: string;
  workers: string[];
  /** The owner's task for the team, if they gave one; otherwise the manager pitches. */
  task?: string;
}

/** A model's price in USD per million tokens: input, cached input, output. */
export interface ModelPrice { in: number; out: number; cached?: number }

export interface EngineModel {
  id: string;
  label: string;
  /** Engines on another provider: what it costs, for the spending count. */
  price?: ModelPrice;
  /** The most it can write in one reply, when the provider says. */
  maxOut?: number;
}

/** Another provider's API, reached through the gateway (electron/gateway). */
export interface ProviderConfig {
  /** Which preset it was made from (openai, gemini, openrouter, deepseek, ollama, custom). */
  preset: string;
  /** The provider's name, for messages. */
  name: string;
  /** How to talk to it: OpenAI's Responses API, Gemini's own API, or Chat Completions. */
  kind: 'responses' | 'gemini' | 'chat';
  baseUrl: string;
  /** Runs on this computer: costs nothing, needs no key. */
  local?: boolean;
  /** How it's told to think harder (Chat Completions only). */
  reasoning?: 'openai' | 'openrouter';
}

/** A Claude Code-compatible command line the agents can run on. */
export interface EngineConfig {
  id: string;
  name: string;
  command: string;
  /** Extra environment, e.g. CLAUDE_CONFIG_DIR for another account. */
  env: Record<string, string>;
  /** Models offered for this engine; id '' means the engine's own default. */
  models: EngineModel[];
  /** Set: Claude Code runs on this provider's models instead of Claude's. */
  provider?: ProviderConfig;
  /** Set: agents run in this harness instead of Claude Code (OpenAI's Codex, Google's Antigravity or Gemini CLI). */
  runner?: 'codex' | 'antigravity' | 'gemini';
  /** A harness's login: its plan (a ChatGPT plan, a Google account), or an API key paid by the token. */
  auth?: 'plan' | 'key';
  /** On a plan, its own login kept by the app for this engine (another account) instead of the one on this computer. */
  ownLogin?: boolean;
  /** Prices of every model the provider listed, for one it picks by itself (Gemini's "auto"); USD per million tokens. */
  prices?: Record<string, ModelPrice>;
  /** The provider's models standing in for Claude's Haiku (light), Sonnet (main) and Opus (large). */
  tiers?: { light?: string; main: string; large?: string };
}

export interface Settings {
  projectsRoot: string;
  engines: EngineConfig[];
  defaultEngine: string;
  defaultModel: string;
  /** Skills new hires start with. */
  defaultSkills: string[];
  /**
   * 'auto': the engine's auto mode decides what's safe; 'ask': anything that changes files asks first;
   * 'full': nothing is checked or asked (bypass permissions).
   */
  approvals: 'auto' | 'ask' | 'full';
  /**
   * On: what someone would start on (an idea, a request, a package's plan) is pitched to the owner
   * and waits for an OK. Off (the default): they start on it straight away.
   */
  pitches?: boolean;
  /** Minutes someone with nothing to do waits before going looking for an idea to pitch. */
  pitchAfterMin: number;
  /**
   * Model used while looking around for an idea to pitch, to keep that cheap ('' = their own model).
   * Only used when their engine offers it; real work always runs on their own model.
   */
  pitchModel: string;
  /** On closing with work in progress. */
  /** 'hide': closing the window keeps the office running hidden, for the terminal (lgih show brings it back). */
  onClose: 'ask' | 'finish' | 'stop' | 'hide';
  /** Start the office hidden when the owner logs in, for the terminal. */
  startAtLogin?: boolean;
  /** The Claude plan the pace knobs are sized for (see pace.ts). */
  plan: 'pro' | 'max5' | 'max20' | 'api';
  /** The style these knobs came from for that plan (see pace.ts), or 'custom'. */
  pace: 'minimize' | 'normal' | 'nonstop' | 'full' | 'custom';
  /** Claude Code's --effort for approved work ('' = the model's own). */
  workEffort: '' | 'high' | 'medium' | 'low';
  /** --effort for answering, replying to colleagues and looking for ideas ('' = the model's own). */
  quickEffort: '' | 'high' | 'medium' | 'low';
  /** Past this many tokens a conversation is handed over to a fresh one. */
  contextCap: number;
  /** Messages to colleagues someone may send in 10 minutes. */
  tellLimit: number;
  /** Model for workers with none picked ('' = Claude Code's default). */
  workerModel: string;
  /** Everyone works lean, as if each was asked to keep usage low. */
  leanAll: boolean;
  /** Approved work may start subagents (each one is a whole new conversation's worth of usage). */
  subagents: boolean;
  /** Approved work loads your MCP servers; off, only a job that needs one (a hand-off with links) gets them. */
  workMcp: boolean;
  /** Model for large jobs when matching is on and they have none picked ('' = their usual one). */
  largeModel: string;
  /** Match the model and effort to the size of the job: small jobs on the lighter model, large ones at full effort. */
  routing: boolean;
  /** Watching the plan's usage windows: off, pause just before a limit, or spread usage evenly (see pacer.ts). */
  pacer: 'off' | 'guard' | 'steady';
  /** Most to spend on engines paid by the token, in USD a day and a month (0 = no limit). */
  spendCap: { day: number; month: number };
  /**
   * Keep idle agents' prompt caches from running out (off by default): `minutes` after their last
   * call the cache is refreshed, for up to `hours` of sitting idle. Claude Code engines only.
   */
  keepWarm?: { on: boolean; minutes: number; hours: number };
}

/** A skill installed in an engine, on offer to the staff. */
export interface SkillInfo {
  /** What the agent calls it by, e.g. anthropic-skills:pdf. */
  id: string;
  name: string;
  description: string;
  /** Where it came from: user, claude.ai sync, project, or empty for a plugin. */
  source: string;
}

/** Where an agent is in its cycle, for the work board. */
/** 'idle': nothing to do, and not asked to come up with ideas. */
export type Phase = 'idle' | 'research' | 'queued' | 'pitching' | 'work' | 'break' | 'standby' | 'home' | 'stopped' | 'held';

export interface AgentStatus {
  phase: Phase;
  /** When the current phase started (ms since epoch). */
  since: number;
  project: string | null;
  branch: string | null;
  engine: string;
  /** Ticked: when there's nothing to do they look around and pitch ideas. Unticked: they sit idle until told what to do. */
  ideas: boolean;
  /** Asked to keep usage low. */
  frugal?: boolean;
  /** The idea they're waiting to pitch, shown in their terminal to answer there. */
  pitch?: Idea | null;
  /** Their conversation, to pick up in a terminal (see electron/resume.mjs). */
  session?: { id: string; cwd: string } | null;
  /** The model they last ran on ('' for the engine's own default). */
  ranOn?: string;
  /** The model that last answered, as the provider said it. */
  answeredBy?: string;
  /** A model that answered instead of the one picked for them. */
  wrongModel?: string;
}

/** One line of an agent's terminal, shown the way Claude Code shows it. */
export type TermLine =
  /** A message to them: from the owner, or from a teammate (`from`). */
  | { k: 'user'; text: string; from?: string; pics?: number }
  /** What they said. */
  | { k: 'text'; text: string }
  /** A tool call, e.g. Read(src/main.ts). */
  | { k: 'tool'; name: string; arg: string }
  /** What the tool gave back. */
  | { k: 'out'; text: string; error?: boolean }
  /** Something the office noticed: joined a team, approved, stopped... */
  | { k: 'note'; text: string };

/** A terminal line with its place in the office-wide order (n) and time (t, ms). */
export type TermEntry = TermLine & { n: number; t: number };
