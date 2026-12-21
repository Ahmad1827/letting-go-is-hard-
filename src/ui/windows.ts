import { bus } from '../bus';
import { savedTheme, THEME_LABEL, THEMES, type TermTheme } from './pixels';
import { DEFAULT_SETTINGS, engineIn, modelLabel } from '../agents/crew';
import type { EngineConfig, EngineModel, ModelPrice, Phase, ProviderConfig, Settings, Team } from '../agents/types';
import { hintFor, knobsFor, paceOf, PLANS, STYLES, type Effort, type Plan, type Style } from '../agents/pace';
import { OWNER } from '../owner';
import { byId, el } from './dom';
import { DOT, labelOf, termButton, type AgentView } from './hud';
import { briefForm, handoffBridge } from './paste';

/**
 * The bigger windows: Settings (AI engines and how agents behave) and the
 * Work Board in the owner's office.
 */

/** A provider preset, as electron/gateway/providers.mjs offers them. */
interface Preset { id: string; name: string; kind: ProviderConfig['kind']; baseUrl: string; keyUrl?: string; local?: boolean; reasoning?: ProviderConfig['reasoning']; hint: string; /** false: kept for engines set up on it, not offered for new ones */ offered?: boolean }
/** A model a provider lists, with what it said about it. */
interface Listed { id: string; label: string; context?: number; maxOut?: number; price?: ModelPrice }
interface KeyInfo { set: boolean; ends: string; weak: boolean }
type Bridge = {
  settings?: { testEngine(e: EngineConfig): Promise<{ ok: boolean; text: string }> };
  engines?: {
    presets(): Promise<Preset[]>;
    models(e: EngineConfig, key?: string): Promise<{ models?: Listed[]; error?: string }>;
    setKey(id: string, key: string): Promise<KeyInfo>;
    keyInfo(ids: string[]): Promise<Record<string, KeyInfo>>;
    signIn(e: EngineConfig): Promise<{ ok: boolean }>;
  };
  terminal?: {
    status(): Promise<{ cli: CliStatus; tools: Record<string, boolean | null> }>;
    install(): Promise<CliStatus>;
    connect(id: string): Promise<{ ok: boolean; text: string }>;
  };
};
interface CliStatus { installed: boolean; path: string; onPath: boolean; version: string | null }
const office = () => (window as { office?: Bridge }).office;
/** Windows or not: Antigravity installs with a different command on each. */
const onWindows = /win/i.test(navigator.platform);
/**
 * Agents in another harness: OpenAI's Codex, and Google's Antigravity (how a
 * personal Google account uses Gemini since June 2026) or Gemini CLI (for a key).
 */
const HARNESSES = {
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

/** "Ollama (this computer)" is Ollama; "Other (OpenAI-compatible)" is OpenAI-compatible. */
const shortName = (p: Preset) => (p.id === 'custom' ? 'OpenAI-compatible' : p.name.replace(/ \(.*\)$/, ''));
/** The presets, asked for once. */
let presetsAsked: Promise<Preset[]> | null = null;
const presets = () => (presetsAsked ??= office()?.engines?.presets().catch(() => []) ?? Promise.resolve([]));

let settings: Settings = DEFAULT_SETTINGS;
let agents: AgentView[] = [];
let teams: Team[] = [];

function popup(id: string) {
  const pop = byId(id);
  const show = () => {
    for (const other of document.querySelectorAll<HTMLElement>('.popup')) if (other !== pop) other.hidden = true;
    pop.hidden = false;
  };
  byId(`${id}-close`).onclick = () => (pop.hidden = true);
  return { pop, body: byId(`${id}-body`), show, hide: () => (pop.hidden = true) };
}

// ------------------------------------------------------------------ Settings

const envText = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
const parseEnv = (text: string) =>
  Object.fromEntries(text.split('\n').map((l) => l.trim()).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const modelsText = (models: EngineConfig['models']) => models.map((m) => (m.id ? `${m.id} | ${m.label}` : `| ${m.label}`)).join('\n');
const parseModels = (text: string) => {
  const list = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [id, label] = l.includes('|') ? l.split('|').map((x) => x.trim()) : [l, l];
    return { id, label: label || id || 'Default' };
  });
  return list.some((m) => !m.id) ? list : [{ id: '', label: 'Default' }, ...list];
};

function initSettings() {
  const w = popup('settings-pop');

  const open = () => {
    const draft: Settings = structuredClone(settings);
    const form = el('form', 'settings-form');

    // projects folder
    const root = el('input');
    root.value = draft.projectsRoot;

    // engines
    const engineBox = el('div', 'engines');
    /** Keys typed in this window, saved with the settings (never shown again once saved). */
    const typedKeys = new Map<string, string>();
    /** What's known about each engine's saved key. */
    let keyInfo: Record<string, KeyInfo> = {};
    /** Each provider engine's model list, once loaded. */
    const listed = new Map<string, Listed[]>();
    let presetList: Preset[] = [];

    /**
     * Which login a plan engine uses: the one already on this computer, or one of
     * its own the app keeps for it (another account), each paced on its own; and
     * Sign in, for whichever it is.
     */
    const loginChoice = (eng: EngineConfig, what: { here: string; own: string; signIn: string }) => {
      const parts: HTMLElement[] = [];
      const radios = el('div', 'radios');
      for (const [own, label] of [[false, what.here], [true, what.own]] as const) {
        const l = el('label', 'check');
        const r = el('input');
        r.type = 'radio';
        r.name = `login-${eng.id}`;
        r.checked = !!eng.ownLogin === own;
        r.onchange = () => {
          eng.ownLogin = own || undefined;
          renderEngines();
        };
        l.append(r, label);
        radios.append(l);
      }
      parts.push(el('label', undefined, 'Login'), radios);
      const signed = el('span', 'hint');
      const signIn = el('button', undefined, 'Sign in');
      signIn.type = 'button';
      signIn.onclick = async () => {
        const b = office()?.engines;
        if (!b) return void (signed.textContent = 'Only in the desktop app.');
        signed.textContent = 'Your browser opens: approve it there...';
        await b.signIn(eng);
        signed.textContent = 'Done. Test checks it worked.';
      };
      const row = el('div', 'buttons');
      row.append(signIn, signed);
      parts.push(row, el('p', 'hint', `${what.signIn}${eng.ownLogin ? ' Its own login is kept by the app for this engine only: sign in there with the other account. Its usage is watched and paced on its own.' : ''}`));
      return parts;
    };

    /** A Claude Code command line: the built-in one, or another account or binary. */
    const claudeEngine = (eng: EngineConfig, i: number) => {
      const box = el('fieldset', 'engine');
      const builtIn = eng.id === 'claude-code';
      box.append(el('legend', undefined, builtIn ? `${eng.name} (built in)` : eng.name));
      const name = el('input');
      name.value = eng.name;
      name.oninput = () => (eng.name = name.value);
      const cmd = el('input');
      cmd.value = eng.command;
      cmd.oninput = () => (eng.command = cmd.value);
      const env = el('textarea');
      env.rows = 2;
      env.value = envText(eng.env);
      env.placeholder = 'KEY=value, one per line';
      env.oninput = () => (eng.env = parseEnv(env.value));
      const models = el('textarea');
      models.rows = 3;
      models.value = modelsText(eng.models);
      models.placeholder = 'model-id | Label, one per line';
      models.oninput = () => (eng.models = parseModels(models.value));
      box.append(el('label', undefined, 'Name'), name, el('label', undefined, 'Command'), cmd);
      // another engine may be another Claude account: on a login of its own the app keeps, or a Claude Code folder typed in below
      if (!builtIn)
        box.append(
          ...loginChoice(eng, {
            here: 'the Claude login on this computer (or the Claude Code folder set below as CLAUDE_CONFIG_DIR)',
            own: 'its own login: another Claude account',
            signIn: 'Sign in runs Claude Code’s own login: your browser opens a Claude page.',
          }),
        );
      box.append(el('label', undefined, 'Environment'), env, el('label', undefined, 'Models'), models, buttonsFor(eng, i, !builtIn));
      return box;
    };

    /** Test and (unless built in) Remove. */
    const buttonsFor = (eng: EngineConfig, i: number, removable: boolean) => {
      const result = el('span', 'hint');
      const test = el('button', undefined, 'Test');
      test.type = 'button';
      test.onclick = async () => {
        result.textContent = 'Testing...';
        // a key typed but not saved yet is saved first, so the test uses it
        const typed = typedKeys.get(eng.id);
        if (typed && office()?.engines) {
          keyInfo[eng.id] = await office()!.engines!.setKey(eng.id, typed);
          typedKeys.delete(eng.id);
        }
        const r = await office()?.settings?.testEngine(eng);
        result.textContent = r ? (r.ok ? `OK: ${r.text}` : `Failed: ${r.text}`) : 'Only in the desktop app.';
        result.className = r?.ok ? 'hint ok' : 'hint error';
      };
      const row = el('div', 'buttons');
      row.append(test);
      if (removable) {
        const remove = el('button', undefined, 'Remove');
        remove.type = 'button';
        remove.onclick = () => {
          draft.engines.splice(i, 1);
          if (draft.defaultEngine === eng.id) draft.defaultEngine = 'claude-code';
          renderEngines();
          renderDefaults();
        };
        row.append(remove);
      }
      row.append(result);
      return row;
    };

    /**
     * An engine on another provider: its key, its models (light, main, large,
     * standing in for Claude's Haiku, Sonnet and Opus) and what they cost.
     */
    const providerEngine = (eng: EngineConfig, i: number) => {
      const box = el('fieldset', 'engine');
      const harness = eng.runner ? HARNESSES[eng.runner] : null;
      const preset = eng.provider ? presetList.find((p) => p.id === eng.provider!.preset) : null;
      const kind = harness?.name ?? eng.provider!.name;
      box.append(el('legend', undefined, eng.name === kind ? eng.name : `${eng.name} (${kind})`));
      if (preset) box.append(el('p', 'hint', preset.hint));
      if (harness) box.append(el('p', 'hint', harness.hint));
      const name = el('input');
      name.value = eng.name;
      name.oninput = () => (eng.name = name.value);
      box.append(el('label', undefined, 'Name'), name);
      // keyed: paid by the token (a provider's key, or a harness on its API key); else its plan, or free
      const keyed = eng.runner ? eng.auth === 'key' : !eng.provider!.local;

      if (harness && eng.runner) {
        const cmd = el('input');
        cmd.value = eng.command;
        cmd.oninput = () => (eng.command = cmd.value.trim() || eng.runner!);
        box.append(el('label', undefined, `Command (install with: ${harness.install})`), cmd);
        const runs = el('div', 'radios');
        for (const [auth, label] of [['plan', harness.plan], ['key', harness.key]] as const) {
          const l = el('label', 'check');
          const r = el('input');
          r.type = 'radio';
          r.name = `auth-${eng.id}`;
          r.checked = (eng.auth ?? 'plan') === auth;
          r.onchange = () => {
            eng.auth = auth;
            renderEngines();
          };
          l.append(r, label);
          runs.append(l);
        }
        box.append(el('label', undefined, 'Runs on'), runs);
        if (!keyed) box.append(...loginChoice(eng, { here: `the ${harness.name} login on this computer`, own: `its own login: another account`, signIn: harness.signIn }));
      }

      const provider = eng.provider;
      if (provider) {
        const url = el('input');
        url.value = provider.baseUrl;
        url.placeholder = 'https://.../v1';
        url.oninput = () => (provider.baseUrl = url.value.trim());
        box.append(el('label', undefined, 'Address of the API'), url);
        if (provider.preset === 'custom') {
          const local = el('input');
          local.type = 'checkbox';
          local.checked = !!provider.local;
          local.onchange = () => {
            provider.local = local.checked;
            renderEngines();
          };
          const l = el('label', 'check');
          l.append(local, 'Runs on this computer: it costs nothing and needs no key');
          box.append(l);
        }
      }

      if (keyed) {
        const key = el('input');
        key.type = 'password';
        key.autocomplete = 'off';
        const info = keyInfo[eng.id];
        key.placeholder = typedKeys.has(eng.id) ? 'typed, saved with the settings' : info?.set ? `saved (ends ${info.ends}); type a new one to replace it` : 'paste your API key';
        key.value = typedKeys.get(eng.id) ?? '';
        key.oninput = () => typedKeys.set(eng.id, key.value.trim());
        const label = el('label', undefined, 'API key ');
        const keyUrl = preset?.keyUrl ?? harness?.keyUrl;
        if (keyUrl) {
          const get = el('a', undefined, '(get one)');
          get.href = keyUrl;
          get.target = '_blank';
          label.append(get);
        }
        box.append(label, key);
        if (info?.weak) box.append(el('p', 'hint error', 'This computer has no keychain the app can use, so the key is only obscured on disk, not encrypted.'));
      }

      // the models: loaded from the provider, then one picked for each role
      const status = el('span', 'hint');
      const load = el('button', undefined, listed.has(eng.id) ? 'Reload models' : 'Load models');
      load.type = 'button';
      load.onclick = async () => {
        const b = office()?.engines;
        if (!b) return void (status.textContent = 'Only in the desktop app.');
        status.textContent = 'Asking for its models...';
        const r = await b.models(eng, typedKeys.get(eng.id));
        if (r.error || !r.models) {
          status.textContent = `Couldn't list them: ${r.error ?? 'no answer'}`;
          status.className = 'hint error';
          return;
        }
        listed.set(eng.id, r.models.sort((a, b) => a.id.localeCompare(b.id)));
        renderEngines();
      };
      const loadRow = el('div', 'buttons');
      loadRow.append(load, status);
      box.append(el('label', undefined, 'Models'), loadRow);

      const known = new Map<string, Listed>();
      for (const m of eng.models) if (m.id) known.set(m.id, m);
      for (const m of listed.get(eng.id) ?? []) known.set(m.id, { ...m, price: known.get(m.id)?.price ?? m.price });
      const tiers = (eng.tiers ??= { main: '' });
      /** Keep the engine's models to the ones picked, carrying what's known about each. */
      const sync = () => {
        const ids = [...new Set([tiers.main, tiers.light, tiers.large].filter((x): x is string => !!x))];
        const models: EngineModel[] = [{ id: '', label: tiers.main ? `Main (${known.get(tiers.main)?.label ?? tiers.main})` : 'Main model' }];
        for (const id of ids) {
          const k = known.get(id) ?? eng.models.find((m) => m.id === id);
          models.push({ id, label: k?.label ?? id, ...(k?.price ? { price: k.price } : {}), ...(k?.maxOut ? { maxOut: k.maxOut } : {}) });
        }
        // Codex's and Antigravity's other models stay pickable per person and per seat (a provider keeps to the ones picked)
        if (eng.runner) models.push(...eng.models.filter((m) => m.id && !ids.includes(m.id)));
        eng.models = models;
        // every listed model's price: a harness may pick a model by itself (Gemini's "auto"), and that's still counted
        const prices = Object.fromEntries([...known.values()].filter((m) => m.price).map((m) => [m.id, m.price!]));
        if (Object.keys(prices).length) eng.prices = { ...eng.prices, ...prices };
      };
      const pick = (role: 'main' | 'light' | 'large', title: string, hint: string) => {
        const sel = el('select');
        if (role !== 'main') sel.append(Object.assign(el('option', undefined, '(the main model)'), { value: '' }));
        else if (!tiers.main) sel.append(Object.assign(el('option', undefined, known.size ? '(pick one)' : '(load the models first)'), { value: '' }));
        for (const m of known.values()) {
          const cost = m.price ? ` · $${m.price.in}/$${m.price.out}` : '';
          sel.append(Object.assign(el('option', undefined, `${m.label === m.id ? m.id : `${m.label} (${m.id})`}${cost}`), { value: m.id }));
        }
        sel.value = tiers[role] ?? '';
        sel.onchange = () => {
          tiers[role] = sel.value;
          sync();
          renderEngines();
          renderDefaults();
        };
        const l = el('label', 'check');
        l.append(el('b', undefined, title), sel, el('span', 'hint', hint));
        return l;
      };
      box.append(
        pick('main', 'Main ', ' does the work (Claude’s Sonnet).'),
        pick('light', 'Light ', eng.runner ? ' small jobs and looking for ideas (Claude’s Haiku).' : ' small jobs, looking for ideas, Claude Code’s own chores (Claude’s Haiku).'),
        pick('large', 'Large ', ' large jobs when Settings → Pace matches the model to the job (Claude’s Opus).'),
      );

      // prices, for the spending count and cap
      const picked = eng.models.filter((m) => m.id);
      if (picked.length && keyed) {
        const table = el('table', 'usage-table');
        const head = el('tr');
        head.append(el('th', undefined, 'Price per million tokens'), el('th', undefined, 'input'), el('th', undefined, 'cached'), el('th', undefined, 'output'));
        table.append(head);
        // says which models still have no price, as prices are typed
        const priceNote = el('p', 'hint');
        const showPriceNote = () => {
          const missing = picked.filter((m) => !Number.isFinite(m.price?.in) || !Number.isFinite(m.price?.out));
          priceNote.className = missing.length ? 'hint error' : 'hint';
          priceNote.textContent = missing.length
            ? `No price for ${missing.map((m) => m.id).join(', ')}: what it spends isn't counted, so the spending cap can't hold it back. Prices are on the provider's pricing page.`
            : eng.provider?.preset === 'openrouter'
              ? 'OpenRouter says what each call really cost; these prices are only used if it doesn’t.'
              : 'Filled in from OpenRouter’s public price list where it has them; check them against the provider’s pricing page.';
        };
        for (const m of picked) {
          const tr = el('tr');
          const cell = (field: keyof ModelPrice) => {
            const td = el('td');
            const n = el('input');
            n.type = 'number';
            n.min = '0';
            n.step = 'any';
            n.style.width = '6em';
            n.value = m.price?.[field] !== undefined ? String(m.price[field]) : '';
            n.placeholder = field === 'cached' ? 'as input' : '$';
            n.oninput = () => {
              // a half-filled price is kept as typed; the gateway only uses one with both input and output
              const p: Partial<ModelPrice> = { ...m.price, [field]: n.value === '' ? undefined : Math.max(0, Number(n.value)) };
              if (Object.values(p).every((v) => v === undefined)) delete m.price;
              else m.price = p as ModelPrice;
              showPriceNote();
            };
            td.append(n);
            return td;
          };
          tr.append(el('td', undefined, m.id), cell('in'), cell('cached'), cell('out'));
          table.append(tr);
        }
        box.append(table, priceNote);
        showPriceNote();
      }
      if (eng.provider) box.append(el('p', 'hint', 'Works with every tool Claude Code has. Web search goes through OpenRouter’s own search; other providers have none.'));
      box.append(buttonsFor(eng, i, true));
      return box;
    };

    /** Engines whose details are open, kept open as the list is drawn again. */
    const openEngines = new Set<string>();
    /** An engine in a line: its name, what it runs on and how many models; the details a click away. */
    const engineLine = (eng: EngineConfig) => {
      const on = eng.provider ? (eng.provider.local ? 'this computer' : `${eng.provider.name}, an API key`)
        : eng.runner ? (eng.auth === 'key' ? 'an API key' : eng.runner === 'codex' ? 'your ChatGPT plan' : 'your Google account')
        : eng.env?.CLAUDE_CONFIG_DIR || eng.ownLogin ? 'another Claude account' : 'your Claude plan';
      const n = eng.models.filter((m) => m.id).length;
      return `${eng.name} · ${on}${n ? ` · ${n} model${n === 1 ? '' : 's'}` : ''}`;
    };
    const renderEngines = () => {
      engineBox.replaceChildren(
        ...draft.engines.map((eng, i) => {
          const card = eng.provider || eng.runner ? providerEngine(eng, i) : claudeEngine(eng, i);
          const d = el('details', 'engine-line');
          d.open = openEngines.has(eng.id);
          d.ontoggle = () => (d.open ? openEngines.add(eng.id) : openEngines.delete(eng.id));
          d.append(el('summary', undefined, engineLine(eng)), card);
          return d;
        }),
      );
    };
    // what's known about saved keys, and the presets, come from the app
    void office()
      ?.engines?.keyInfo(draft.engines.map((e) => e.id))
      .then((info) => {
        keyInfo = info;
        if (engineBox.isConnected) renderEngines();
      });

    const kind = el('select');
    for (const [id, h] of Object.entries(HARNESSES)) kind.append(Object.assign(el('option', undefined, h.option), { value: `runner:${id}` }));
    kind.append(Object.assign(el('option', undefined, 'Claude Code (another account or command)'), { value: '' }));
    const add = el('button', undefined, 'Add engine');
    add.type = 'button';
    void presets().then((list) => {
      presetList = list;
      for (const p of list) if (p.offered !== false) kind.append(Object.assign(el('option', undefined, `${p.name} (through Claude Code)`), { value: p.id }));
      if (engineBox.isConnected) renderEngines();
    });
    add.onclick = () => {
      const id = `engine-${Date.now().toString(36)}`;
      const p = presetList.find((x) => x.id === kind.value);
      const runner = kind.value.startsWith('runner:') ? (kind.value.slice(7) as keyof typeof HARNESSES) : null;
      if (runner) {
        // on the plan by default: the login that's already there costs nothing extra
        draft.engines.push({ id, name: HARNESSES[runner].name, command: HARNESSES[runner].command, env: {}, runner, auth: 'plan', models: [{ id: '', label: 'Main model' }], tiers: { main: '' } });
      } else if (!p) {
        draft.engines.push({ id, name: 'Claude Code (2)', command: 'claude', env: { CLAUDE_CONFIG_DIR: '' }, models: [{ id: '', label: 'Default' }] });
      } else {
        draft.engines.push({
          id,
          name: shortName(p),
          command: 'claude',
          env: {},
          models: [{ id: '', label: 'Main model' }],
          provider: { preset: p.id, name: shortName(p), kind: p.kind, baseUrl: p.baseUrl, ...(p.local ? { local: true } : {}), ...(p.reasoning ? { reasoning: p.reasoning } : {}) },
          tiers: { main: '' },
        });
      }
      renderEngines();
      renderDefaults();
    };
    const addRow = el('div', 'buttons');
    addRow.append(kind, add);
    // the long way, for an API key, another account or another provider: out of the way until wanted
    const moreEngines = el('details', 'more-engines');
    moreEngines.append(el('summary', undefined, 'Other engines: an API key, another account, OpenRouter, a model on this computer…'), addRow);

    /**
     * GPT or Gemini in one click: the harness already installed and signed in on
     * this computer, on its plan, with every model it offers. Kept at once (no
     * Save needed); clicking again brings its list of models up to date.
     */
    const quickStatus = el('p', 'hint');
    const quick = (runner: 'codex' | 'antigravity', label: string) => {
      const b = el('button', 'quick-add', `+ ${label}`);
      b.type = 'button';
      b.onclick = () => void quickAdd(runner, label, b);
      return b;
    };
    const quickAdd = async (runner: 'codex' | 'antigravity', label: string, button: HTMLButtonElement) => {
      const h = HARNESSES[runner];
      const bridge = office()?.engines;
      if (!bridge) return void (quickStatus.textContent = 'Only in the desktop app.');
      // already here (on its plan): its models are brought up to date
      const had = draft.engines.find((e) => e.runner === runner && (e.auth ?? 'plan') === 'plan' && !e.ownLogin);
      const eng: EngineConfig = had ?? { id: `${runner}-${Date.now().toString(36)}`, name: h.name, command: h.command, env: {}, runner, auth: 'plan', models: [{ id: '', label: 'Main model' }], tiers: { main: '' } };
      button.disabled = true;
      quickStatus.className = 'hint';
      quickStatus.replaceChildren(`Asking ${h.name} on this computer for its models…`);
      const r = await bridge.models(eng);
      button.disabled = false;
      if (r.error || !r.models?.length) {
        const why = r.error ?? 'it listed no models';
        quickStatus.className = 'hint error';
        if (/ENOENT|not found|installed/i.test(why)) {
          quickStatus.replaceChildren(`${h.name} isn't installed on this computer. Install it (${h.install}), then click again.`);
        } else if (/sign|auth|log ?in|credential/i.test(why)) {
          const signIn = el('button', undefined, `Sign in to ${h.name}`);
          signIn.type = 'button';
          signIn.onclick = async () => {
            quickStatus.className = 'hint';
            quickStatus.replaceChildren('Your browser opens a sign-in page: approve it there…');
            const s = await bridge.signIn(eng);
            if (s.ok) return void quickAdd(runner, label, button);
            quickStatus.className = 'hint error';
            quickStatus.replaceChildren("Signing in didn't finish. Click again to retry.");
          };
          quickStatus.replaceChildren(`${h.name} isn't signed in. `, signIn);
        } else quickStatus.replaceChildren(`${h.name} didn't answer: ${why}`);
        return;
      }
      // every model it offers, to pick per person or per seat; '' keeps its own default
      const models = r.models.map((m) => ({ id: m.id, label: m.label || m.id }));
      eng.models = [{ id: '', label: `${h.name}'s default` }, ...models];
      eng.tiers = { main: eng.tiers?.main ?? '' };
      listed.set(eng.id, r.models);
      if (!had) draft.engines.push(eng);
      // kept now, whatever else is still being changed in this window
      const saved = structuredClone(settings);
      const at = saved.engines.findIndex((e) => e.id === eng.id);
      if (at >= 0) saved.engines[at] = structuredClone(eng);
      else saved.engines.push(structuredClone(eng));
      bus.emit('settings:save', saved);
      renderEngines();
      renderDefaults();
      const names = models.slice(0, 4).map((m) => m.label).join(', ');
      quickStatus.className = 'hint ok';
      quickStatus.replaceChildren(`✓ ${label} ${had ? 'is up to date' : 'is added'}: ${names}${models.length > 4 ? ` and ${models.length - 4} more` : ''}. Pick it for anyone (their model), or per seat in a new team (F5 in lgih).`);
    };
    const quickRow = el('div', 'buttons');
    quickRow.append(quick('codex', 'GPT (Codex)'), quick('antigravity', 'Gemini (Antigravity)'));

    // defaults for new hires
    const defEngine = el('select');
    const defModel = el('select');
    const renderDefaults = () => {
      defEngine.replaceChildren(...draft.engines.map((e) => Object.assign(el('option', undefined, e.name), { value: e.id })));
      defEngine.value = engineIn(draft, draft.defaultEngine).id;
      defModel.replaceChildren(...engineIn(draft, defEngine.value).models.map((m) => Object.assign(el('option', undefined, m.label), { value: m.id })));
      defModel.value = draft.defaultModel;
    };
    defEngine.onchange = () => {
      draft.defaultEngine = defEngine.value;
      draft.defaultModel = '';
      renderDefaults();
    };
    defModel.onchange = () => (draft.defaultModel = defModel.value);

    const radios = <T extends string>(name: string, value: T, options: [T, string][], set: (v: T) => void) => {
      const box = el('div', 'radios');
      for (const [v, label] of options) {
        const l = el('label', 'check');
        const r = el('input');
        r.type = 'radio';
        r.name = name;
        r.checked = v === value;
        r.onchange = () => set(v);
        l.append(r, label);
        box.append(l);
      }
      return box;
    };

    // the theme isn't part of the saved settings: it changes the moment it's picked
    const themeBox = radios('theme', savedTheme(), THEMES.map((t) => [t, THEME_LABEL[t]] as [TermTheme, string]), (t) => bus.emit('theme', t));

    // pace: a preset sets every knob below; touching one by hand makes it custom
    const paceBox = el('div', 'pace');
    const modelOptions = (first: string) => {
      const sel = el('select');
      const seen = new Set<string>();
      const own = el('option', undefined, first);
      own.value = '';
      sel.append(own);
      for (const e of draft.engines)
        for (const m of e.models)
          if (m.id && !seen.has(m.id)) {
            seen.add(m.id);
            sel.append(Object.assign(el('option', undefined, m.label), { value: m.id }));
          }
      return sel;
    };
    const EFFORTS: [Effort, string][] = [['', "model's own"], ['high', 'high'], ['medium', 'medium'], ['low', 'low']];
    const renderPace = () => {
      const changed = () => {
        draft.pace = paceOf(draft);
        presetBox.querySelectorAll<HTMLInputElement>('input').forEach((r) => (r.checked = r.value === draft.pace));
        custom.hidden = draft.pace !== 'custom';
      };
      // the plan: how much there is to spend; picking another one resizes the style's knobs for it
      const planSel = el('select');
      for (const [v, p] of Object.entries(PLANS)) planSel.append(Object.assign(el('option', undefined, p.label), { value: v }));
      planSel.value = draft.plan;
      planSel.onchange = () => {
        draft.plan = planSel.value as Plan;
        if (draft.pace !== 'custom') Object.assign(draft, knobsFor(draft.plan, draft.pace));
        renderPace();
      };
      const planHint = el('p', 'hint', PLANS[draft.plan].hint);
      void detectedPlan().then((p) => {
        if (p && planHint.isConnected) planHint.textContent = `${PLANS[draft.plan].hint} Claude Code is logged in on ${PLANS[p].label}${p === draft.plan ? '.' : `, not ${PLANS[draft.plan].label}.`}`;
      });
      // the style: how to spend it
      const presetBox = el('div', 'radios');
      for (const [name, p] of Object.entries(STYLES) as [Style, (typeof STYLES)[Style]][]) {
        const l = el('label', 'check');
        const r = el('input');
        r.type = 'radio';
        r.name = 'pace';
        r.value = name;
        r.checked = draft.pace === name;
        r.onchange = () => {
          Object.assign(draft, knobsFor(draft.plan, name), { pace: name });
          renderPace();
        };
        const text = el('span');
        text.append(el('b', undefined, p.label), `: ${hintFor(draft.plan, name)}`);
        l.append(r, text);
        presetBox.append(l);
      }
      const custom = el('p', 'hint', 'Custom: your own mix of the settings below.');
      custom.hidden = draft.pace !== 'custom';

      const select = <K extends keyof Settings>(key: K, options: [string, string][]) => {
        const sel = el('select');
        for (const [v, label] of options) sel.append(Object.assign(el('option', undefined, label), { value: v }));
        sel.value = String(draft[key]);
        sel.onchange = () => {
          (draft as unknown as Record<string, unknown>)[key] = typeof draft[key] === 'number' ? Number(sel.value) : sel.value;
          changed();
        };
        return sel;
      };
      const number = <K extends keyof Settings>(key: K, min: number, max: number, scale = 1) => {
        const n = el('input');
        n.type = 'number';
        n.min = String(min);
        n.max = String(max);
        n.step = '1';
        n.value = String(Math.round(Number(draft[key]) / scale));
        n.style.width = '6em';
        n.oninput = () => {
          (draft as unknown as Record<string, unknown>)[key] = Math.min(max, Math.max(min, Math.round(Number(n.value) || 0))) * scale;
          changed();
        };
        return n;
      };
      const row = (...parts: (string | HTMLElement)[]) => {
        const l = el('label', 'check');
        l.append(...parts);
        return l;
      };
      /** A dollar amount for the spending cap; empty or 0 is no cap. Not part of the style. */
      const money = (key: 'day' | 'month') => {
        const n = el('input');
        n.type = 'number';
        n.min = '0';
        n.step = 'any';
        n.style.width = '6em';
        n.placeholder = 'no cap';
        const cap = (draft.spendCap ??= { day: 0, month: 0 });
        n.value = cap[key] ? String(cap[key]) : '';
        n.oninput = () => (cap[key] = Math.max(0, Number(n.value) || 0));
        const box = el('span');
        box.append('$', n);
        return box;
      };
      /** Keeping idle agents' caches warm (electron/warm.mjs). Off by default; not part of the style. */
      const warm = (draft.keepWarm ??= { on: false, minutes: 55, hours: 12 });
      const warmOn = el('input');
      warmOn.type = 'checkbox';
      warmOn.checked = !!warm.on;
      warmOn.onchange = () => (warm.on = warmOn.checked);
      const warmNumber = (key: 'minutes' | 'hours', min: number, max: number) => {
        const n = el('input');
        n.type = 'number';
        n.min = String(min);
        n.max = String(max);
        n.step = '1';
        n.style.width = '4em';
        n.value = String(warm[key]);
        n.oninput = () => (warm[key] = Math.min(max, Math.max(min, Math.round(Number(n.value) || 0))));
        return n;
      };
      const pickModel = (key: 'workerModel' | 'pitchModel' | 'largeModel', first: string) => {
        const sel = modelOptions(first);
        sel.value = draft[key] ?? '';
        sel.onchange = () => {
          draft[key] = sel.value;
          changed();
        };
        return sel;
      };
      const lean = el('input');
      lean.type = 'checkbox';
      lean.checked = !!draft.leanAll;
      lean.onchange = () => {
        draft.leanAll = lean.checked;
        changed();
      };
      const check = (key: 'subagents' | 'workMcp' | 'routing') => {
        const c = el('input');
        c.type = 'checkbox';
        c.checked = draft[key] !== false;
        c.onchange = () => {
          draft[key] = c.checked;
          changed();
        };
        return c;
      };
      paceBox.replaceChildren(
        row('Your plan ', planSel),
        planHint,
        presetBox,
        custom,
        row('Approved work thinks at ', select('workEffort', EFFORTS), ' effort'),
        row('Answers, replies and looking for ideas think at ', select('quickEffort', EFFORTS), ' effort'),
        row(lean, 'Everyone works lean: reads only what they need, no subagents, short messages (and one effort level lower)'),
        row(check('routing'), 'Match the model and effort to the job: small jobs on the lighter model (back to the full one if they turn out bigger), large ones at full effort'),
        row('Large jobs use ', pickModel('largeModel', 'their usual model'), ' (when matching is on and they have no model picked)'),
        row(check('subagents'), 'Approved work may start subagents (each one is a whole new conversation)'),
        row(check('workMcp'), 'Approved work loads your MCP servers (their instructions and tools go with every step; a hand-off with links always gets them)'),
        row('Workers with no model picked use ', pickModel('workerModel', 'Claude Code default')),
        row('Start a fresh conversation past ', number('contextCap', 20, 500, 1000), ' thousand tokens'),
        row('At most ', number('tellLimit', 1, 50), ' messages to colleagues per person every 10 minutes'),
        row('Pitch only after ', number('pitchAfterMin', 0, 240), ' minutes with nothing to do'),
        row('Look for ideas with ', pickModel('pitchModel', 'Their own model')),
        row('Pacer: ', select('pacer', [['off', 'off'], ['guard', 'pause just before a limit'], ['steady', 'spread usage evenly (24/7)']])),
        row('Spending cap: ', money('day'), ' a day, ', money('month'), ' a month'),
        el('p', 'hint', 'For engines paid by the token: other providers, and Claude on an API key (empty = no cap). The pacer treats it like your plan’s limits, slowing down and then pausing just before it (24/7 spreads it over the day and the month), and nothing more is spent past it. Only those agents are held; anyone on your Claude plan or on this computer carries on.'),
        row(warmOn, 'Keep idle agents’ caches warm: ', warmNumber('minutes', 5, 58), ' minutes after their last step, for up to ', warmNumber('hours', 1, 72), ' hours idle'),
        el('p', 'hint', 'Claude Code only. Their conversation is cached at Anthropic for an hour; after that, their next step writes it all again at twice the input price. With this on, an idle agent’s last step is sent again for a single token just before the hour runs out, which only reads the cache (a twentieth to a tenth of the input price, by model) and starts the hour over. Nothing is added to their conversation. It pays off when idle agents usually get something to do within a day; it stops on its own after the hours set, near your plan’s limits, over the spending cap, or if the cache turns out to have gone. Agents are asked for the 1-hour cache, whose writes cost 2x instead of 1.25x on an API key. Takes effect for each agent the next time their Claude Code starts.'),
      );
    };
    renderPace();

    // hand-offs: the HANDOFF.md convention, and a way to write one into a folder
    const handoffBox = el('div', 'handoff-help');
    const makeBtn = el('button', undefined, 'Make a hand-off...');
    makeBtn.type = 'button';
    const made = el('p', 'hint');
    makeBtn.onclick = async () => {
      const b = handoffBridge();
      if (!b) return void (made.textContent = 'Hand-offs only work in the desktop app.');
      const picked = await b.pickFolder();
      if (!picked) return;
      if (picked.has) return void (made.textContent = `${picked.folder} already has a HANDOFF.md.`);
      made.textContent = `Brief for ${picked.folder}:`;
      const form = briefForm(async (brief) => {
        const res = await b.writeBrief(picked.folder, brief);
        form.remove();
        made.textContent = res.ok ? `Wrote ${res.file}. Drop the folder on someone to hand it over.` : `Couldn't write it: ${res.error}`;
      }, () => {
        form.remove();
        made.textContent = '';
      }, 'Write HANDOFF.md');
      made.after(form);
    };
    handoffBox.append(
      el('p', 'hint', 'Hand an agent a package of work instead of explaining it in chat: drop files or a folder (or paste a claude.ai artifact link) on their message box, their desk, the pitch box or a new team\'s task. It goes to the mail room; they collect it, read it, and bring you a plan (what it is, what changes, what they won\'t touch, what only you can decide). Nothing is built until you approve, and nothing is committed until you say so.'),
      el('p', 'hint', 'A HANDOFF.md at the package\'s root is the brief: the goal, the decisions already made (not to be redesigned), the files that matter, the files to ignore, and what "done" looks like. Without one they read PROMPT.md or the README. Secret files (.env, keys, .ssh) are never copied or read, big binaries are linked where they are, and the copy lives in the app\'s data, not in your project.'),
      makeBtn,
      made,
    );

    renderEngines();
    renderDefaults();
    const save = el('button', undefined, 'Save');
    save.type = 'submit';
    const cancel = el('button', undefined, 'Cancel');
    cancel.type = 'button';
    cancel.onclick = w.hide;
    const buttons = el('div', 'buttons');
    buttons.append(save, cancel);
    form.onsubmit = (e) => {
      e.preventDefault();
      draft.projectsRoot = root.value.trim() || draft.projectsRoot;
      // keys first, so an engine never starts without the key that was just typed
      const b = office()?.engines;
      void Promise.all([...typedKeys].map(([id, key]) => b?.setKey(id, key))).then(() => bus.emit('settings:save', draft));
      w.hide();
    };
    const terminalBox = terminalSection(draft);
    // pitches: off unless ticked (an office saved before this setting existed is off too)
    const pitchBox = el('input');
    pitchBox.type = 'checkbox';
    pitchBox.checked = draft.pitches === true;
    pitchBox.onchange = () => (draft.pitches = pitchBox.checked);
    const pitchRow = el('label', 'check');
    pitchRow.append(pitchBox, 'Ask me before they start: what someone would start on is pitched to me first');
    form.append(
      el('h4', undefined, 'Projects'),
      el('label', undefined, 'Folder whose sub-folders are your projects'),
      root,
      el('h4', undefined, 'AI engines'),
      el('p', 'hint', 'An engine is where agents work and on whose models: Claude Code on your Claude plan, Codex on a ChatGPT plan, Antigravity on a Google account (each on the login on this computer, or another account with a login of its own), or Claude Code on another provider’s models (OpenRouter, DeepSeek, a model on this computer) through a gateway inside the app. Agents on different engines work in the same teams. Each account’s usage is paced on its own. Keys are kept encrypted by the app and never given to the agents.'),
      el('p', 'hint', 'Add GPT or Gemini in one click, with the ChatGPT or Google plan already signed in on this computer:'),
      quickRow,
      quickStatus,
      engineBox,
      moreEngines,
      el('h4', undefined, 'New hires use'),
      rowOf(defEngine, defModel),
      el('h4', undefined, 'Approvals'),
      radios('approvals', draft.approvals, [
        ['auto', 'Auto mode: agents decide what is safe; only risky things ask'],
        ['ask', 'Ask me before anything changes files'],
        ['full', 'Full access (bypass permissions): nothing is checked or asked. Agents can do anything on this PC, deleting files included'],
      ], (v) => (draft.approvals = v)),
      el('p', 'hint', 'Whichever you pick, researching agents only read, and questions and plugin installs always come to you.'),
      pitchRow,
      el('p', 'hint', 'Unticked (the default), there are no pitches: whatever you ask for, a colleague passes on, a package’s plan or (with “Come up with ideas” ticked) their own idea, they start on it straight away. Ticked, it waits in line for your OK.'),
      el('h4', undefined, 'Theme'),
      themeBox,
      el('p', 'hint', 'Applies straight away to the office, its panels and every terminal. Also: the theme button in the terminal view, or /theme in any terminal.'),
      el('h4', undefined, 'Pace & usage'),
      el('p', 'hint', 'How hard and fast everyone works, against how much of your plan it uses. Changes apply the next time each agent starts working on something.'),
      paceBox,
      el('p', 'hint', 'Agents with "Come up with ideas" ticked only go looking for an idea once you have left them with nothing to do this long, counted from when they last had something to do. The pitch shows up in their terminal: 1 to approve, 2 to pass, or type what to do instead.'),
      el('p', 'hint', 'To keep pitches cheap, looking for an idea uses this model (when their engine has it), with no MCP servers, subagents or web searches, and a ready-made summary of your projects. Approved work runs on their own model (or the one matched to the job, above), with the MCP servers and subagents the settings above allow.'),
      el('h4', undefined, 'Hand-offs'),
      handoffBox,
      el('h4', undefined, 'The terminal'),
      terminalBox,
      el('h4', undefined, 'Closing with work in progress'),
      radios('onclose', draft.onClose, [['ask', 'Ask me'], ['finish', 'Let them finish in the background'], ['stop', 'Stop them and close'], ['hide', 'Keep the office running in the background (for lgih: lgih show or opening the app brings it back, lgih quit closes it)']], (v) => (draft.onClose = v)),
      buttons,
    );
    w.body.replaceChildren(form);
    w.show();
  };

  bus.on('settings:open', open);
}

function rowOf(...items: HTMLElement[]) {
  const row = el('div', 'row pair');
  row.append(...items);
  return row;
}

// ------------------------------------------------------------------ Work board

const STAGES: [string, Phase[]][] = [
  ['Research', ['research']],
  ['In line', ['queued']],
  ['Pitch', ['pitching']],
  ['Working', ['work', 'standby']],
  ['Done', ['break']],
];

const PHASE_NOTE: Partial<Record<Phase, string>> = { idle: 'Idle', home: 'Gone home', stopped: 'Stopped', held: 'On hold' };

function since(ms: number) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const shortTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${n}`);

/** Hold (stop where they are) or reopen one person or a whole team. */
/** The plan Claude Code is logged in on, asked once per run. */
let planAsked: Promise<Plan | null> | null = null;
function detectedPlan() {
  const usage = (window as { office?: { usage?: { plan?(): Promise<Plan | null> } } }).office?.usage;
  planAsked ??= usage?.plan ? usage.plan().catch(() => null) : Promise.resolve(null);
  return planAsked;
}

function holdButton(event: 'agent:hold' | 'team:hold', id: string, held: boolean, who = '') {
  const b = el('button', 'small hold', held ? `Reopen${who}` : `Hold${who}`);
  b.title = held ? 'Pick up exactly where they stopped' : 'Stop them where they are, job and all, until you reopen them';
  b.onclick = (e) => {
    e.stopPropagation();
    bus.emit(event, { id, on: !held });
  };
  return b;
}

function card(a: AgentView, close: () => void) {
  const held = a.status.phase === 'held';
  const c = el('div', `board-card${held ? ' held' : ''}`);
  c.onclick = () => {
    bus.emit('select', a.id);
    bus.emit('focus', a.id);
    close();
  };
  const img = el('img');
  img.src = a.avatar;
  img.alt = a.name;
  const info = el('div', 'board-info');
  const head = el('div', 'board-head');
  head.append(el('b', undefined, a.name));
  if (a.role) head.append(el('span', `role ${a.role}`, a.role === 'manager' ? 'Manager' : 'Worker'));
  head.append(el('span', 'hint', modelLabel(settings, a.status.engine, a.model)), holdButton('agent:hold', a.id, held));

  // where they are in the cycle
  const track = el('div', 'track');
  const special = PHASE_NOTE[a.status.phase];
  STAGES.forEach(([label, phases], i) => {
    const here = phases.includes(a.status.phase);
    const pill = el('span', `stage${here ? ' here' : ''}`, here && a.status.phase === 'standby' ? 'Waiting' : label);
    if (here) pill.style.background = DOT[a.activity];
    track.append(pill);
    if (i < STAGES.length - 1) track.append(el('span', 'arrow', '›'));
  });
  if (special) track.append(el('span', 'stage here off', special));

  const now = el('div', 'board-now');
  const dot = el('span', 'dot');
  dot.style.background = DOT[a.activity];
  now.append(dot, el('span', undefined, labelOf(a)), el('span', 'hint', ` for ${since(a.status.since)}`));

  info.append(head, track, now);
  if (a.task) info.append(el('div', 'task', a.task));
  const where = [a.status.project, a.status.branch].filter(Boolean).join(' · ');
  if (where) info.append(el('code', 'where', where));
  const last = a.log[a.log.length - 1];
  if (last) info.append(el('div', 'board-last', last.replace(/^\S+ \S+\s+/, '')));
  if (a.usage) info.append(el('div', 'hint', `${shortTokens(a.usage.tokens)} tokens`));
  c.append(img, info);
  return c;
}

function initBoard() {
  const w = popup('board-pop');
  // the board redraws every second; not while a button is held down, or the click would be lost
  let pressing = false;
  w.body.addEventListener('pointerdown', () => (pressing = true));
  window.addEventListener('pointerup', () => window.setTimeout(() => (pressing = false)));
  const render = () => {
    if (w.pop.hidden || pressing) return;
    const byId = new Map(agents.map((a) => [a.id, a]));
    const count = (p: Phase[]) => agents.filter((a) => p.includes(a.status.phase)).length;
    const summary = el('div', 'board-summary');
    for (const [n, label] of [
      [agents.length, agents.length === 1 ? 'person' : 'people'],
      [count(['work']), 'working'],
      [count(['research']), 'researching'],
      [count(['idle']), 'idle'],
      [count(['queued', 'pitching']), `waiting for ${OWNER}`],
      [count(['held']), 'on hold'],
      [teams.length, teams.length === 1 ? 'team' : 'teams'],
    ] as [number, string][])
      summary.append(el('span', 'chip', `${n} ${label}`));
    const parts: HTMLElement[] = [summary];
    if (!agents.length) parts.push(el('p', 'hint', 'Nobody hired yet. Use Hire agent in the Staff panel.'));
    const inTeam = new Set<string>();
    for (const t of teams) {
      const box = el('fieldset', 'board-group');
      const manager = byId.get(t.manager);
      const job = manager?.status.phase === 'work' ? manager.task : manager?.status.phase === 'research' ? 'looking for an idea' : '';
      const legend = el('legend', undefined, `${t.name}${job ? ` · ${job}` : ''}`);
      const allHeld = [t.manager, ...t.workers].every((id) => byId.get(id)?.status.phase === 'held');
      legend.append(termButton('term:team', t.id, `Open ${t.name}'s terminal`, ' Team'), holdButton('team:hold', t.id, allHeld, ' team'));
      box.append(legend);
      for (const id of [t.manager, ...t.workers]) {
        const a = byId.get(id);
        if (a) box.append(card(a, w.hide));
        inTeam.add(id);
      }
      parts.push(box);
    }
    const solo = agents.filter((a) => !inTeam.has(a.id));
    if (solo.length) {
      const box = el('fieldset', 'board-group');
      box.append(el('legend', undefined, teams.length ? 'On their own' : 'Everyone'));
      for (const a of solo) box.append(card(a, w.hide));
      parts.push(box);
    }
    const scroll = w.body.scrollTop;
    w.body.replaceChildren(...parts);
    w.body.scrollTop = scroll;
  };
  bus.on('board:open', () => {
    w.show();
    render();
  });
  bus.on('agents', render);
  // keep the "for 2m 10s" timers moving
  window.setInterval(render, 1000);
}

export function initWindows() {
  bus.on('settings', (s: Settings) => (settings = s));
  bus.on('agents', (views: AgentView[]) => (agents = views));
  bus.on('teams', (list: Team[]) => (teams = list));
  initSettings();
  initBoard();
}

/**
 * Settings → The terminal: the lgih command on the PATH, and the office's tools
 * (lgih mcp) in the agents you use in your own terminal.
 */
function terminalSection(draft: Settings) {
  const box = el('div', 'terminal-setup');
  const b = office()?.terminal;
  box.append(
    el('p', 'hint', 'Your office from any terminal: lgih on its own streams everyone’s work and lets you talk to them (@name), and lgih task, approve, pitch and the rest do the rest (lgih help lists it all). It talks to this app while it runs.'),
  );
  if (!b) {
    box.append(el('p', 'hint', 'Only in the desktop app.'));
    return box;
  }
  const cliLine = el('p', 'hint', 'Checking...');
  const install = el('button', undefined, 'Install lgih');
  install.type = 'button';
  const cliRow = el('div', 'buttons');
  cliRow.append(install, cliLine);
  const tools = el('div', 'buttons');
  const toolHint = el('p', 'hint', '');
  const atLogin = el('input');
  atLogin.type = 'checkbox';
  atLogin.checked = !!draft.startAtLogin;
  atLogin.onchange = () => (draft.startAtLogin = atLogin.checked);
  const login = el('label', 'check');
  login.append(atLogin, 'Start the office in the background when I log in, so lgih finds it there (it also starts by itself when lgih needs it)');
  box.append(
    cliRow,
    login,
    el('p', 'hint', 'Your own agents can use the office too: add its tools to them and they can hand jobs to your office’s agents and wait for the result (approving stays with you). Agents working inside the office never get them.'),
    tools,
    toolHint,
    el('p', 'hint', 'For Claude Code there’s also a plugin with /letting-go:office and /letting-go:delegate: in Claude Code, /plugin install letting-go --marketplace Ahmad1827/letting-go-is-hard- (then you don’t need Add to Claude Code above).'),
  );
  const NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
  const showCli = (c: CliStatus) => {
    install.textContent = c.installed ? 'Update lgih' : 'Install lgih';
    cliLine.textContent = c.installed
      ? `Installed: ${c.path}${c.onPath ? '' : `. Its folder isn’t on your PATH yet: add ${c.path.replace(/[\\/][^\\/]+$/, '')} to it, or run it by its full path.`}`
      : `Puts the lgih command in ${c.path.replace(/[\\/][^\\/]+$/, '')}.`;
  };
  const showTools = (st: Record<string, boolean | null>) => {
    tools.replaceChildren();
    for (const [id, has] of Object.entries(st)) {
      const btn = el('button', undefined, has ? `✓ ${NAMES[id]}` : `Add to ${NAMES[id]}`);
      btn.type = 'button';
      btn.disabled = has === null || has === true;
      btn.title = has === null ? `${NAMES[id]} isn’t installed here` : has ? `${NAMES[id]} has the office’s tools` : '';
      btn.onclick = async () => {
        btn.disabled = true;
        toolHint.textContent = `Adding to ${NAMES[id]}...`;
        const r = await b.connect(id);
        toolHint.textContent = r.text;
        toolHint.className = r.ok ? 'hint ok' : 'hint error';
        void refresh();
      };
      tools.append(btn);
    }
  };
  // asking each agent takes a moment: an answer overtaken by a newer question is dropped
  let asked = 0;
  const refresh = async () => {
    const mine = ++asked;
    const st = await b.status();
    if (mine !== asked) return;
    showCli(st.cli);
    showTools(st.tools);
  };
  install.onclick = async () => {
    install.disabled = true;
    asked++;
    showCli(await b.install());
    install.disabled = false;
    void refresh();
  };
  void refresh();
  return box;
}
