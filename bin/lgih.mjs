#!/usr/bin/env node
// lgih: your Letting Go Is Hard office, from the terminal. The app has to be
// running; this talks to it (see lib/client.mjs). `lgih help` says what it does.
import { connect, Said } from './lib/client.mjs';
import { HELP, parse, run } from './lib/commands.mjs';
import { c } from './lib/render.mjs';

async function main() {
  const { words, flags } = parse(process.argv.slice(2));
  const [cmd = '', ...rest] = words;
  if (flags.help || flags.h || cmd === 'help') return console.log(HELP);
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

