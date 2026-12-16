#!/usr/bin/env node
// lgih: your Letting Go Is Hard office, from the terminal. The app has to be
// running; this talks to it (see lib/client.mjs). `lgih help` says what it does.
import { connect, Said } from './lib/client.mjs';
import { HELP, parse, run } from './lib/commands.mjs';
import { readFileSync } from 'node:fs';
import { c } from './lib/render.mjs';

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
  const office = await connect();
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

