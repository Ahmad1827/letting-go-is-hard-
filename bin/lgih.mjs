#!/usr/bin/env node
// lgih: your Letting Go Is Hard office, from the terminal. The app has to be
// running; this talks to it (see lib/client.mjs). `lgih help` says what it does.
import { connect, Said } from './lib/client.mjs';
import { reach, startOffice } from './lib/start.mjs';
import { HELP, parse, run } from './lib/commands.mjs';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { c, resumeLines } from './lib/render.mjs';

/** This lgih's version: the app's it came with. */
function version() {
  for (const p of ['../package.json', './version.json']) {
    try {
      return JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')).version;
    } catch {
      // try the next
    }
  }
  return 'dev';
}

/** The version this lgih started as: the app may put a newer one in its place while it runs. */
const STARTED_AS = version();

/**
 * Run again as the lgih now on disk, and end as it ends. Starting the office
 * brings lgih up to the app's version, under this one's feet: the files this one
 * hasn't loaded yet are the new ones, and new and old don't mix.
 */
function again() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
    p.on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 0)));
    p.on('error', () => resolve(1));
  });
}

async function main() {
  const { words, flags } = parse(process.argv.slice(2));
  const [cmd = '', ...rest] = words;
  if (flags.help || flags.h || cmd === 'help') return console.log(HELP);
  // nothing to ask the office: the agents on this computer get its tools
  if (cmd === 'setup') {
    const { setup } = await import('./lib/setup.mjs');
    return setup(words.slice(1));
  }
  // an MCP server for another agent: it connects to the office for each request, so the app can come and go
  if (cmd === 'mcp') {
    const { serveMcp } = await import('./lib/mcp.mjs');
    return serveMcp(version());
  }
  // on its own in a terminal: the console; piped, there's nothing to type into
  if (!cmd && !process.stdin.isTTY) return console.log(HELP);
  const say = (text) => console.error(c.dim(text));

  if (cmd === 'start') {
    try {
      (await connect()).close();
      return console.log(c.dim('The office is already running.'));
    } catch (e) {
      if (!(e instanceof Said) || !e.closed) throw e;
    }
    (await startOffice(say)).close();
    return console.log(`${c.green('✓')} The office is running in the background. lgih talks to it; lgih show opens its window.`);
  }
  if (cmd === 'quit' || cmd === 'stop-office') {
    let office;
    try {
      office = await connect();
    } catch (e) {
      if (e instanceof Said && e.closed) return console.log(c.dim('The office isn’t running.'));
      throw e;
    }
    // everyone's conversation, to pick up in a terminal: the way a harness says it when you leave
    const resumes = await office.call('resume', {}).catch(() => []);
    const r = await office.call('quit', { finish: !!flags.finish });
    office.close();
    if (resumes.length) console.log(resumeLines(resumes));
    return console.log(
      r.finishing
        ? `${c.green('✓')} ${r.finishing} ${r.finishing === 1 ? 'agent finishes their job' : 'agents finish their jobs'} in the background, then the office closes by itself.`
        : `${c.green('✓')} The office is closing. Everyone picks up where they were next time.`,
    );
  }

  // not running: start it (unless asked not to)
  const office = await reach({ start: !flags['no-start'], say });
  // the office that answered brought lgih up to its version: carry on as that one
  if (version() !== STARTED_AS) {
    office.close();
    process.exitCode = await again();
    return;
  }
  if (!cmd) {
    const { startConsole } = await import('./lib/console.mjs');
    office.following = true;
    return startConsole(office);
  }
  try {
    await run(office, cmd, rest, flags);
  } finally {
    // following goes on until Ctrl+C (or the app closes)
    if (!office.following) office.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Said ? c.red(e.message) : e);
  process.exitCode = 1;
});

