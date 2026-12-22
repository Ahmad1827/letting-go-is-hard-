// Claude's models, kept up to date by themselves: Claude Code is asked which it
// offers once the office is open, and every few hours after that. It answers
// as it starts, without using any tokens.
import { bus } from './bus';
import type { Settings } from './agents/types';
import { claudeModels, withModels, type Refreshed } from './ui/quickadd';

const EVERY_MS = 6 * 60 * 60_000;

let settings: Settings | null = null;
bus.on('settings', (s: Settings) => (settings = s));

/** Ask now, and keep what's new; resolves once it's saved. */
export async function refreshClaude(): Promise<Refreshed> {
  if (!settings) return { models: new Map(), added: [], error: 'The office hasn’t loaded its settings yet.' };
  const r = await claudeModels(settings.engines);
  // the settings as they are now: they may have changed while Claude Code was starting
  const next = withModels(settings, r.models);
  if (next) {
    const saved = new Promise<void>((done) => {
      bus.once('settings', () => done());
      window.setTimeout(done, 5000);
    });
    bus.emit('settings:save', next);
    await saved;
  }
  return r;
}

bus.once('office:loaded', () => {
  void refreshClaude();
  window.setInterval(() => void refreshClaude(), EVERY_MS);
});
