// GPT or Gemini in one click: the harness already installed and signed in on
// this computer, on its plan, with every model it offers. Used by the Settings
// window's + buttons and by the terminal's settings panel (src/remote.ts), so
// both add the same engine the same way.
import { bus } from '../bus';
import type { EngineConfig, EngineModel, ModelPrice, Settings } from '../agents/types';

/** Windows or not: Antigravity installs with a different command on each. */
const onWindows = /win/i.test(navigator.platform);
/**
 * Agents in another harness: OpenAI's Codex, and Google's Antigravity (how a
 * personal Google account uses Gemini since June 2026) or Gemini CLI (for a key).
 */
export const HARNESSES = {
  codex: {
    name: 'Codex',
    command: 'codex',
    option: 'Codex (OpenAI: your ChatGPT plan, or an API key)',
    install: 'npm install -g @openai/codex',
    plan: 'your ChatGPT plan',
    key: 'an OpenAI API key (paid by the token, counted against the spending cap)',
    keyUrl: 'https://platform.openai.com/api-keys',
    signIn: 'Sign in runs Codex’s own login: your browser opens a ChatGPT page. Once signed in, its usage windows are paced like your Claude plan’s.',
    hint: 'GPT works in OpenAI’s own agent, Codex, with its own tools and instructions, so it works the way it was trained to. Codex agents join teams with everyone else.',
  },
  antigravity: {
    name: 'Antigravity',
    command: 'agy',
    option: 'Antigravity (Google: your Google account, or a Gemini API key)',
    install: onWindows ? 'in PowerShell: irm https://antigravity.google/cli/install.ps1 | iex' : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    plan: 'your Google account, free or on a Google AI plan',
    key: 'a Gemini API key (paid by the token, counted against the spending cap)',
    keyUrl: 'https://aistudio.google.com/apikey',
    signIn: 'Sign in runs Antigravity’s own login: your browser opens a Google page. Once signed in, its quota (weekly on Google AI Plus and up) is paced like your Claude plan’s.',
    hint: 'Gemini works in Google’s own agent, Antigravity CLI, with its own tools, and the office’s instructions go in its system prompt. Antigravity agents join teams with everyone else.',
  },
  gemini: {
    name: 'Gemini CLI',
    command: 'gemini',
    option: 'Gemini CLI (Google: a Gemini API key, or a work account)',
    install: 'npm install -g @google/gemini-cli',
    plan: 'a Google work account with Gemini Code Assist Standard or Enterprise (personal accounts use Antigravity now)',
    key: 'a Gemini API key (paid by the token, counted against the spending cap)',
    keyUrl: 'https://aistudio.google.com/apikey',
    signIn: 'Sign in runs Gemini CLI’s own login: your browser opens a Google page. Google no longer lets personal accounts sign in here: on one, add Antigravity instead.',
    hint: 'Gemini works in Google’s older agent, Gemini CLI, with its own tools and instructions. On a personal Google account, add Antigravity instead.',
  },
} as const;

/**
 * An engine on one line: its name, whose plan or key (and the email it's
 * signed in with, when known: null is not signed in), how many models.
 */
export function engineLine(eng: EngineConfig, email?: Account) {
  const on = eng.provider ? (eng.provider.local ? 'this computer' : `${eng.provider.name}, an API key`)
    : eng.runner ? (eng.auth === 'key' ? 'an API key' : eng.runner === 'codex' ? 'your ChatGPT plan' : 'your Google account')
    : eng.env?.CLAUDE_CONFIG_DIR || eng.ownLogin ? 'another Claude account' : 'your Claude plan';
  const who = typeof email === 'string' ? ` (${email})` : email === true ? ' (signed in)' : email === null && !keyedOrLocal(eng) ? ' (not signed in)' : '';
  const n = eng.models.filter((m) => m.id).length;
  return `${eng.name} · ${on}${who}${n ? ` · ${n} model${n === 1 ? '' : 's'}` : ''}`;
}
const keyedOrLocal = (e: EngineConfig) => !!e.provider || e.auth === 'key';

/** The email an engine is signed in with; true: signed in, email unknown; null: not signed in. */
export type Account = string | true | null;
/** An account said in a few words, after a login's name: ` (you@…)`, ` (signed in)`, ` (not signed in)`. */
export const accountText = (a: Account | undefined) => (typeof a === 'string' ? ` (${a})` : a === true ? ' (signed in)' : a === null ? ' (not signed in)' : '');

/**
 * The account behind each of an engine's two logins: the one on this computer,
 * and its own (another account), whichever it uses now. Asked once for both.
 */
export async function loginAccounts(eng: EngineConfig): Promise<{ here: Account | undefined; own: Account | undefined }> {
  const here = { ...eng, id: `${eng.id}#here`, ownLogin: undefined };
  const own = { ...eng, ownLogin: true };
  const got = await accountsOf([here, own]);
  return { here: got[here.id], own: got[own.id] };
}
/** The email each engine is signed in with, by id, as the app reads it (electron/accounts.mjs); {} outside the app. */
export async function accountsOf(engines: EngineConfig[]): Promise<Record<string, Account>> {
  const b = (window as { office?: { engines?: { accounts?(e: EngineConfig[]): Promise<Record<string, Account>> } } }).office?.engines;
  return (await b?.accounts?.(engines).catch(() => ({}))) ?? {};
}

export type QuickRunner = 'codex' | 'antigravity';
export const QUICK: Record<QuickRunner, string> = { codex: 'GPT (Codex)', antigravity: 'Gemini (Antigravity)' };

/** A model a harness lists, with what it said about it. */
export interface Listed { id: string; label: string; context?: number; maxOut?: number; price?: ModelPrice }
type Engines = {
  models(e: EngineConfig, key?: string): Promise<{ models?: Listed[]; error?: string }>;
  signIn(e: EngineConfig, opts?: { device?: boolean }): Promise<{ ok: boolean; error?: string }>;
};
const bridge = () => (window as { office?: { engines?: Engines } }).office?.engines;

export type QuickResult =
  | { ok: true; engine: EngineConfig; added: boolean; listed: Listed[] }
  | { ok: false; why: 'app' | 'missing' | 'signin' | 'other'; text: string };

/** The one engine on this harness's plan (the login on this computer) in `engines`, or a new one for it. */
function planEngine(engines: EngineConfig[], runner: QuickRunner): { eng: EngineConfig; had: boolean } {
  const had = engines.find((e) => e.runner === runner && (e.auth ?? 'plan') === 'plan' && !e.ownLogin);
  const h = HARNESSES[runner];
  return { had: !!had, eng: had ? structuredClone(had) : { id: `${runner}-${Date.now().toString(36)}`, name: h.name, command: h.command, env: {}, runner, auth: 'plan', models: [{ id: '', label: 'Main model' }], tiers: { main: '' } } };
}

/**
 * Asks the harness for its models and keeps the engine with all of them at
 * once (saved into `live`, the settings as they are now). Already there: its
 * models are brought up to date. `engines` is where to look for it (the
 * Settings window passes what it's editing).
 */
export async function quickAdd(live: Settings, runner: QuickRunner, engines: EngineConfig[] = live.engines): Promise<QuickResult> {
  const b = bridge();
  const h = HARNESSES[runner];
  if (!b) return { ok: false, why: 'app', text: 'Only in the desktop app.' };
  const { eng, had } = planEngine(engines, runner);
  const r = await b.models(eng).catch((e: Error) => ({ error: e.message, models: undefined }));
  if (r.error || !r.models?.length) {
    const why = r.error ?? 'it listed no models';
    if (/ENOENT|not found|installed/i.test(why)) return { ok: false, why: 'missing', text: `${h.name} isn't installed on this computer. Install it (${h.install}), then try again.` };
    if (/sign|auth|log ?in|credential/i.test(why)) return { ok: false, why: 'signin', text: `${h.name} isn't signed in.` };
    return { ok: false, why: 'other', text: `${h.name} didn't answer: ${why}` };
  }
  // every model it offers, to pick per person or per seat; '' keeps its own default
  eng.models = [{ id: '', label: `${h.name}'s default` }, ...r.models.map((m) => ({ id: m.id, label: m.label || m.id }))];
  eng.tiers = { main: eng.tiers?.main ?? '' };
  const saved = structuredClone(live);
  const at = saved.engines.findIndex((e) => e.id === eng.id);
  if (at >= 0) saved.engines[at] = structuredClone(eng);
  else saved.engines.push(structuredClone(eng));
  bus.emit('settings:save', saved);
  return { ok: true, engine: eng, added: !had, listed: r.models };
}

/** An engine that runs Claude itself: Claude Code, on this computer's login or another account (not another provider or harness). */
export const isClaude = (e: EngineConfig) => !e.runner && !e.provider;

/** What asking came to: the models each engine has now, the ones that weren't there before, and what went wrong. */
export interface Refreshed { models: Map<string, EngineModel[]>; added: string[]; error?: string }

/** Asks Claude Code (each account's, or the one engine given) which models it offers. Costs no tokens. Nothing is saved. */
export async function claudeModels(engines: EngineConfig[]): Promise<Refreshed> {
  const b = bridge();
  const out: Refreshed = { models: new Map(), added: [] };
  if (!b) return { ...out, error: 'Only in the desktop app.' };
  await Promise.all(
    engines.filter(isClaude).map(async (e) => {
      const r = await b.models(e).catch((x: Error) => ({ error: x.message, models: undefined }));
      if (!r.models?.length) return void (out.error ??= `${e.name}: ${r.error ?? 'it listed no models'}`);
      const had = new Set(e.models.map((m) => m.id));
      for (const m of r.models) if (!had.has(m.id) && !out.added.includes(m.label)) out.added.push(m.label);
      out.models.set(e.id, [e.models.find((m) => !m.id) ?? { id: '', label: 'Claude Code default' }, ...r.models.map((m) => ({ id: m.id, label: m.label }))]);
    }),
  );
  return out;
}

/** The settings with those models in; null when nothing changes. */
export function withModels(s: Settings, models: Refreshed['models']): Settings | null {
  const next = structuredClone(s);
  for (const e of next.engines) if (isClaude(e)) e.models = models.get(e.id) ?? e.models;
  return JSON.stringify(next.engines) === JSON.stringify(s.engines) ? null : next;
}

/** What a refresh came to, in a line. */
export function refreshedText(r: Refreshed) {
  if (!r.models.size) return `Couldn’t list Claude’s models: ${r.error ?? 'no answer'}`;
  const newest = r.added.length ? `new: ${r.added.join(', ')}` : 'nothing new';
  return `✓ Claude’s models are up to date, ${newest}.${r.error ? ` (${r.error})` : ''}`;
}

/** Runs the harness's own login (a browser page opens; `device`: Codex's code instead): { ok, error }. */
export async function quickSignIn(engines: EngineConfig[], runner: QuickRunner, device = false): Promise<{ ok: boolean; error?: string }> {
  const b = bridge();
  if (!b) return { ok: false, error: 'Only in the desktop app.' };
  return (await b.signIn(planEngine(engines, runner).eng, { device }).catch((e: Error) => ({ ok: false, error: e.message }))) ?? { ok: false };
}

type SignInBridge = { onSignInLine?(cb: (id: string, line: string) => void): void; cancelSignIn?(): Promise<boolean> };
const signInBridge = () => (window as { office?: { engines?: SignInBridge } }).office?.engines;
const lineListeners = new Set<(id: string, line: string) => void>();
let listening = false;
/** What a sign-in prints as it goes (the page to open, a code to type), for as long as `cb` is kept: returns how to stop. */
export function onSignInLine(cb: (id: string, line: string) => void): () => void {
  if (!listening) {
    signInBridge()?.onSignInLine?.((id, line) => lineListeners.forEach((l) => l(id, line)));
    listening = true;
  }
  lineListeners.add(cb);
  return () => lineListeners.delete(cb);
}
/** Stop a sign-in that's waiting for the browser. */
export const cancelSignIn = () => signInBridge()?.cancelSignIn?.() ?? Promise.resolve(false);

/**
 * A harness's or provider's engine keeps the models picked for each role
 * (main, light, large: Claude's Sonnet, Haiku and Opus), carrying what's known
 * about each; a harness keeps its other models too, to pick per person. Every
 * listed price is kept, for a model the harness picks by itself.
 */
export function applyTiers(eng: EngineConfig, known: Map<string, Listed>) {
  const tiers = (eng.tiers ??= { main: '' });
  const ids = [...new Set([tiers.main, tiers.light, tiers.large].filter((x): x is string => !!x))];
  const models: EngineModel[] = [{ id: '', label: tiers.main ? `Main (${known.get(tiers.main)?.label ?? tiers.main})` : 'Main model' }];
  for (const id of ids) {
    const k = known.get(id) ?? eng.models.find((m) => m.id === id);
    models.push({ id, label: k?.label ?? id, ...(k?.price ? { price: k.price } : {}), ...(k?.maxOut ? { maxOut: k.maxOut } : {}) });
  }
  if (eng.runner) models.push(...eng.models.filter((m) => m.id && !ids.includes(m.id)));
  eng.models = models;
  const prices = Object.fromEntries([...known.values()].filter((m) => m.price).map((m) => [m.id, m.price!]));
  if (Object.keys(prices).length) eng.prices = { ...eng.prices, ...prices };
}
