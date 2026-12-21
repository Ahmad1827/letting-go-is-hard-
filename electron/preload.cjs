// The only bridge between the office page and the machine. Kept small on purpose.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('office', {
  listProjects: () => ipcRenderer.invoke('projects:list'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (next) => ipcRenderer.invoke('settings:set', next),
    testEngine: (engine) => ipcRenderer.invoke('engine:test', engine),
  },
  /** Engines on other providers (OpenAI, Gemini...): presets, model lists and API keys. A key goes in, never comes out. */
  engines: {
    presets: () => ipcRenderer.invoke('engine:presets'),
    models: (engine, key) => ipcRenderer.invoke('engine:models', engine, key),
    setKey: (id, key) => ipcRenderer.invoke('engine:key-set', id, key),
    keyInfo: (ids) => ipcRenderer.invoke('engine:key-info', ids),
    /** The email each engine is signed in with (null: not signed in, or on a key). */
    accounts: (engines) => ipcRenderer.invoke('engine:accounts', engines),
    /** Sign Codex (ChatGPT) or Gemini CLI (Google) in: the browser opens. */
    signIn: (engine, opts) => ipcRenderer.invoke('engine:sign-in', engine, opts),
    /** What a sign-in prints as it goes: the page to open, a code to type. */
    onSignInLine: (cb) => ipcRenderer.on('engine:sign-in-line', (_e, id, line) => cb(id, line)),
    /** Stop a sign-in that's waiting for the browser. */
    cancelSignIn: () => ipcRenderer.invoke('engine:sign-in-cancel'),
  },
  /** Money spent on engines paid by the token, against the spending cap. */
  /** The office from the terminal, set up from Settings (electron/terminal.mjs). */
  terminal: {
    status: () => ipcRenderer.invoke('terminal:status'),
    install: () => ipcRenderer.invoke('terminal:install'),
    connect: (id) => ipcRenderer.invoke('terminal:connect', id),
  },
  /** The terminal's way in (`lgih`, electron/remote.mjs): its requests, the office's answers, and what happens. */
  remote: {
    onCall: (cb) => ipcRenderer.on('remote:call', (_e, cid, method, params) => cb(cid, method, params)),
    reply: (cid, ok, value) => ipcRenderer.send('remote:reply', cid, ok, value),
    event: (name, data) => ipcRenderer.send('remote:event', name, data),
  },
  spend: {
    get: () => ipcRenderer.invoke('spend:get'),
    onUpdate: (cb) => ipcRenderer.on('spend:update', (_e, s) => cb(s)),
  },
  /** The staff and teams from last time, and saving them for next time. */
  memory: {
    load: () => ipcRenderer.invoke('memory:load'),
    save: (data) => ipcRenderer.send('memory:save', data),
  },
  /** The skills an engine has installed. */
  skills: {
    list: (engine) => ipcRenderer.invoke('skills:list', engine),
    /** Install a plugin (and its skills) an agent asked for, once the owner said yes. */
    install: (engine, plugin) => ipcRenderer.invoke('skills:install', engine, plugin),
  },
  /** The Claude plan's usage right now, as Claude Code's /usage shows it. */
  usage: { get: () => ipcRenderer.invoke('usage:get'), plan: () => ipcRenderer.invoke('usage:plan') },
  /** Pictures for messages: the image on the system clipboard, or one at a web address. */
  pictures: {
    clipboard: () => ipcRenderer.invoke('picture:clipboard'),
    fetch: (url) => ipcRenderer.invoke('picture:fetch', url),
  },
  app: {
    /** Close like the window's X button would (with the background question and the goodbye). */
    close: () => ipcRenderer.send('app:close'),
    /** The window is closing: play the goodbye, then call done(). */
    onClosing: (cb) => ipcRenderer.on('app:closing', () => cb(() => ipcRenderer.send('app:close-ready'))),
    /** Main asks how many agents are mid-job; answer with count(). */
    onWorkingQuery: (count) => ipcRenderer.on('app:working?', () => ipcRenderer.send('app:working', count())),
    /** The window was hidden to let agents finish (true) or brought back (false). */
    onBackground: (cb) => ipcRenderer.on('app:background', (_e, on) => cb(on)),
    /** The window is on screen (true) or hidden (false), whatever the reason: the office runs either way. */
    onVisible: (cb) => ipcRenderer.on('app:visible', (_e, on) => cb(on)),
    /** Everyone has finished while in the background. */
    allDone: () => ipcRenderer.send('app:all-done'),
  },
  /** Packages of work handed to an agent: files, folders or links (see electron/handoff.mjs). */
  handoff: {
    /** Where a dropped file or folder is on disk. */
    pathOf: (file) => webUtils.getPathForFile(file),
    inspect: (paths) => ipcRenderer.invoke('handoff:inspect', paths),
    create: (req) => ipcRenderer.invoke('handoff:create', req),
    pickFolder: () => ipcRenderer.invoke('handoff:pick-folder'),
    writeBrief: (folder, brief) => ipcRenderer.invoke('handoff:write-brief', folder, brief),
  },
  /** A real shell (bash in WSL on Windows) for the terminal view. */
  shell: {
    list: () => ipcRenderer.invoke('shell:list'),
    start: (id, cols, rows) => ipcRenderer.invoke('shell:start', id, cols, rows),
    close: (id) => ipcRenderer.invoke('shell:close', id),
    input: (id, text) => ipcRenderer.send('shell:input', id, text),
    resize: (id, cols, rows) => ipcRenderer.send('shell:resize', id, cols, rows),
    /** Who `claude <name>` can open: everyone's name and every team's. */
    names: (id, names) => ipcRenderer.send('shell:names', id, names),
    /** End the Claude Code session running in it (Ctrl+C in the tab). */
    stop: (id) => ipcRenderer.send('shell:stop', id),
    onData: (cb) => ipcRenderer.on('shell:data', (_e, id, data) => cb(id, data)),
    onExit: (cb) => ipcRenderer.on('shell:exit', (_e, id, code) => cb(id, code)),
  },
  agents: {
    start: (id, cfg) => ipcRenderer.invoke('agent:start', id, cfg),
    send: (id, text) => ipcRenderer.send('agent:send', id, text),
    setModel: (id, model) => ipcRenderer.send('agent:model', id, model),
    interrupt: (id) => ipcRenderer.send('agent:interrupt', id),
    stop: (id) => ipcRenderer.send('agent:stop', id),
    answer: (id, requestId, allow, input, message) => ipcRenderer.send('agent:answer', id, requestId, allow, input, message),
    prepareWork: (req) => ipcRenderer.invoke('work:prepare', req),
    resume: (engine, session, model) => ipcRenderer.invoke('agent:resume', engine, session, model),
    install: (engine, plugin) => ipcRenderer.invoke('skills:install', engine, plugin),
    onMessage: (cb) => ipcRenderer.on('agent:msg', (_e, id, msg) => cb(id, msg)),
    onTool: (cb) => ipcRenderer.on('agent:tool', (_e, cid, id, tool, args) => cb(cid, id, tool, args)),
    toolReply: (cid, ok, text) => ipcRenderer.send('agent:tool:reply', cid, ok, text),
  },
});
