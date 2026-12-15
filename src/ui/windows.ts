import { bus } from '../bus';
import { savedTheme, THEME_LABEL, THEMES, type TermTheme } from './pixels';
import { DEFAULT_SETTINGS, engineIn, modelLabel } from '../agents/crew';
import type { EngineConfig, Phase, Settings, Team } from '../agents/types';
import { hintFor, knobsFor, paceOf, PLANS, STYLES, type Effort, type Plan, type Style } from '../agents/pace';
import { OWNER } from '../owner';
import { byId, el } from './dom';
import { DOT, labelOf, termButton, type AgentView } from './hud';
import { briefForm, handoffBridge } from './paste';

/**
 * The bigger windows: Settings (AI engines and how agents behave) and the
 * Work Board in the owner's office.
 */

type Bridge = { settings?: { testEngine(e: EngineConfig): Promise<{ ok: boolean; text: string }> } };
const office = () => (window as { office?: Bridge }).office;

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
    const renderEngines = () => {
      engineBox.replaceChildren(
        ...draft.engines.map((eng, i) => {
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
          const result = el('span', 'hint');
          const test = el('button', undefined, 'Test');
          test.type = 'button';
          test.onclick = async () => {
            result.textContent = 'Testing...';
            const r = await office()?.settings?.testEngine(eng);
            result.textContent = r ? (r.ok ? `OK: ${r.text}` : `Failed: ${r.text}`) : 'Only in the desktop app.';
            result.className = r?.ok ? 'hint ok' : 'hint error';
          };
          const row = el('div', 'buttons');
          row.append(test);
          if (!builtIn) {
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
          box.append(el('label', undefined, 'Name'), name, el('label', undefined, 'Command'), cmd, el('label', undefined, 'Environment'), env, el('label', undefined, 'Models'), models, row);
          return box;
        }),
      );
    };
    const add = el('button', undefined, 'Add engine...');
    add.type = 'button';
    add.onclick = () => {
      draft.engines.push({
        id: `engine-${Date.now().toString(36)}`,
        name: 'My LLM',
        command: 'claude',
        env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
        models: [{ id: '', label: 'Default' }],
      });
      renderEngines();
      renderDefaults();
    };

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
      bus.emit('settings:save', draft);
      w.hide();
    };
    form.append(
      el('h4', undefined, 'Projects'),
      el('label', undefined, 'Folder whose sub-folders are your projects'),
      root,
      el('h4', undefined, 'AI engines'),
      el('p', 'hint', 'Agents run on Claude Code-compatible command lines. Point Claude Code at another LLM with ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN, or at another account with CLAUDE_CONFIG_DIR.'),
      engineBox,
      add,
      el('h4', undefined, 'New hires use'),
      rowOf(defEngine, defModel),
      el('h4', undefined, 'Approvals'),
      radios('approvals', draft.approvals, [
        ['auto', 'Auto mode: agents decide what is safe; only risky things ask'],
        ['ask', 'Ask me before anything changes files'],
        ['full', 'Full access (bypass permissions): nothing is checked or asked. Agents can do anything on this PC, deleting files included'],
      ], (v) => (draft.approvals = v)),
      el('p', 'hint', 'Whichever you pick, researching agents only read, and questions and plugin installs always come to you.'),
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
      el('h4', undefined, 'Closing with work in progress'),
      radios('onclose', draft.onClose, [['ask', 'Ask me'], ['finish', 'Let them finish in the background'], ['stop', 'Stop them and close']], (v) => (draft.onClose = v)),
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
