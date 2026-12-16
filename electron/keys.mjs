// API keys for the providers, encrypted with the system's keychain (Electron's
// safeStorage) and kept apart from settings.json. They stay in the main
// process: the page only learns whether there is one and how it ends.
import { app, safeStorage } from 'electron';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';

const file = () => path.join(app.getPath('userData'), 'keys.json');
let keys = null;

function load() {
  if (keys) return keys;
  try {
    keys = JSON.parse(readFileSync(file(), 'utf8'));
  } catch {
    keys = {};
  }
  return keys;
}

async function save() {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), JSON.stringify(keys), { mode: 0o600 });
}

/** The key for an engine, or ''. */
export function keyOf(engineId) {
  const k = load()[engineId];
  if (!k) return '';
  try {
    return k.enc ? safeStorage.decryptString(Buffer.from(k.enc, 'base64')) : k.plain ?? '';
  } catch {
    // encrypted on another machine or by another login: as good as none
    return '';
  }
}

/** Keep (or with '' forget) an engine's key. */
export async function setKey(engineId, key) {
  load();
  key = String(key ?? '').trim();
  if (!key) delete keys[engineId];
  else if (safeStorage.isEncryptionAvailable()) keys[engineId] = { enc: safeStorage.encryptString(key).toString('base64') };
  else keys[engineId] = { plain: key };
  await save();
  return keyInfo(engineId);
}

/** What the page may know: is there a key, its last four characters, and how safely it's kept. */
export function keyInfo(engineId) {
  const key = keyOf(engineId);
  const entry = load()[engineId];
  // on Linux without a keyring, Electron's "encryption" is a fixed key: say so
  const backend = process.platform === 'linux' && safeStorage.getSelectedStorageBackend ? safeStorage.getSelectedStorageBackend() : '';
  const weak = !!entry && (!entry.enc || backend === 'basic_text');
  return { set: !!key, ends: key ? key.slice(-4) : '', weak };
}

/** An engine was removed: its key goes too. */
export async function forgetKeys(keep) {
  load();
  let changed = false;
  for (const id of Object.keys(keys)) {
    if (keep.has(id)) continue;
    delete keys[id];
    changed = true;
  }
  if (changed) await save();
}
