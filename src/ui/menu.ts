// A small menu at the mouse, and the one that deletes a team.
import { bus } from '../bus';
import type { Team } from '../agents/types';
import { el } from './dom';

/** A small menu at the mouse; closes on a click elsewhere or Esc. */
export function popMenu(items: HTMLElement[], x: number, y: number) {
  document.getElementById('deck-menu')?.remove();
  const menu = el('div', 'deck-menu');
  menu.id = 'deck-menu';
  menu.setAttribute('role', 'menu');
  menu.append(...items);
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  const away = (e: Event) => {
    if (e instanceof KeyboardEvent ? e.key !== 'Escape' : menu.contains(e.target as Node)) return;
    menu.remove();
    window.removeEventListener('pointerdown', away, true);
    window.removeEventListener('keydown', away, true);
  };
  window.addEventListener('pointerdown', away, true);
  window.addEventListener('keydown', away, true);
  return menu;
}

export function menuButton(label: string, act: () => void) {
  const b = el('button', undefined, label);
  b.onclick = () => {
    document.getElementById('deck-menu')?.remove();
    act();
  };
  return b;
}

/** A menu item that asks once ("Sure?") before it acts. */
export function sureButton(label: string, title: string, act: () => void) {
  const b = el('button', 'danger', label);
  b.title = title;
  let sure = false;
  b.onclick = () => {
    if (!sure) {
      sure = true;
      b.textContent = `Sure? ${label}`;
      return;
    }
    document.getElementById('deck-menu')?.remove();
    act();
  };
  return b;
}

/** The two ways to delete a team: its people stay, or they go too. Picking one does it. */
export function deleteTeamMenu(team: Team, x: number, y: number) {
  const n = 1 + team.workers.length;
  const keep = menuButton(`Delete ${team.name}, keep its people`, () => bus.emit('team:delete', { id: team.id, people: false }));
  keep.title = 'What the team is doing stops. Everyone goes back to working on their own; their branches stay.';
  const all = menuButton(`Delete ${team.name} and let ${n === 1 ? 'its manager' : n === 2 ? 'both people' : `all ${n} people`} go`, () => bus.emit('team:delete', { id: team.id, people: true }));
  all.className = 'danger';
  all.title = 'What the team is doing stops, and everyone on it packs up and leaves. Their branches stay.';
  const menu = popMenu([keep, all, menuButton('Cancel', () => {})], x, y);
  keep.focus();
  return menu;
}

/** A button that opens that menu under itself. */
export function deleteTeamButton(team: () => Team | undefined, cls = 'small', label = '✕ Delete') {
  const b = el('button', cls, label);
  b.type = 'button';
  b.title = 'Delete this team';
  b.onclick = (e) => {
    e.stopPropagation();
    const t = team();
    const r = b.getBoundingClientRect();
    if (t) deleteTeamMenu(t, r.left, r.bottom + 2);
  };
  return b;
}
