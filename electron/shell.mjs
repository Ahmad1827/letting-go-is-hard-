import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { settings } from './settings.mjs';

/**
 * The shells in the terminal view: bash in WSL (on Windows) or on this
 * machine, each in a proper pseudo-terminal, so cd, ls, vim, top and Claude
 * Code itself all work as they would in Windows Terminal.
 *
 * Shells outlive the app. Each one is a small Python server on the Linux side
 * (Python 3 comes with WSL's Ubuntu) that holds the pseudo-terminal and
 * listens on a socket in ~/.local/state/lgih/shells; the app connects to it
 * through a second, short-lived Python relay over stdin/stdout. Closing the
 * app only ends the relays. The server is started as a detached process (on
 * Windows its own wsl.exe), so it, and WSL with it, keeps running until the
 * shell is closed in the app, or its bash exits. Reconnecting replays the
 * last of its output, then the page hears \e]7337;live\a and is up to date.
 *
 * Control messages ride in the relay's stdin: a NUL, a letter, JSON, newline;
 * a NUL that was typed is sent as two NULs.
 *
 * The shell gets a `claude` command of its own:
 * - `claude <name>` (someone in the office, or a team) prints an escape
 *   sequence the page picks up to show that person's terminal in the tab,
 *   then waits; Ctrl+C there ends it and drops back to the prompt.
 * - `claude` with anything else runs Claude Code itself in the current
 *   folder. /exit (any clean exit) or Ctrl+C in the tab ends it (the page
 *   sends Ctrl+C as a "stop" message); if it crashes, it picks the
 *   conversation back up.
 */

const RC = String.raw`
if [ -f ~/.profile ]; then . ~/.profile; elif [ -f ~/.bashrc ]; then . ~/.bashrc; fi
_lgih_norm() { printf '%s' "$*" | tr '[:upper:]' '[:lower:]' | tr -d ' _-'; }
claude() {
  local want; want=$(_lgih_norm "$@")
  if [ -n "$want" ] && grep -qxF -- "$want" "$LGIH_NAMES" 2>/dev/null; then
    printf '\033]7337;attach;%s\007' "$want"
    sleep infinity
    printf '\033]7337;attach;\007\n'
    return 0
  fi
  rm -f "$LGIH_STOP"
  printf '\033]7337;cli;1\007'
  local first=1 start code
  while :; do
    start=$SECONDS
    if [ $first = 1 ]; then command claude "$@"; else command claude --continue; fi
    code=$?
    if [ -e "$LGIH_STOP" ]; then rm -f "$LGIH_STOP"; break; fi
    # a clean exit (/exit, or --help and the like) means done; only a crash is picked back up
    if [ $code = 0 ]; then break; fi
    # gone straight away: something's wrong, don't spin
    if [ $((SECONDS - start)) -lt 3 ]; then break; fi
    first=0
    printf '\n\033[2m(Claude Code stopped unexpectedly, picking the conversation back up. /exit or Ctrl+C ends the session.)\033[0m\n'
  done
  printf '\033]7337;cli;0\007'
}
`;

const HELPER = String.raw`
import os, pty, sys, json, re, signal, struct, fcntl, termios, select, socket, base64, time
# whatever the app had open (its sockets, its lock) isn't ours to keep once it closes
try:
    os.closerange(3, os.sysconf('SC_OPEN_MAX'))
except Exception:
    pass
mode = sys.argv[1]
sid = sys.argv[2] if len(sys.argv) > 2 else ''
root = os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'), 'lgih', 'shells')
os.makedirs(root, exist_ok=True)
if sid and not re.fullmatch(r'[a-z0-9-]{1,40}', sid):
    sys.exit('bad shell id')
def files(i):
    b = os.path.join(root, i)
    sock = b + '.sock'
    if len(sock) > 100:
        # sockets can't have long paths: a very long home folder gets one in /tmp
        short = os.path.join('/tmp', 'lgih-%d' % os.getuid())
        os.makedirs(short, mode=0o700, exist_ok=True)
        sock = os.path.join(short, i + '.sock')
    return dict(sock=sock, meta=b + '.json', names=b + '.names', stop=b + '.stop', rc=b + '.rc', log=b + '.log')
def alive(i):
    try:
        with open(files(i)['meta']) as f:
            m = json.load(f)
        os.kill(m['pid'], 0)
        return m
    except Exception:
        return None
def tidy(i, keep_log=False):
    for k, p in files(i).items():
        if keep_log and k == 'log':
            continue
        try:
            os.remove(p)
        except Exception:
            pass

if mode == 'list':
    out = []
    for n in sorted(os.listdir(root)):
        if not n.endswith('.json'):
            continue
        i = n[:-5]
        m = alive(i)
        if m:
            out.append(dict(id=i, created=m.get('created', 0)))
        else:
            tidy(i)
    print(json.dumps(sorted(out, key=lambda m: m['created'])))
    sys.exit(0)

if mode == 'kill':
    m = alive(sid)
    if m:
        os.kill(m['pid'], signal.SIGTERM)
    else:
        tidy(sid)
    sys.exit(0)

if mode == 'attach':
    f = files(sid)
    c = socket.socket(socket.AF_UNIX)
    for _ in range(80):
        try:
            c.connect(f['sock'])
            break
        except OSError:
            time.sleep(0.1)
    else:
        try:
            sys.stderr.write(open(f['log']).read())
        except Exception:
            pass
        sys.exit("the shell didn't start")
    while True:
        r, _, _ = select.select([0, c], [], [])
        if 0 in r:
            data = os.read(0, 65536)
            if not data:
                break
            c.sendall(data)
        if c in r:
            data = c.recv(65536)
            if not data:
                break
            os.write(1, data)
    sys.exit(0)

# serve: hold the shell until it's closed
if alive(sid):
    sys.exit(0)
f = files(sid)
log = open(f['log'], 'w')
os.dup2(log.fileno(), 2)
try:
    os.setsid()
except Exception:
    pass
signal.signal(signal.SIGHUP, signal.SIG_IGN)
open(f['names'], 'w').close()
with open(f['rc'], 'w') as o:
    o.write(base64.b64decode(RC64).decode())
env = dict(os.environ, LGIH_NAMES=f['names'], LGIH_STOP=f['stop'], TERM='xterm-256color', COLORTERM='truecolor')
for k in [k for k in env if k.startswith(('CLAUDECODE', 'CLAUDE_CODE_')) or k == 'ELECTRON_RUN_AS_NODE']:
    env.pop(k)
pid, fd = pty.fork()
if pid == 0:
    try:
        os.chdir(os.path.expanduser('~'))
    except Exception:
        pass
    os.execvpe('bash', ['bash', '--rcfile', f['rc'], '-i'], env)

try:
    os.remove(f['sock'])
except Exception:
    pass
srv = socket.socket(socket.AF_UNIX)
srv.bind(f['sock'])
srv.listen(4)
with open(f['meta'] + '.tmp', 'w') as o:
    json.dump(dict(pid=os.getpid(), created=time.time()), o)
os.replace(f['meta'] + '.tmp', f['meta'])

KEEP = 400000
history = bytearray()
client = None
quit = False

def done(*_):
    global quit
    quit = True
signal.signal(signal.SIGTERM, done)

def resize(cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    try:
        os.killpg(os.tcgetpgrp(fd), signal.SIGWINCH)
    except Exception:
        pass

def control(kind, body):
    global quit
    msg = json.loads(body or '{}')
    if kind == 'R':
        resize(int(msg['cols']), int(msg['rows']))
    elif kind == 'N':
        with open(f['names'] + '.tmp', 'w') as o:
            o.write('\n'.join(msg['names']) + '\n')
        os.replace(f['names'] + '.tmp', f['names'])
    elif kind == 'S':
        open(f['stop'], 'w').close()
        try:
            os.killpg(os.tcgetpgrp(fd), signal.SIGTERM)
        except Exception:
            pass
    elif kind == 'K':
        quit = True

pending = b''
def feed(data):
    global pending
    buf = pending + data
    out = bytearray()
    i = 0
    while i < len(buf):
        b = buf[i]
        if b != 0:
            out.append(b)
            i += 1
            continue
        if i + 1 >= len(buf):
            break
        if buf[i + 1] == 0:
            out.append(0)
            i += 2
            continue
        end = buf.find(b'\n', i)
        if end < 0:
            break
        try:
            control(chr(buf[i + 1]), buf[i + 2:end].decode())
        except Exception:
            pass
        i = end + 1
    pending = bytes(buf[i:])
    if out:
        os.write(fd, bytes(out))

def drop():
    global client, pending
    if client:
        try:
            client.close()
        except Exception:
            pass
    client = None
    pending = b''

try:
    while not quit:
        watch = [fd, srv] + ([client] if client else [])
        try:
            r, _, _ = select.select(watch, [], [], 1)
        except InterruptedError:
            continue
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            history.extend(data)
            if len(history) > KEEP:
                cut = history.find(b'\n', len(history) - KEEP)
                del history[:cut + 1 if cut >= 0 else len(history) - KEEP]
            if client:
                try:
                    client.sendall(data)
                except OSError:
                    drop()
        if srv in r:
            c, _ = srv.accept()
            # one app at a time: the newest one gets it
            drop()
            client = c
            try:
                client.sendall(bytes(history) + b'\x1b]7337;live\x07')
            except OSError:
                drop()
        if client and client in r:
            try:
                data = client.recv(65536)
            except OSError:
                data = b''
            if data:
                feed(data)
            else:
                drop()
finally:
    drop()
    try:
        os.killpg(pid, signal.SIGHUP)
    except Exception:
        pass
    try:
        os.kill(pid, signal.SIGHUP)
    except Exception:
        pass
    tidy(sid)
`;

const code = () => {
  const src = HELPER.replace('RC64', JSON.stringify(Buffer.from(RC).toString('base64')));
  // through wsl.exe the program text travels as one argument: base64 keeps it free of quotes and newlines
  return `import base64;exec(base64.b64decode('${Buffer.from(src).toString('base64')}').decode())`;
};

/**
 * Which WSL system to open: the one the projects folder lives in, or else the
 * first that isn't Docker Desktop's (which is often the default, and has no
 * Python or bash).
 */
let picked = null;
async function distro() {
  const m = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)/i.exec(settings().projectsRoot ?? '');
  if (m) return m[1];
  if (picked) return picked;
  const list = await new Promise((resolve) =>
    execFile('wsl.exe', ['-l', '-q'], { encoding: 'utf16le', timeout: 8000, windowsHide: true }, (err, out) => resolve(err ? '' : out)));
  picked = list.split(/\r?\n/).map((d) => d.replace(/\0/g, '').trim()).find((d) => d && !d.startsWith('docker-desktop')) ?? null;
  return picked;
}

/** The command that runs the helper in `mode` (serve, attach, list, kill), or an error. */
async function helper(mode, id = '') {
  const args = ['-u', '-c', code(), mode, ...(id ? [id] : [])];
  if (process.platform !== 'win32') return { file: 'python3', args };
  const d = await distro();
  if (!d) return { error: 'no Linux system found in WSL (only Docker Desktop\'s). Install Ubuntu with: wsl --install' };
  return { file: 'wsl.exe', args: ['-d', d, '--cd', '~', '-e', '/usr/bin/env', 'python3', ...args] };
}

/** wsl.exe complains about every Windows PATH entry it can't map (a missing D: drive...): not worth showing. */
const noise = /^wsl: Failed to translate .*$\r?\n?/gm;
/** Text from outside the terminal has bare newlines; a terminal needs \r\n. */
const crlf = (s) => s.replace(noise, '').replace(/\r?\n/g, '\r\n');

const frame = (kind, msg) => Buffer.from(`\0${kind}${JSON.stringify(msg)}\n`);
const validId = (id) => typeof id === 'string' && /^[a-z0-9-]{1,40}$/.test(id);

export function setupShell(ipcMain, getWin) {
  /** The relays to the shells this window is showing. */
  const relays = new Map();
  const send = (...args) => {
    const win = getWin();
    if (win && !win.isDestroyed()) win.webContents.send(...args);
  };

  /** The shells still running, oldest first (from earlier runs of the app too). */
  ipcMain.handle('shell:list', async () => {
    const h = await helper('list');
    if (h.error) return { ok: false, error: h.error, shells: [] };
    return new Promise((resolve) =>
      execFile(h.file, h.args, { timeout: 15000, windowsHide: true }, (err, out, errOut) => {
        try {
          resolve({ ok: true, shells: JSON.parse(out.trim().split(/\r?\n/).pop() || '[]') });
        } catch {
          resolve({ ok: false, error: crlf(String(errOut || err?.message || 'no answer')).trim(), shells: [] });
        }
      }));
  });

  /** Connect to shell `id`, starting it first if it isn't running. */
  ipcMain.handle('shell:start', async (_e, id, cols, rows) => {
    if (!validId(id)) return { ok: false, error: 'bad shell id' };
    relays.get(id)?.kill();
    const serve = await helper('serve', id);
    if (serve.error) return { ok: false, error: serve.error };
    try {
      // its own process (and on Windows its own wsl.exe), so it carries on once the app has closed
      spawn(serve.file, serve.args, { cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch (e) {
      return { ok: false, error: e.message };
    }
    const attach = await helper('attach', id);
    let p;
    try {
      p = spawn(attach.file, attach.args, { cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    relays.set(id, p);
    p.stdin.write(frame('R', { cols, rows }));
    p.stdout.on('data', (b) => send('shell:data', id, new Uint8Array(b)));
    p.stderr.on('data', (b) => {
      const text = crlf(b.toString());
      if (text) send('shell:data', id, new TextEncoder().encode(text));
    });
    p.on('error', (e) => send('shell:data', id, new TextEncoder().encode(`\r\n${e.message}\r\n`)));
    p.on('exit', (code) => {
      if (relays.get(id) !== p) return;
      relays.delete(id);
      send('shell:exit', id, code);
    });
    p.stdin.on('error', () => {});
    return { ok: true };
  });

  /** Close a shell for good: its bash and whatever runs in it end. */
  ipcMain.handle('shell:close', async (_e, id) => {
    if (!validId(id)) return;
    const p = relays.get(id);
    relays.delete(id);
    if (p) {
      p.stdin.write(frame('K', {}));
      setTimeout(() => p.kill(), 1500);
    }
    // and in case it wasn't connected
    const h = await helper('kill', id);
    if (!h.error) execFile(h.file, h.args, { timeout: 15000, windowsHide: true }, () => {});
  });
  ipcMain.on('shell:input', (_e, id, text) => {
    // a typed NUL is doubled so it isn't read as a control message
    relays.get(id)?.stdin.write(Buffer.from(String(text).replace(/\0/g, '\0\0')));
  });
  ipcMain.on('shell:resize', (_e, id, cols, rows) => relays.get(id)?.stdin.write(frame('R', { cols, rows })));
  ipcMain.on('shell:names', (_e, id, names) => relays.get(id)?.stdin.write(frame('N', { names })));
  ipcMain.on('shell:stop', (_e, id) => relays.get(id)?.stdin.write(frame('S', {})));
  // closing the app only lets go of the shells: they keep running for next time
  return { stopAll: () => relays.forEach((p) => p.kill()) };
}
