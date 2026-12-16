// `lgih setup [claude|codex|agy]`: give the agents in your own terminal the
// office's tools (lgih mcp), with their own `mcp add` commands, pointing at this
// lgih by its full path so it works whatever the PATH. The app's Settings → The
// terminal does the same with a click.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Said } from './client.mjs';
import { c } from './render.mjs';

const SELF = fileURLToPath(new URL('../lgih.mjs', import.meta.url));
const SERVER = [process.execPath, SELF, 'mcp'];
const WIN = process.platform === 'win32';

const TOOLS = {
  claude: { name: 'Claude Code', cmd: 'claude', add: ['mcp', 'add', '--scope', 'user', 'letting-go', '--', ...SERVER] },
  codex: { name: 'Codex', cmd: 'codex', add: ['mcp', 'add', 'letting-go', '--', ...SERVER] },
  agy: { name: 'Antigravity', cmd: 'agy', add: ['mcp', 'add', 'letting-go', ...SERVER] },
};

export function setup(which = []) {
  const ids = !which.length || which.includes('all') ? Object.keys(TOOLS) : which.map((w) => (w === 'antigravity' ? 'agy' : w === 'claude-code' ? 'claude' : w));
  for (const id of ids) {
    const t = TOOLS[id];
    if (!t) throw new Said(`No ${id}: lgih setup claude | codex | agy`);
    try {
      // npm installs them as .cmd on Windows, which only a shell starts
      execFileSync(t.cmd, t.add, { stdio: 'pipe', shell: WIN });
      console.log(`${c.green('✓')} ${t.name} can hand work to the office now (its tools start with office_).`);
    } catch (e) {
      const said = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim();
      if (e.code === 'ENOENT') console.log(c.dim(`· ${t.name} isn’t installed here.`));
      else if (/already exists/i.test(said)) console.log(`${c.green('✓')} ${t.name} already has it.`);
      else console.log(c.red(`✗ ${t.name}: ${said.split('\n').pop() || e.message}`));
    }
  }
}
