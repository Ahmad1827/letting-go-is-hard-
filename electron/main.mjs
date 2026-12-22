import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, shell } from 'electron';
import { accountsOf } from './accounts.mjs';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAgents } from './agents.mjs';
import { findApps } from './apps.mjs';
import { startScreen } from './screen.mjs';
import { listProjects } from './projects.mjs';
import { setupShell } from './shell.mjs';
import { setupHandoff } from './handoff.mjs';
import { engine, loadSettings, poolOf, saveSettings, settings, testEngine } from './settings.mjs';
import { planType, planUsage } from './usage.mjs';
import { startAtLogin } from './login.mjs';
import { startRemote } from './remote.mjs';
import { cliStatus, connectTool, installCli, refreshCli, toolsStatus } from './terminal.mjs';
import { createGateway } from './gateway/server.mjs';
import { createWarm, priceRefresh } from './warm.mjs';
import { askClaudeModels, mergeModels } from './claude-models.mjs';
import { listModels, presetList, withPrices } from './gateway/providers.mjs';
import { forgetKeys, keyInfo, keyOf, setKey } from './keys.mjs';
import { askCodex } from './runners/codex.mjs';
import { askAntigravity } from './runners/antigravity.mjs';
import { askGemini } from './runners/gemini.mjs';
import { accountHome } from './runners/shared.mjs';
import { addSpend, flushSpend, onSpend, overCap, spendStatus } from './spend.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const devUrl = process.env.VITE_DEV_SERVER_URL;

// one office at a time: opening the app again brings back the existing window
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
/** The window is hidden while agents finish their jobs. */
let inBackground = false;
/** Started with --hidden (by lgih, or at login): the office runs without a window until it's asked for. */
const startHidden = process.argv.includes('--hidden');
let closing = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 960,
    minHeight: 600,
    title: 'Letting Go Is Hard',
    icon: path.join(here, '../build/icon.png'),
    backgroundColor: '#008080',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(here, 'preload.cjs'),
      autoplayPolicy: 'no-user-gesture-required',
      // agents keep working while the window is hidden
      backgroundThrottling: false,
    },
  });
  win.once('ready-to-show', () => {
    if (!startHidden) win.show();
  });
  // a hidden window gets almost no animation frames: the office runs on timers until it's shown (OfficeScene)
  win.on('show', () => win.webContents.send('app:visible', true));
  win.on('hide', () => win.webContents.send('app:visible', false));
  win.webContents.on('did-finish-load', () => win.webContents.send('app:visible', win.isVisible()));

  // the office is the whole app: links open in the real browser, the window never navigates away
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.on('close', (e) => {
    if (closing) return;
    e.preventDefault();
    void requestClose();
  });

  if (devUrl) win.loadURL(devUrl);
  else win.loadFile(path.join(here, '../dist/index.html'));
}

/** Ask the page how many agents are mid-job, so closing can offer to let them finish. */
function workingCount() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(0), 1500);
    ipcMain.once('app:working', (_e, n) => {
      clearTimeout(timer);
      resolve(n);
    });
    win.webContents.send('app:working?');
  });
}

async function requestClose() {
  // kept running for the terminal: the window goes, the office stays (lgih show brings it back)
  if (settings().onClose === 'hide') return win.hide();
  const n = await workingCount();
  let choice = settings().onClose;
  if (n > 0 && choice === 'ask') {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Letting Go Is Hard',
      message: `${n} ${n === 1 ? 'agent is' : 'agents are'} still working.`,
      detail: 'Let them finish their approved jobs in the background? They stay on their own branches, nobody starts anything new, and the app closes by itself when they are done. Open the app again to check in.',
      buttons: ['Finish in the background', 'Stop them and close', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    });
    choice = ['finish', 'stop', 'cancel'][response];
  }
  if (choice === 'cancel') return;
  if (n > 0 && choice === 'finish') {
    inBackground = true;
    win.hide();
    win.webContents.send('app:background', true);
    return;
  }
  goodbye();
}

/** Lights out: stop the agents, play the goodbye, then quit. */
function goodbye() {
  closing = true;
  agents.stopAll();
  if (!win.isVisible()) return win.destroy();
  win.webContents.send('app:closing');
  setTimeout(() => !win.isDestroyed() && win.destroy(), 12000); // in case the page never answers
}

Menu.setApplicationMenu(null);

ipcMain.handle('projects:list', () => listProjects());
ipcMain.handle('settings:get', () => settings());
ipcMain.handle('settings:set', async (_e, next) => {
  const was = !!settings().startAtLogin;
  const saved = await saveSettings(next);
  if (!!saved.startAtLogin !== was) startAtLogin(saved.startAtLogin);
  // a removed engine's key goes with it
  await forgetKeys(new Set(saved.engines.map((e) => e.id)));
  sendSpend();
  return saved;
});
ipcMain.handle('engine:test', (_e, eng) => (eng.runner ? testRunner(eng) : eng.provider ? testProvider(eng) : testEngine(eng)));
// engines on other providers: the presets, their models, and their keys (which never come back to the page)
ipcMain.handle('engine:presets', () => presetList());
ipcMain.handle('engine:models', async (_e, eng, key) => {
  try {
    // the harnesses list what the login (or key) can use; a key's prices are filled in too
    if (eng.runner) {
      const ask = ASK[eng.runner];
      const { models } = await ask(eng, agents.launchOf(eng), key || keyOf(eng.id), 'models');
      return { models: eng.auth === 'key' ? await withPrices({ vendor: eng.runner === 'codex' ? 'openai' : 'google' }, models) : models };
    }
    // Claude Code lists its own, for whatever login (or key) the engine is on; what the engine had stays
    if (!eng.provider) return { models: mergeModels(eng.models, await askClaudeModels(agents.launchOf(eng))).filter((m) => m.id) };
    const models = await listModels(eng.provider, key || keyOf(eng.id));
    return { models: await withPrices(eng.provider, models) };
  } catch (e) {
    return { error: e.message };
  }
});
ipcMain.handle('engine:key-set', (_e, id, key) => setKey(id, key));
ipcMain.handle('engine:accounts', (_e, engines) => accountsOf(engines));
ipcMain.handle('engine:key-info', (_e, ids) => Object.fromEntries(ids.map((id) => [id, keyInfo(id)])));
ipcMain.handle('spend:get', () => spendStatus(settings().spendCap));

/** What each harness says when asked (for Settings): its models, and whether it's signed in. */
const ASK = { codex: askCodex, antigravity: askAntigravity, gemini: askGemini };

/** A harness (Codex, Antigravity, Gemini CLI) works if it starts, is signed in (or takes the key), and offers the models picked. */
async function testRunner(eng) {
  try {
    const ask = ASK[eng.runner];
    const r = await ask(eng, agents.launchOf(eng), keyOf(eng.id), 'models');
    // the same rule as starting an agent: signed out only when Codex says it needs an OpenAI login
    if (eng.runner === 'codex' && eng.auth !== 'key' && !r.account?.account && r.account?.requiresOpenaiAuth) return { ok: false, text: 'Codex isn’t signed in to ChatGPT yet: use Sign in' };
    const who = r.account?.account?.type === 'chatgpt' ? `ChatGPT ${r.account.account.planType ?? ''} plan`.replace('  ', ' ') : eng.auth === 'key' ? 'the API key' : r.tier ? `your Google account (${r.tier})` : 'your Google account';
    const ids = new Set(r.models.map((m) => m.id));
    const gone = [...new Set(Object.values(eng.tiers ?? {}).filter(Boolean))].filter((m) => !ids.has(m));
    if (gone.length) return { ok: false, text: `Signed in on ${who}, but ${gone.join(', ')} isn't offered` };
    return { ok: true, text: `Works, on ${who} (${r.models.length} models)` };
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

/** Sign a harness in (Codex to ChatGPT, Antigravity or Gemini CLI to Google) from Settings. */
// what the sign-in prints (the page to open, a code to type) goes to the window as it comes
ipcMain.handle('engine:sign-in', (e, eng, opts) =>
  agents.signIn(eng, { device: !!opts?.device, onLine: (line) => !e.sender.isDestroyed() && e.sender.send('engine:sign-in-line', eng.id, line) }),
);
ipcMain.handle('engine:sign-in-cancel', () => agents.cancelSignIn());

/** A provider's engine works if its key lists models and the ones picked are among them. */
async function testProvider(eng) {
  const key = keyOf(eng.id);
  if (!key && !eng.provider.local && eng.provider.kind !== 'chat') return { ok: false, text: 'No API key saved yet (save the settings after typing it)' };
  try {
    const ids = new Set((await listModels(eng.provider, key)).map((m) => m.id));
    const picked = [...new Set(Object.values(eng.tiers ?? {}).filter(Boolean))];
    const gone = picked.filter((m) => !ids.has(m));
    if (!picked.length) return { ok: false, text: `The key works (${ids.size} models), but no main model is picked` };
    if (gone.length) return { ok: false, text: `The key works, but ${eng.provider.name ?? 'the provider'} doesn't list ${gone.join(', ')}` };
    return { ok: true, text: `The key works and offers ${picked.join(', ')}` };
  } catch (e) {
    return { ok: false, text: e.message };
  }
}
/**
 * Every Claude plan the engines are on, live: the one on this computer, and any
 * other account (an engine with a Claude Code folder of its own), each by its pool.
 */
ipcMain.handle('usage:get', async () => {
  const pools = [...new Set(settings().engines.map((e) => poolOf(e)))].filter((p) => p === 'plan' || p.startsWith('plan@'));
  if (!pools.includes('plan')) pools.unshift('plan');
  // another account is an engine's own login (kept by the app), or a Claude Code folder typed in
  const folderOf = (pool) => {
    const own = settings().engines.find((e) => e.ownLogin && `plan@${e.id}` === pool);
    return own ? accountHome(own) : pool.slice(5);
  };
  return Promise.all(pools.map(async (pool) => ({ pool, ...(await planUsage(pool === 'plan' ? '' : folderOf(pool))) })));
});
ipcMain.handle('usage:plan', () => planType());
// pictures for messages: a screenshot on the system clipboard (the page's paste event can miss it),
// and an image dragged in from a web browser, which arrives as a link rather than a file
ipcMain.handle('picture:clipboard', () => {
  const img = clipboard.readImage();
  return img.isEmpty() ? null : img.toPNG();
});
ipcMain.handle('picture:fetch', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await net.fetch(url, { signal: AbortSignal.timeout(15000) });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/')) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length > 25_000_000 ? null : { type, bytes };
  } catch {
    return null;
  }
});
// who works here, remembered between runs; written synchronously so it lands even while quitting
const memoryFile = () => path.join(app.getPath('userData'), 'office.json');
ipcMain.handle('memory:load', () => {
  try {
    return JSON.parse(readFileSync(memoryFile(), 'utf8'));
  } catch {
    return null;
  }
});
ipcMain.on('memory:save', (_e, data) => {
  try {
    // an office going empty keeps the last staff in office.bak.json, in case that wasn't meant
    if (!data.agents?.length && existsSync(memoryFile()) && JSON.parse(readFileSync(memoryFile(), 'utf8')).agents?.length)
      copyFileSync(memoryFile(), memoryFile().replace(/\.json$/, '.bak.json'));
    writeFileSync(`${memoryFile()}.tmp`, JSON.stringify(data));
    renameSync(`${memoryFile()}.tmp`, memoryFile());
  } catch (e) {
    console.error('Could not save the office:', e.message);
  }
});
ipcMain.on('app:close', () => win?.close());
ipcMain.on('app:close-ready', () => win && !win.isDestroyed() && win.destroy());
// everyone finished while the window was hidden: time to go home
ipcMain.on('app:all-done', () => {
  if (inBackground) goodbye();
});
/** Engines on other providers go through the gateway; what each call costs goes on the spending count. */
const gateway = createGateway({
  memoryFile: path.join(app.getPath('userData'), 'gateway-memory.json'),
  hooks: {
    engine: (id) => settings().engines.find((e) => e.id === id),
    key: keyOf,
    blocked: (eng) => (eng.provider?.local ? null : overCap(settings().spendCap)),
    spent: ({ agent, engine: id, model, usd }) => {
      if (engine(id).provider?.local) return;
      addSpend(id, model, usd);
      agents.spentBy(agent, usd ?? 0);
    },
  },
});
/**
 * Keeping idle agents' caches warm, when that's on (electron/warm.mjs). A
 * refresh on an API key goes on the spending count, under its own name, so
 * what keeping warm costs can be told apart from the work.
 */
const warm = createWarm({
  hooks: {
    engine: (id) => settings().engines.find((e) => e.id === id),
    options: () => settings().keepWarm,
    alive: (agent) => agents.alive(agent),
    blocked: (eng) => (eng && poolOf(eng) === 'metered' ? overCap(settings().spendCap) : null),
    refreshed: ({ engine: id, model, usage }) => {
      const eng = settings().engines.find((e) => e.id === id);
      if (eng && poolOf(eng) === 'metered') addSpend(id, `${model} (keep warm)`, priceRefresh(model, usage));
    },
    dropped: ({ agent, why }) => console.log(`[keep warm] stopped for ${agent}: ${why}`),
  },
});
const agents = setupAgents(ipcMain, () => win, gateway, warm);

/** The spending as it stands, to the page; at most a few times a second. */
let spendTimer = null;
function sendSpend() {
  spendTimer ??= setTimeout(() => {
    spendTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send('spend:update', spendStatus(settings().spendCap));
  }, 300);
}
onSpend(sendSpend);
// the day (and month) rolls over without anything being spent
setInterval(sendSpend, 5 * 60_000);
const shells = setupShell(ipcMain, () => win);
setupHandoff(ipcMain, () => win);
// the office from the terminal: lgih on the PATH, and its MCP server in your own agents (terminal.mjs)
/** One of your own agents' commands (claude, codex, agy), found the way an engine's is. */
const toolLaunch = (id) => agents.launchOf({ id: `tool-${id}`, command: id, env: {} });
ipcMain.handle('terminal:status', async () => ({ cli: cliStatus(), tools: await toolsStatus(toolLaunch) }));
ipcMain.handle('terminal:install', () => installCli());
ipcMain.handle('terminal:connect', (_e, id) => connectTool(id, toolLaunch));

/** The terminal's way in (lgih, and the MCP server built on it): see remote.mjs. */
let remote = null;
app.on('before-quit', () => {
  remote?.stop();
  agents.stopAll();
  shells.stopAll();
  gateway.stop();
  warm.stop();
  flushSpend();
});

app.on('second-instance', (_e, argv) => {
  if (!win) return;
  // lgih starting an office that's already running: nothing to show
  if (argv.includes('--hidden')) return;
  if (inBackground) {
    inBackground = false;
    win.webContents.send('app:background', false);
  }
  win.show();
  win.focus();
});

app.whenReady().then(async () => {
  await loadSettings();
  await gateway.start();
  await warm.start();
  // agents' screenshots, taken by the app itself
  startScreen();
  // where Blender and co. are, so agents can open them themselves
  void findApps();
  createWindow();
  // lgih set up before: the same version as the app
  refreshCli();
  remote = startRemote({
    ipcMain,
    getWindow: () => win,
    version: app.getVersion(),
    local: {
      ping: () => ({ app: 'Letting Go Is Hard', version: app.getVersion(), pid: process.pid }),
      /**
       * Close the office from the terminal: like the window's "Stop them and close" (their
       * conversations are kept for next time), or with finish, like "Finish in the background".
       */
      quit: async ({ finish } = {}) => {
        if (!win) return { closing: true };
        if (finish) {
          const n = await workingCount();
          if (n > 0) {
            inBackground = true;
            win.hide();
            win.webContents.send('app:background', true);
            return { finishing: n };
          }
        }
        // the answer goes out before the lights do
        setTimeout(goodbye, 200);
        return { closing: true };
      },
      // bring the office up, as opening the app again would
      show: () => {
        if (!win) return false;
        if (inBackground) {
          inBackground = false;
          win.webContents.send('app:background', false);
        }
        win.show();
        win.focus();
        return true;
      },
    },
  });
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
