// Checks signing in from Settings (electron/agents.mjs): what the sign-in
// prints (the page to open, a code to type) comes out line by line as it
// comes, a sign-in waiting for the browser can be cancelled, Codex's sign-in
// with a code asks for --device-auth, and the answer says whether it worked.
// A made-up `codex` stands in: nothing signs in anywhere. Inside Electron:
//   npx electron scripts/signin-check.mjs
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, ipcMain } from 'electron';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lgih-signin-check-'));
app.setPath('userData', tmp);

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? '  ok ' : '  FAIL'}  ${what}${ok ? '' : `\n        got: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};

app.whenReady().then(async () => {
  if (process.platform === 'win32') {
    console.log('skipped on Windows (the stand-in codex is a shell script)');
    return app.exit(0);
  }
  const { loadSettings } = await import('../electron/settings.mjs');
  const { setupAgents } = await import('../electron/agents.mjs');
  await loadSettings();
  const agents = setupAgents(ipcMain, () => null, { envFor: () => ({}) }, null);

  // a codex that prints its page (in colour, in pieces), then waits for the browser, or with --device-auth a code, then signs in
  const fake = path.join(tmp, 'codex');
  const args = path.join(tmp, 'args');
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$@" > ${JSON.stringify(args)}
if [ "$2" = "--device-auth" ]; then
  printf 'Open \\033[94mhttps://auth.example.com/codex/device\\033[0m\\nEnter this code: \\033[1mABCD-1234\\033[0m\\n'
  sleep 0.3
  echo "Successfully logged in"
  exit 0
fi
printf 'Starting local login server on http://localhost:1455.\\nIf your browser did not open, navigate to this URL to authenticate:\\n\\nhttps://auth.example.com/oauth/authorize?'
sleep 0.2
printf 'state=xyz\\n'
sleep 30
`,
    { mode: 0o755 },
  );
  const eng = { id: 'codex-check', name: 'Codex', command: fake, env: {}, runner: 'codex', auth: 'plan', models: [] };

  // the browser sign-in: its lines come out, and cancelling stops it
  let lines = [];
  const waiting = agents.signIn(eng, { onLine: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 1200));
  check(lines.includes('https://auth.example.com/oauth/authorize?state=xyz'), 'the page to open comes out whole, even printed in pieces', lines);
  check(lines.length === 3 && !lines.some((l) => !l.trim()), 'one line each, blank ones left out', lines);
  const again = await agents.signIn(eng, { onLine: () => {} });
  check(!again.ok && /cancel it first/.test(again.error), 'a second sign-in while one waits says so', again);
  check(agents.cancelSignIn() === true, 'a waiting sign-in can be cancelled');
  const r = await waiting;
  check(!r.ok && r.error === 'cancelled', 'and then it says it was cancelled', r);
  check(agents.cancelSignIn() === false, 'with nothing waiting, there’s nothing to cancel');

  // with a code: --device-auth, the code comes out without its colours, and it signs in
  lines = [];
  const coded = await agents.signIn(eng, { device: true, onLine: (l) => lines.push(l) });
  const { readFileSync } = await import('node:fs');
  check(readFileSync(args, 'utf8').trim() === 'login --device-auth', 'Sign in with a code runs codex login --device-auth', readFileSync(args, 'utf8'));
  check(lines.includes('Open https://auth.example.com/codex/device') && lines.includes('Enter this code: ABCD-1234'), 'the page and the code come out, without terminal colours', lines);
  check(coded.ok === true, 'and it says it worked', coded);

  rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} failed` : '\nAll good');
  app.exit(failed ? 1 : 0);
});
