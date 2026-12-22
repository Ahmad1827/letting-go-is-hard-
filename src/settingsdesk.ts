// Every setting the app's Settings window has, for the terminal (F6 in lgih):
// described as pages of rows the terminal only has to show and step through,
// and changed here the way the window would change them. Each change is kept
// at once. Pages: 'main' (everything), and 'engine:<id>' (one engine: its
// name, login, key, models, prices; test it, sign in, remove it).
import { bus } from './bus';
import { DEFAULT_SETTINGS, engineIn } from './agents/crew';
import { knobsFor, paceOf, PLANS, STYLES, type Plan, type Style } from './agents/pace';
import type { EngineConfig, ModelPrice, ProviderConfig, Settings } from './agents/types';
import { savedTheme, THEME_LABEL, THEMES, type TermTheme } from './ui/pixels';
import { accountsOf, accountText, applyTiers, cancelSignIn, claudeModels, isClaude, refreshedText, withModels, engineLine, loginAccounts, HARNESSES, QUICK, quickAdd, type Account, type Listed, type QuickRunner } from './ui/quickadd';

/** Something the terminal can't do, said the way it shows it. */
export class Said extends Error {}

type Value = string | number | boolean | null;
/**
 * A row: a heading, a line of text, a choice (←→), a number (←→ or typed), text
 * (typed; a secret is never sent back), an action (Enter; `confirm` asks for a
 * second Enter), a choice Enter acts on (`pick`), or another page (`open`).
 */
export type Row =
  | { kind: 'head'; label: string }
  | { kind: 'line'; label: string; tone?: 'ok' | 'warn' | 'dim' }
  | { kind: 'choice'; key: string; label: string; value: Value; options: [Value, string][]; hint?: string; risky?: Value }
  | { kind: 'number'; key: string; label: string; value: number | null; min: number; max: number; step: number; unit?: string; blank?: string; hint?: string }
  | { kind: 'text'; key: string; label: string; value: string; secret?: boolean; placeholder?: string; hint?: string }
  | { kind: 'action'; key: string; label: string; confirm?: string; hint?: string }
  | { kind: 'pick'; key: string; label: string; options: [string, string][]; action: string; hint?: string }
  | { kind: 'open'; key: string; label: string; page: string; hint?: string };

export interface Page {
  page: string;
  title: string;
  rows: Row[];
}

// ---------------------------------------------------------------- the app's bridges

interface KeyInfo { set: boolean; ends: string; weak: boolean }
interface Preset { id: string; name: string; kind: ProviderConfig['kind']; baseUrl: string; keyUrl?: string; local?: boolean; reasoning?: ProviderConfig['reasoning']; hint: string; offered?: boolean }
interface CliStatus { installed: boolean; path: string; onPath: boolean; version: string | null }
type Bridge = {
  settings?: { testEngine(e: EngineConfig): Promise<{ ok: boolean; text: string }> };
  engines?: {
    presets(): Promise<Preset[]>;
    models(e: EngineConfig, key?: string): Promise<{ models?: Listed[]; error?: string }>;
    setKey(id: string, key: string): Promise<KeyInfo>;
    keyInfo(ids: string[]): Promise<Record<string, KeyInfo>>;
    signIn(e: EngineConfig, opts?: { device?: boolean }): Promise<{ ok: boolean; error?: string }>;
  };
  terminal?: {
    status(): Promise<{ cli: CliStatus; tools: Record<string, boolean | null> }>;
    install(): Promise<CliStatus>;
    connect(id: string): Promise<{ ok: boolean; text: string }>;
  };
  usage?: { plan?(): Promise<Plan | null> };
};
const office = () => (window as { office?: Bridge }).office;

let presetsAsked: Promise<Preset[]> | null = null;
const presets = () => (presetsAsked ??= office()?.engines?.presets().catch(() => []) ?? Promise.resolve([]));
let planAsked: Promise<Plan | null> | null = null;
const detectedPlan = () => (planAsked ??= office()?.usage?.plan?.().catch(() => null) ?? Promise.resolve(null));
/**
 * lgih and the tools of your own agents, as last looked at: asking takes a few
 * seconds (each agent's CLI is asked), so a page shows what's known and it's
 * asked again in the background now and then, and right after it changes.
 */
type TermStatus = Awaited<ReturnType<NonNullable<Bridge['terminal']>['status']>>;
let term: { at: number; status: TermStatus | null; asking?: Promise<TermStatus | null> } | null = null;
function termStatus(fresh = false): Promise<TermStatus | null> | TermStatus | null {
  const ask = () => {
    const asking = office()?.terminal?.status().catch(() => null) ?? Promise.resolve(null);
    term = { at: Date.now(), status: term?.status ?? null, asking };
    return asking.then((status) => ((term = { at: Date.now(), status }), status));
  };
  if (fresh || !term) return ask();
  if (!term.asking && Date.now() - term.at > 30_000) void ask();
  return term.status;
}
/**
 * The email each engine is signed in with, as last read (reading Codex's can
 * mean asking it): read again after 20 seconds, and right after signing in or
 * adding one.
 */
let emails: { at: number; key: string; byId: Record<string, Account> } | null = null;
async function emailsOf(s: Settings, fresh = false) {
  const key = JSON.stringify(s.engines.map((e) => [e.id, e.auth, e.ownLogin, e.env, e.command]));
  if (fresh || !emails || emails.key !== key || Date.now() - emails.at > 20_000) emails = { at: Date.now(), key, byId: await accountsOf(s.engines) };
  return emails!.byId;
}
const forgetEmails = () => (emails = null);
/** Each engine's listed models, once loaded here. */
const listed = new Map<string, Listed[]>();

// ---------------------------------------------------------------- small helpers

const ON_OFF = (on: string, off = 'off'): [boolean, string][] => [[false, off], [true, on]];
const EFFORTS: [string, string][] = [['', "the model's own"], ['high', 'high'], ['medium', 'medium'], ['low', 'low']];
const NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
/** Environment and models as one line each: `KEY=value; KEY2=value` and `id | Label; id2`. */
const envLine = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`).join('; ');
const parseEnv = (text: string) =>
  Object.fromEntries(text.split(/[;\n]/).map((l) => l.trim()).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const modelsLine = (models: EngineConfig['models']) => models.map((m) => (m.id ? (m.label && m.label !== m.id ? `${m.id} | ${m.label}` : m.id) : `| ${m.label}`)).join('; ');
const parseModels = (text: string) => {
  const list = text.split(/[;\n]/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [id, label] = l.includes('|') ? l.split('|').map((x) => x.trim()) : [l, l];
    return { id, label: label || id || 'Default' };
  });
  return list.some((m) => !m.id) ? list : [{ id: '', label: 'Default' }, ...list];
};
const shortName = (p: Preset) => (p.id === 'custom' ? 'OpenAI-compatible' : p.name.replace(/ \(.*\)$/, ''));
const keyed = (e: EngineConfig) => (e.runner ? e.auth === 'key' : !!e.provider && !e.provider.local);
const onPlan = (e: EngineConfig) => (e.runner ? (e.auth ?? 'plan') === 'plan' : !e.provider);

/** Every model any engine offers, for the settings that pick one ('' first: `first`). */
function anyModel(s: Settings, first: string): [Value, string][] {
  const seen = new Set<string>();
  const out: [Value, string][] = [['', first]];
  for (const e of s.engines) for (const m of e.models) if (m.id && !seen.has(m.id)) (seen.add(m.id), out.push([m.id, m.label]));
  return out;
}

// ---------------------------------------------------------------- the pages

/** What can be added from the terminal: the kinds the window's Add engine offers, accounts first. */
async function addKinds(): Promise<[string, string][]> {
  const kinds: [string, string][] = [
    ['account:claude', 'another Claude account (its own login)'],
    ['account:codex', 'another ChatGPT account (Codex, its own login)'],
    ['account:antigravity', 'another Google account (Antigravity, its own login)'],
    ['key:codex', 'Codex on an OpenAI API key'],
    ['key:antigravity', 'Antigravity on a Gemini API key'],
    ['key:gemini', 'Gemini CLI on a Gemini API key'],
    ['plan:gemini', 'Gemini CLI on a Google work account'],
    ['claude', 'Claude Code: another command or Claude Code folder'],
  ];
  for (const p of await presets()) if (p.offered !== false) kinds.push([`preset:${p.id}`, `${p.name} (through Claude Code)`]);
  return kinds;
}

async function mainPage(s: Settings): Promise<Page> {
  const def = engineIn(s, s.defaultEngine);
  const plan = await detectedPlan();
  const term = await termStatus();
  const warm = s.keepWarm ?? { on: false, minutes: 55, hours: 12 };
  const cap = s.spendCap ?? { day: 0, month: 0 };
  const who = await emailsOf(s);
  const rows: Row[] = [
    { kind: 'head', label: 'Projects' },
    { kind: 'text', key: 'projectsRoot', label: 'Projects folder', value: s.projectsRoot, hint: 'The folder whose sub-folders are your projects.' },

    { kind: 'head', label: 'AI engines' },
    ...s.engines.map((e): Row => ({ kind: 'open', key: `engine:${e.id}`, page: `engine:${e.id}`, label: `${engineLine(e, who[e.id])}${e.id === def.id ? '  (new hires)' : ''}`, hint: 'Enter: its login, key, models, test, remove…' })),
    { kind: 'action', key: 'quick:claude', label: '↻ Claude: bring its models up to date', hint: 'Asks Claude Code which models it offers (no tokens used). The office also does it by itself when it opens, and every few hours.' },
    ...(Object.keys(QUICK) as QuickRunner[]).map((runner): Row => {
      const has = s.engines.some((e) => e.runner === runner && (e.auth ?? 'plan') === 'plan' && !e.ownLogin);
      return { kind: 'action', key: `quick:${runner}`, label: has ? `↻ ${QUICK[runner]}: bring its models up to date` : `+ ${QUICK[runner]}`, hint: 'The one signed in on this computer, on its plan, with every model it offers.' };
    }),
    { kind: 'pick', key: 'add', label: 'Add', options: await addKinds(), action: 'add', hint: '←→ what to add, Enter adds it and opens it. Each account is paced on its own. Use accounts that are yours: the providers’ terms are one person per subscription.' },

    { kind: 'head', label: 'New hires use' },
    { kind: 'choice', key: 'defaultEngine', label: 'Engine', value: def.id, options: s.engines.map((e) => [e.id, e.name]) },
    { kind: 'choice', key: 'defaultModel', label: 'Model', value: s.defaultModel ?? '', options: def.models.map((m) => [m.id, m.label]) },

    { kind: 'head', label: 'Approvals' },
    {
      kind: 'choice',
      key: 'approvals',
      label: 'Approvals',
      value: s.approvals,
      options: [['auto', 'auto mode: only risky things ask'], ['ask', 'ask me before anything changes files'], ['full', 'full access: nothing is checked or asked']],
      risky: 'full',
      hint: s.approvals === 'full' ? 'Full access: agents can do anything on this PC, deleting files included.' : 'Whichever you pick, researching agents only read, and questions and plugin installs always come to you.',
    },
    { kind: 'choice', key: 'pitches', label: 'Before they start', value: s.pitches === true, options: ON_OFF('it waits for my OK (a pitch)', 'they start straight away'), hint: 'On: whatever they’d start on (your request, a colleague’s, a package’s plan, their own idea) waits in line for your OK.' },

    { kind: 'head', label: 'Theme' },
    { kind: 'choice', key: 'theme', label: 'Theme', value: savedTheme(), options: THEMES.map((t) => [t, THEME_LABEL[t]]), hint: 'The office, its panels and every terminal in the app.' },

    { kind: 'head', label: 'Pace & usage' },
    { kind: 'choice', key: 'plan', label: 'Your plan', value: s.plan, options: (Object.keys(PLANS) as Plan[]).map((p) => [p, PLANS[p].label]), hint: `${PLANS[s.plan]?.hint ?? ''}${plan ? ` Claude Code is logged in on ${PLANS[plan].label}${plan === s.plan ? '.' : `, not ${PLANS[s.plan]?.label}.`}` : ''}` },
    {
      kind: 'choice',
      key: 'pace',
      label: 'Style',
      value: s.pace,
      options: [...(Object.keys(STYLES) as Style[]).map((st): [Value, string] => [st, STYLES[st].label]), ...(s.pace === 'custom' ? [['custom', 'custom: your own mix, below'] as [Value, string]] : [])],
      hint: s.pace in STYLES ? STYLES[s.pace as Style].hint : 'Your own mix of the settings below. Picking a style sets them all.',
    },
    { kind: 'choice', key: 'workEffort', label: 'Approved work thinks at', value: s.workEffort, options: EFFORTS },
    { kind: 'choice', key: 'quickEffort', label: 'Answers and ideas think at', value: s.quickEffort, options: EFFORTS, hint: 'Answering, replying to colleagues and looking for ideas.' },
    { kind: 'choice', key: 'leanAll', label: 'Everyone works lean', value: !!s.leanAll, options: ON_OFF('on'), hint: 'Reads only what they need, no subagents, short messages (and one effort level lower).' },
    { kind: 'choice', key: 'routing', label: 'Match model to the job', value: s.routing !== false, options: ON_OFF('on'), hint: 'Small jobs on the lighter model (back to the full one if they turn out bigger), large ones at full effort.' },
    { kind: 'choice', key: 'largeModel', label: 'Large jobs use', value: s.largeModel ?? '', options: anyModel(s, 'their usual model'), hint: 'When matching is on and they have no model picked.' },
    { kind: 'choice', key: 'subagents', label: 'Subagents', value: s.subagents !== false, options: ON_OFF('approved work may start them'), hint: 'Each one is a whole new conversation.' },
    { kind: 'choice', key: 'workMcp', label: 'Your MCP servers', value: s.workMcp !== false, options: ON_OFF('approved work loads them'), hint: 'Their instructions and tools go with every step; a hand-off with links always gets them.' },
    { kind: 'choice', key: 'workerModel', label: 'Workers with no model use', value: s.workerModel ?? '', options: anyModel(s, 'Claude Code default') },
    { kind: 'number', key: 'contextCap', label: 'Fresh conversation past', value: Math.round(s.contextCap / 1000), min: 20, max: 500, step: 10, unit: 'thousand tokens' },
    { kind: 'number', key: 'tellLimit', label: 'Messages to colleagues', value: s.tellLimit, min: 1, max: 50, step: 1, unit: 'per person every 10 minutes' },
    { kind: 'number', key: 'pitchAfterMin', label: 'Look for ideas after', value: s.pitchAfterMin, min: 0, max: 240, step: 5, unit: 'minutes with nothing to do', hint: 'Only for people with “Come up with ideas” on.' },
    { kind: 'choice', key: 'pitchModel', label: 'Look for ideas with', value: s.pitchModel ?? '', options: anyModel(s, 'their own model'), hint: 'Kept cheap: no MCP servers, subagents or web searches. Real work runs on their own model.' },
    { kind: 'choice', key: 'pacer', label: 'Pacer', value: s.pacer, options: [['off', 'off'], ['guard', 'pause just before a limit'], ['steady', 'spread usage evenly (24/7)']] },
    { kind: 'number', key: 'spendCap.day', label: 'Spending cap a day', value: cap.day || null, min: 0, max: 100_000, step: 1, unit: 'USD', blank: 'no cap', hint: 'For engines paid by the token (other providers, Claude on an API key). Only those agents are held; anyone on a plan carries on.' },
    { kind: 'number', key: 'spendCap.month', label: 'Spending cap a month', value: cap.month || null, min: 0, max: 1_000_000, step: 10, unit: 'USD', blank: 'no cap' },
    { kind: 'choice', key: 'keepWarm.on', label: 'Keep idle caches warm', value: !!warm.on, options: ON_OFF('on'), hint: 'Claude Code only: an idle agent’s cache is refreshed for a single token before the hour runs out, so their next step doesn’t write it all again.' },
    { kind: 'number', key: 'keepWarm.minutes', label: 'Refresh after', value: warm.minutes, min: 5, max: 58, step: 1, unit: 'minutes since their last step' },
    { kind: 'number', key: 'keepWarm.hours', label: 'For up to', value: warm.hours, min: 1, max: 72, step: 1, unit: 'hours idle' },

    { kind: 'head', label: 'The terminal' },
    ...(term
      ? ([
          { kind: 'line', label: term.cli.installed ? `lgih is installed: ${term.cli.path}${term.cli.onPath ? '' : ' (its folder isn’t on your PATH)'}` : 'lgih isn’t installed as a command yet', tone: term.cli.installed ? 'ok' : 'warn' },
          { kind: 'action', key: 'lgih', label: term.cli.installed ? 'Update lgih' : 'Install lgih' },
          ...Object.entries(term.tools).map(([id, has]): Row =>
            has === null ? { kind: 'line', label: `${NAMES[id] ?? id} isn’t installed here`, tone: 'dim' } : has ? { kind: 'line', label: `✓ ${NAMES[id] ?? id} has the office’s tools`, tone: 'ok' } : { kind: 'action', key: `connect:${id}`, label: `Add the office’s tools to ${NAMES[id] ?? id}`, hint: 'Your own agents there can hand jobs to the office and wait for the result (approving stays with you).' },
          ),
        ] as Row[])
      : []),
    { kind: 'choice', key: 'startAtLogin', label: 'Start when I log in', value: !!s.startAtLogin, options: ON_OFF('yes, in the background', 'no'), hint: 'So lgih finds the office there (it also starts by itself when lgih needs it).' },

    { kind: 'head', label: 'Closing with work in progress' },
    { kind: 'choice', key: 'onClose', label: 'Closing the window', value: s.onClose, options: [['ask', 'ask me'], ['finish', 'let them finish in the background'], ['stop', 'stop them and close'], ['hide', 'keep the office running in the background']] },
  ];
  return { page: 'main', title: 'Settings', rows };
}

async function enginePage(s: Settings, id: string): Promise<Page> {
  const e = s.engines.find((x) => x.id === id);
  if (!e) throw new Said('That engine isn’t there any more.');
  const builtIn = e.id === 'claude-code';
  const harness = e.runner ? HARNESSES[e.runner] : null;
  const preset = e.provider ? (await presets()).find((p) => p.id === e.provider!.preset) : null;
  const info = keyed(e) ? (await office()?.engines?.keyInfo([e.id]).catch(() => ({}) as Record<string, KeyInfo>))?.[e.id] : undefined;
  const email = (await emailsOf(s))[e.id];
  const rows: Row[] = [{ kind: 'line', label: engineLine(e, email), tone: 'dim' }];
  if (onPlan(e))
    rows.push(
      typeof email === 'string' ? { kind: 'line', label: `Signed in as ${email}`, tone: 'ok' }
        : email === true ? { kind: 'line', label: 'Signed in (its email can’t be read)', tone: 'ok' }
          : { kind: 'line', label: 'Not signed in yet: Sign in below.', tone: 'warn' },
    );
  if (harness) rows.push({ kind: 'line', label: harness.hint, tone: 'dim' });
  if (preset) rows.push({ kind: 'line', label: preset.hint, tone: 'dim' });
  rows.push({ kind: 'text', key: 'name', label: 'Name', value: e.name });
  if (!e.provider) rows.push({ kind: 'text', key: 'command', label: 'Command', value: e.command, hint: harness ? `Install with: ${harness.install}` : undefined });
  if (harness) rows.push({ kind: 'choice', key: 'auth', label: 'Runs on', value: e.auth ?? 'plan', options: [['plan', harness.plan], ['key', harness.key]] });
  if (onPlan(e) && !builtIn) {
    // each login with the account behind it, so switching shows who it switches to
    const who = await loginAccounts(e);
    const here = `${harness ? `the ${harness.name} login on this computer` : 'the Claude login on this computer'}${accountText(who.here)}${harness ? '' : ' (or CLAUDE_CONFIG_DIR below)'}`;
    rows.push({ kind: 'choice', key: 'ownLogin', label: 'Login', value: !!e.ownLogin, options: [[false, here], [true, `its own login: another account${accountText(who.own)}`]], hint: e.ownLogin ? 'Kept by the app for this engine only: sign in with the other account. Paced on its own.' : undefined });
  }
  if (onPlan(e)) rows.push({ kind: 'action', key: 'signin', label: e.ownLogin ? 'Sign in (with the other account)' : 'Sign in', confirm: `Enter again opens the ${harness?.name ?? 'Claude'} sign-in page in your browser${e.ownLogin ? ': sign in there with the other account' : ''}.`, hint: harness?.signIn ?? 'Claude Code’s own login: your browser opens a Claude page.' });
  if (onPlan(e) && e.runner === 'codex')
    rows.push({ kind: 'action', key: 'signin.device', label: 'Sign in with a code instead', confirm: 'Enter again: Codex shows a page and a code here; open the page in any browser, on any computer, and type the code.', hint: 'When the browser sign-in doesn’t come back (another computer, WSL, a browser that’s somewhere else). If the page doesn’t ask for the code: turn on device code authorization in ChatGPT’s security settings (an admin does it for a workspace), then open the page again.' });
  if (!e.runner && !e.provider) {
    rows.push({ kind: 'text', key: 'env', label: 'Environment', value: envLine(e.env), placeholder: 'KEY=value; KEY2=value', hint: 'Separate with ;. CLAUDE_CONFIG_DIR=<folder> runs it on that Claude Code folder’s login.' });
    rows.push({ kind: 'text', key: 'models', label: 'Models', value: modelsLine(e.models), placeholder: 'model-id | Label; …', hint: 'Separate with ;. A “| Label” with no id is its own default.' });
  }
  if (e.provider) {
    rows.push({ kind: 'text', key: 'baseUrl', label: 'Address of the API', value: e.provider.baseUrl, placeholder: 'https://…/v1' });
    if (e.provider.preset === 'custom') rows.push({ kind: 'choice', key: 'local', label: 'Runs on this computer', value: !!e.provider.local, options: ON_OFF('yes: free, no key', 'no') });
  }
  if (keyed(e)) {
    const url = preset?.keyUrl ?? harness?.keyUrl;
    rows.push({ kind: 'text', key: 'key', label: 'API key', value: '', secret: true, placeholder: info?.set ? `saved (ends ${info.ends}): type a new one to replace it` : 'paste your API key', hint: `Kept encrypted by the app, never shown again and never given to the agents.${url ? ` Get one: ${url}` : ''}` });
    if (info?.weak) rows.push({ kind: 'line', label: 'This computer has no keychain the app can use, so the key is only obscured on disk, not encrypted.', tone: 'warn' });
  }
  if (isClaude(e)) rows.push({ kind: 'action', key: 'load', label: 'Refresh its models', hint: 'Asks Claude Code which models it offers on this login (no tokens used).' });
  if (e.runner || e.provider) {
    const known = knownOf(e);
    rows.push({ kind: 'action', key: 'load', label: listed.has(e.id) ? `Reload models (${listed.get(e.id)!.length} listed)` : 'Load models', hint: 'Asks for every model it offers, then pick one for each role below.' });
    const opts: [Value, string][] = [...known.values()].map((m) => [m.id, `${m.label === m.id ? m.id : `${m.label} (${m.id})`}${m.price ? ` · $${m.price.in}/$${m.price.out}` : ''}`]);
    const tiers = e.tiers ?? { main: '' };
    rows.push(
      { kind: 'choice', key: 'tier.main', label: 'Main (Sonnet’s place)', value: tiers.main ?? '', options: [['', known.size ? '(pick one)' : '(load the models first)'], ...opts], hint: 'Does the work.' },
      { kind: 'choice', key: 'tier.light', label: 'Light (Haiku’s place)', value: tiers.light ?? '', options: [['', '(the main model)'], ...opts], hint: 'Small jobs and looking for ideas.' },
      { kind: 'choice', key: 'tier.large', label: 'Large (Opus’s place)', value: tiers.large ?? '', options: [['', '(the main model)'], ...opts], hint: 'Large jobs, when the pace matches the model to the job.' },
    );
    const picked = e.models.filter((m) => m.id);
    if (picked.length && keyed(e)) {
      rows.push({ kind: 'head', label: 'Prices, USD per million tokens (for the spending cap)' });
      for (const m of picked)
        for (const [field, what] of [['in', 'input'], ['cached', 'cached input'], ['out', 'output']] as const)
          rows.push({ kind: 'number', key: `price:${m.id}:${field}`, label: `${m.id} ${what}`, value: m.price?.[field] ?? null, min: 0, max: 1000, step: 0.05, unit: 'USD', blank: field === 'cached' ? 'as input' : 'not set' });
      const missing = picked.filter((m) => !Number.isFinite(m.price?.in) || !Number.isFinite(m.price?.out));
      if (missing.length) rows.push({ kind: 'line', label: `No price for ${missing.map((m) => m.id).join(', ')}: what it spends isn’t counted, so the cap can’t hold it back.`, tone: 'warn' });
    }
  }
  rows.push({ kind: 'action', key: 'test', label: 'Test it', hint: 'Starts it once and asks for a word back.' });
  if (e.id !== s.defaultEngine) rows.push({ kind: 'action', key: 'default', label: 'Use it for new hires' });
  if (!builtIn) rows.push({ kind: 'action', key: 'remove', label: 'Remove this engine', confirm: `Enter again removes ${e.name}. Anyone on it goes back to the default engine.` });
  return { page: `engine:${e.id}`, title: e.name, rows };
}

/** An engine's known models: what it keeps, then what was listed here. */
function knownOf(e: EngineConfig) {
  const known = new Map<string, Listed>();
  for (const m of e.models) if (m.id) known.set(m.id, { id: m.id, label: m.label, price: m.price, maxOut: m.maxOut });
  for (const m of listed.get(e.id) ?? []) known.set(m.id, { ...m, price: known.get(m.id)?.price ?? m.price });
  return known;
}

export function pageOf(s: Settings, page: string): Promise<Page> {
  return page.startsWith('engine:') ? enginePage(s, page.slice(7)) : mainPage(s);
}

// ---------------------------------------------------------------- changes

/** Saved; answers with the settings once the office has them (it may adjust what's kept). */
function save(next: Settings, wait: (ms: number) => Promise<Settings | undefined>): Promise<Settings> {
  const got = wait(5000);
  bus.emit('settings:save', next);
  return got.then((s) => s ?? next);
}

function numberIn(row: Extract<Row, { kind: 'number' }>, value: unknown): number | null {
  if (value === null || value === '' || value === undefined) {
    if (row.blank) return null;
    throw new Said(`${row.label} needs a number.`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Said(`“${String(value)}” isn’t a number.`);
  return Math.min(row.max, Math.max(row.min, n));
}

/** One setting changed on a page, as the Settings window would change it. */
export async function setOn(s: Settings, page: string, key: string, value: unknown, wait: (ms: number) => Promise<Settings | undefined>): Promise<Settings> {
  const row = (await pageOf(s, page)).rows.find((r) => 'key' in r && r.key === key);
  if (!row || !('key' in row)) throw new Said(`No setting called “${key}” here.`);
  if (row.kind === 'choice' && !row.options.some(([v]) => v === value)) throw new Said(`“${String(value)}” isn’t one of: ${row.options.map(([, l]) => l).join(', ')}.`);
  const next = structuredClone(s);

  if (page.startsWith('engine:')) {
    const e = next.engines.find((x) => x.id === page.slice(7))!;
    const text = String(value ?? '').trim();
    if (key === 'key') {
      if (!text) throw new Said('Paste the key.');
      const b = office()?.engines;
      if (!b) throw new Said('Only with the desktop app running.');
      await b.setKey(e.id, text);
      return s;
    }
    if (key === 'name') e.name = text || e.name;
    else if (key === 'command') e.command = text || e.runner || 'claude';
    else if (key === 'auth') e.auth = value as 'plan' | 'key';
    else if (key === 'ownLogin') e.ownLogin = value ? true : undefined;
    else if (key === 'env') e.env = parseEnv(text);
    else if (key === 'models') e.models = parseModels(text);
    else if (key === 'baseUrl') e.provider!.baseUrl = text;
    else if (key === 'local') e.provider!.local = value ? true : undefined;
    else if (key.startsWith('tier.')) {
      const tiers = (e.tiers ??= { main: '' });
      tiers[key.slice(5) as 'main' | 'light' | 'large'] = String(value ?? '');
      applyTiers(e, knownOf(e));
    } else if (key.startsWith('price:')) {
      const [, id, field] = /^price:(.+):(in|cached|out)$/.exec(key) ?? [];
      const m = e.models.find((x) => x.id === id);
      if (!m) throw new Said('That model isn’t picked any more.');
      const n = numberIn(row as Extract<Row, { kind: 'number' }>, value);
      const p: Partial<ModelPrice> = { ...m.price, [field]: n ?? undefined };
      if (Object.values(p).every((v) => v === undefined)) delete m.price;
      else m.price = p as ModelPrice;
    }
    return save(next, wait);
  }

  if (key === 'theme') {
    bus.emit('theme', value as TermTheme);
    return s;
  }
  if (row.kind === 'number') {
    const n = numberIn(row, value);
    if (key === 'contextCap') next.contextCap = Math.round(n ?? 0) * 1000;
    else if (key.startsWith('spendCap.')) next.spendCap = { ...(next.spendCap ?? { day: 0, month: 0 }), [key.slice(9)]: n ?? 0 };
    else if (key.startsWith('keepWarm.')) next.keepWarm = { ...(next.keepWarm ?? { on: false, minutes: 55, hours: 12 }), [key.slice(9)]: Math.round(n ?? 0) };
    else (next as unknown as Record<string, unknown>)[key] = Math.round(n ?? 0);
  } else if (key === 'projectsRoot') {
    const text = String(value ?? '').trim();
    if (!text) throw new Said('Say which folder.');
    next.projectsRoot = text;
  } else if (key === 'defaultEngine') {
    next.defaultEngine = String(value);
    next.defaultModel = '';
  } else if (key === 'plan') {
    next.plan = value as Plan;
    if (next.pace !== 'custom') Object.assign(next, knobsFor(next.plan, next.pace as Style));
  } else if (key === 'pace') {
    if (value !== 'custom') Object.assign(next, knobsFor(next.plan, value as Style), { pace: value });
  } else if (key === 'keepWarm.on') next.keepWarm = { ...(next.keepWarm ?? { minutes: 55, hours: 12 }), on: !!value };
  else (next as unknown as Record<string, unknown>)[key] = value;
  // a knob of the style changed by hand: the style is 'custom' unless it still matches one
  if (!['plan', 'pace', 'projectsRoot', 'defaultEngine', 'defaultModel', 'approvals', 'pitches', 'onClose', 'startAtLogin'].includes(key) && !key.startsWith('spendCap') && !key.startsWith('keepWarm')) next.pace = paceOf(next);
  return save(next, wait);
}

/** What an action did: a line to show, and the page to show next. */
export interface Acted { ok: boolean; text: string; page?: string; settings?: Settings; signIn?: string }

/** Claude Code asked for its models again, for these engines, and what's new kept. */
async function refreshModels(s: Settings, engines: EngineConfig[], wait: (ms: number) => Promise<Settings | undefined>): Promise<Acted> {
  const r = await claudeModels(engines);
  const next = withModels(s, r.models);
  return { ok: !!r.models.size, text: refreshedText(r), settings: next ? await save(next, wait) : s };
}

/** Something done on a page: add an engine, sign in, test, load models, remove, install lgih… */
export async function actOn(s: Settings, page: string, key: string, value: unknown, wait: (ms: number) => Promise<Settings | undefined>): Promise<Acted> {
  const b = office();
  if (page === 'main' && key === 'signin.cancel') return { ok: await cancelSignIn(), text: 'Signing in is cancelled.' };
  if (page === 'main') {
    if (key === 'quick:claude') return refreshModels(s, s.engines, wait);
    if (key.startsWith('quick:')) {
      const runner = key.slice(6) as QuickRunner;
      const got = wait(5000);
      const r = await quickAdd(s, runner);
      forgetEmails();
      if (!r.ok) return { ok: false, text: r.why === 'signin' ? `${r.text} Press s to sign in (a page opens in your browser).` : r.text, signIn: r.why === 'signin' ? key : undefined };
      const names = r.engine.models.filter((m) => m.id).map((m) => m.label);
      return { ok: true, settings: (await got) ?? s, text: `✓ ${QUICK[runner]} ${r.added ? 'is added' : 'is up to date'}: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}. Pick it per person (F2) or per seat (F5).` };
    }
    if (key === 'add') return addEngine(s, String(value ?? ''), wait);
    if (key === 'lgih') {
      if (!b?.terminal) return { ok: false, text: 'Only with the desktop app running.' };
      const c = await b.terminal.install();
      await termStatus(true);
      return { ok: c.installed, text: c.installed ? `✓ lgih is installed: ${c.path}${c.onPath ? '' : `. Add ${c.path.replace(/[\\/][^\\/]+$/, '')} to your PATH, or run it by its full path.`}` : 'It didn’t install.' };
    }
    if (key.startsWith('connect:')) {
      if (!b?.terminal) return { ok: false, text: 'Only with the desktop app running.' };
      const r = await b.terminal.connect(key.slice(8));
      await termStatus(true);
      return { ok: r.ok, text: r.text };
    }
    throw new Said(`Nothing called “${key}” to do here.`);
  }

  if (key === 'signin.cancel') return { ok: await cancelSignIn(), text: 'Signing in is cancelled.' };
  const id = page.slice(7);
  const e = s.engines.find((x) => x.id === id);
  if (!e) throw new Said('That engine isn’t there any more.');
  if (key === 'signin' || key === 'signin.device') {
    if (!b?.engines) return { ok: false, text: 'Only with the desktop app running.' };
    const r = await b.engines.signIn(e, { device: key === 'signin.device' });
    forgetEmails();
    if (!r.ok) return { ok: false, text: r.error === 'cancelled' ? 'Signing in is cancelled.' : `Signing in didn’t finish${r.error ? `: ${r.error}` : ''}. Try again${e.runner === 'codex' && key === 'signin' ? ', or Sign in with a code instead' : ''}.` };
    const email = (await emailsOf(s, true))[e.id];
    return { ok: true, text: `✓ Signed in${typeof email === 'string' ? ` as ${email}` : ''}. Test it to be sure${e.runner ? ', then load its models' : ''}.` };
  }
  if (key === 'test') {
    const r = await b?.settings?.testEngine(e);
    return r ? { ok: r.ok, text: r.ok ? `✓ OK: ${r.text}` : `Failed: ${r.text}` } : { ok: false, text: 'Only with the desktop app running.' };
  }
  if (key === 'load') {
    if (isClaude(e)) return refreshModels(s, [e], wait);
    if (!b?.engines) return { ok: false, text: 'Only with the desktop app running.' };
    const r = await b.engines.models(e);
    if (r.error || !r.models) return { ok: false, text: `Couldn’t list them: ${r.error ?? 'no answer'}`, signIn: /sign|auth|log ?in|credential/i.test(r.error ?? '') && onPlan(e) ? 'signin' : undefined };
    listed.set(e.id, r.models.sort((x, y) => x.id.localeCompare(y.id)));
    // a harness keeps every model it offers, to pick per person and per seat
    let settings: Settings | undefined;
    if (e.runner) {
      const next = structuredClone(s);
      const ne = next.engines.find((x) => x.id === id)!;
      const tiers = ne.tiers ?? { main: '' };
      ne.models = [{ id: '', label: `${HARNESSES[e.runner].name}'s default` }, ...r.models.map((m) => ({ id: m.id, label: m.label || m.id }))];
      ne.tiers = tiers;
      applyTiers(ne, knownOf(ne));
      settings = await save(next, wait);
    }
    return { ok: true, settings, text: `✓ ${r.models.length} models listed: pick the main one (and light and large if you like) below.` };
  }
  if (key === 'default') {
    const next = { ...structuredClone(s), defaultEngine: id, defaultModel: '' };
    return { ok: true, settings: await save(next, wait), text: `✓ New hires work in ${e.name}.` };
  }
  if (key === 'remove') {
    if (id === 'claude-code') throw new Said('Claude Code is built in.');
    const next = structuredClone(s);
    next.engines = next.engines.filter((x) => x.id !== id);
    if (next.defaultEngine === id) next.defaultEngine = DEFAULT_SETTINGS.defaultEngine;
    return { ok: true, settings: await save(next, wait), page: 'main', text: `✓ ${e.name} is removed.` };
  }
  throw new Said(`Nothing called “${key}” to do here.`);
}

/** A new engine of a kind (`account:codex`, `key:gemini`, `preset:openrouter`…), kept and opened; an account signs in straight away. */
async function addEngine(s: Settings, kind: string, wait: (ms: number) => Promise<Settings | undefined>): Promise<Acted> {
  const id = `engine-${Date.now().toString(36)}`;
  const [what, arg] = kind.split(':') as [string, string | undefined];
  let eng: EngineConfig;
  /** Another account's number: the login on this computer is the first. */
  const count = (base: string) => Math.max(1, s.engines.filter((e) => e.name.startsWith(base)).length);
  if (what === 'account' && arg === 'claude') {
    eng = { id, name: `Claude Code (account ${count('Claude Code') + 1})`, command: 'claude', env: {}, ownLogin: true, models: structuredClone(engineIn(s, 'claude-code').models) };
  } else if ((what === 'account' || what === 'key' || what === 'plan') && arg && arg in HARNESSES) {
    const runner = arg as keyof typeof HARNESSES;
    const h = HARNESSES[runner];
    const name = what === 'account' ? `${h.name} (account ${count(h.name) + 1})` : what === 'key' ? `${h.name} (API key)` : h.name;
    eng = { id, name, command: h.command, env: {}, runner, auth: what === 'key' ? 'key' : 'plan', ...(what === 'account' ? { ownLogin: true } : {}), models: [{ id: '', label: 'Main model' }], tiers: { main: '' } };
  } else if (what === 'claude') {
    eng = { id, name: `Claude Code (${s.engines.length + 1})`, command: 'claude', env: { CLAUDE_CONFIG_DIR: '' }, models: [{ id: '', label: 'Default' }] };
  } else if (what === 'preset' && arg) {
    const p = (await presets()).find((x) => x.id === arg);
    if (!p) throw new Said('That provider isn’t offered any more.');
    eng = {
      id,
      name: shortName(p),
      command: 'claude',
      env: {},
      models: [{ id: '', label: 'Main model' }],
      provider: { preset: p.id, name: shortName(p), kind: p.kind, baseUrl: p.baseUrl, ...(p.local ? { local: true } : {}), ...(p.reasoning ? { reasoning: p.reasoning } : {}) },
      tiers: { main: '' },
    };
  } else throw new Said(`Can’t add “${kind}”.`);
  const next = structuredClone(s);
  next.engines.push(eng);
  const settings = await save(next, wait);
  const then =
    what === 'account'
      ? 'Next: Sign in (with the other account), then Test it.'
      : keyed(eng)
        ? 'Next: paste its API key, Load models and pick the main one.'
        : eng.runner
          ? 'Next: Sign in, then Load models.'
          : 'Next: set what it needs below, then Test it.';
  return { ok: true, settings, page: `engine:${id}`, text: `✓ ${eng.name} is added. ${then}` };
}
