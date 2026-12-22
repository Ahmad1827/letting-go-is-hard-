// The blackboard, worked with a real mouse and keyboard on simulated staff in a
// throwaway profile: npm run build, then npx electron scripts/chalk-check.mjs
// (SHOTS=<folder> keeps screenshots).
import { app, BrowserWindow } from 'electron';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

app.setPath('userData', mkdtempSync(path.join(tmpdir(), 'lgih-chalk-')));
const page = path.join(import.meta.dirname, '../dist/index.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, more = '') => {
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${what}${!ok && more !== '' ? `: ${JSON.stringify(more)}` : ''}`);
};

async function main() {
  const win = new BrowserWindow({ width: 1440, height: 880, show: true, webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('console-message', (e) => {
    if (e.level === 'error') check(false, 'no errors on the page', e.message);
  });
  const js = (code) => wc.executeJavaScript(code);
  const until = async (code, ms = 12000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) {
      const v = await js(code);
      if (v) return v;
    }
    return false;
  };
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    await sleep(380);
    writeFileSync(path.join(process.env.SHOTS, `${name}.png`), (await wc.capturePage()).toPNG());
  };
  const mouse = (type, x, y, o = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, ...o });
  const click = async (x, y, o = {}) => {
    mouse('mouseMove', x, y, o);
    mouse('mouseDown', x, y, o);
    mouse('mouseUp', x, y, o);
    if (o.button === 'right') mouse('contextMenu', x, y, o);
    await sleep(80);
  };
  const drag = async (a, b, o = {}) => {
    mouse('mouseMove', a.x, a.y, o);
    mouse('mouseDown', a.x, a.y, o);
    for (let i = 1; i <= 8; i++) {
      mouse('mouseMove', a.x + ((b.x - a.x) * i) / 8, a.y + ((b.y - a.y) * i) / 8, { ...o, modifiers: [...(o.modifiers ?? []), 'leftButtonDown'] });
      await sleep(16);
    }
    mouse('mouseUp', b.x, b.y, o);
    await sleep(420);
  };
  const key = async (keyCode, char = false) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    if (char) wc.sendInputEvent({ type: 'char', keyCode });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
    await sleep(80);
  };
  const type = async (text) => {
    await wc.insertText(text);
    await sleep(40);
  };
  const at = (sel) => js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,l:r.x,t:r.y,w:r.width,h:r.height}})()`);
  const card = (id) => at(`.chalk-card[data-id="${id}"]`);
  const ids = () => js(`[...document.querySelectorAll('.chalk-card[data-id]')].map(e=>e.dataset.id)`);
  const menu = async (text) => {
    const p = await js(`(()=>{const b=[...document.querySelectorAll('#deck-menu button')].find(b=>b.textContent.includes(${JSON.stringify(text)}));if(!b)return null;const r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    if (!p) return check(false, `the menu offers “${text}”`, await js(`document.querySelector('#deck-menu')?.innerText ?? 'no menu'`));
    await click(p.x, p.y);
  };
  const store = () => js(`JSON.parse(localStorage.getItem('lgih.chalk'))`);

  await win.loadFile(page);
  await key('b');
  check(await js(`!document.querySelector('#chalk').hidden`), 'B opens the blackboard');
  await shot('1-empty');
  check(await until(`document.querySelectorAll('.chalk-card[data-id]').length === 3`, 20000), 'everyone in the office is on it');

  // a clear corner, well away from the cards
  await click(250, 640, { button: 'right' });
  await shot('2-menu');
  await menu('Add agent');
  check(await until(`document.querySelectorAll('.chalk-card[data-id]').length === 4`), 'right-click adds an agent');
  const all = await ids();
  const added = all[all.length - 1];
  const put = await card(added);
  check(Math.hypot(put.x - 250, put.y - 640) < 60, 'where the mouse was', put);
  for (let i = 0; i < 3; i++) {
    const b = await at('#chalk-tools .yes');
    await click(b.x, b.y);
  }
  check(await until(`document.querySelectorAll('.chalk-card[data-id]').length === 7`, 20000), '+ Agent adds more');
  await js(`[...document.querySelectorAll('#chalk-tools button')].find(b=>b.textContent==='Tidy up').click()`);
  await sleep(420);
  await shot('3-people');

  // drag one
  const people = await ids();
  const before = await card(people[6]);
  await drag(before, { x: before.x + 90, y: before.y + 70 });
  const after = await card(people[6]);
  check(Math.abs(after.x - before.x - 90) < 4 && Math.abs(after.y - before.y - 70) < 4, 'a card goes where it’s dragged', { before, after });

  // shift-click three, group them
  const shift = { modifiers: ['shift'] };
  for (const id of people.slice(0, 3)) {
    const p = await card(id);
    await click(p.x, p.y, shift);
  }
  check((await js(`document.querySelectorAll('.chalk-card.picked').length`)) === 3, 'shift-click selects three');
  await shot('4-selected');
  let b = await at('#chalk-pick .yes');
  await click(b.x, b.y);
  await sleep(400);
  await js(`document.querySelector('.ring-rename')?.select()`);
  await type('Website');
  await key('Enter');
  check((await js(`document.querySelector('.chalk-ring.group .ring-name')?.textContent`)) === 'Website', 'a group, named on the board');
  await sleep(300);
  let g = (await store()).groups[0];
  check(g?.members.length === 3 && people.slice(0, 3).every((id) => g.members.includes(id)), 'with those three in it', g);
  await shot('5-group');

  // message the group
  b = await at('.chalk-ring.group .ring-name');
  await click(b.x, b.y);
  await sleep(320);
  await type('Say hi to each other');
  await key('Enter');
  check(await until(`document.querySelectorAll('#chalk-chat .bubble.mine').length === 1`), 'a message to the group is one bubble');
  check((await js(`document.querySelector('#chalk-chat .bubble.mine')?.textContent`)) === 'Say hi to each other', 'with only what was typed');
  check(await until(`document.querySelectorAll('#chalk-chat .chat-note').length >= 3`, 6000), 'and all three answer in it');
  await shot('6-group-chat');
  await key('Escape');
  check(await js(`document.querySelector('#chalk-chat').hidden`), 'Esc closes the chat');

  // one more into the group, and one out of it
  const ring = await at('.chalk-ring.group');
  await drag(await card(people[3]), { x: ring.l + ring.w - 30, y: ring.t + ring.h - 30 });
  await sleep(250);
  g = (await store()).groups[0];
  check(g.members.includes(people[3]), 'dropped on a group, they join it', g.members);
  await js(`[...document.querySelectorAll('#chalk-tools button')].find(b=>b.textContent==='Tidy up').click()`);
  await sleep(420);
  const r2 = await at('.chalk-ring.group');
  const from = await card(people[3]);
  await drag(from, { x: Math.min(1380, r2.l + r2.w + 260), y: from.y + 40 });
  await sleep(250);
  g = (await store()).groups[0];
  check(!g.members.includes(people[3]), 'dragged well clear, they leave it', g.members);

  // drag the whole circle
  const c0 = await card(people[0]);
  const rr = await at('.chalk-ring.group');
  await drag({ x: rr.l + rr.w / 2, y: rr.t + rr.h - 10 }, { x: rr.l + rr.w / 2 + 40, y: rr.t + rr.h + 40 });
  const c1 = await card(people[0]);
  check(Math.abs(c1.x - c0.x - 40) < 4 && Math.abs(c1.y - c0.y - 50) < 4, 'dragging the circle takes everyone along', { c0, c1 });

  // one person's chat
  const p5 = await card(people[5]);
  await click(p5.x, p5.y);
  await sleep(320);
  await type('What are you up to?');
  await key('Enter');
  check(await until(`[...document.querySelectorAll('#chalk-chat .bubble.mine')].some(b=>b.textContent==='What are you up to?')`), 'a click on a card opens their chat');
  await shot('7-chat');
  await key('Escape');

  // turn the group into a team
  b = await at('.chalk-ring.group .ring-name');
  await click(b.x, b.y, { button: 'right' });
  await menu('Make it a team');
  await sleep(80);
  await js(`[...document.querySelectorAll('#deck-menu button')][0].click()`);
  check(await until(`document.querySelector('.chalk-ring.team .ring-name')?.textContent === 'Website' && !document.querySelector('.chalk-ring.group')`), 'a group becomes a team');
  await sleep(350);
  await shot('8-team');

  // zoom, let someone go
  const z0 = await js(`document.querySelector('#chalk-tools .zoom').textContent`);
  wc.sendInputEvent({ type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: -240, canScroll: true });
  await sleep(150);
  check((await js(`document.querySelector('#chalk-tools .zoom').textContent`)) !== z0, 'the wheel zooms');
  await js(`[...document.querySelectorAll('#chalk-tools button')].find(b=>b.textContent==='Show all').click()`);
  await sleep(350);
  const p6 = await card(people[6]);
  await click(p6.x, p6.y, { button: 'right' });
  await menu('go');
  await menu('Sure?');
  check(await until(`!document.querySelector('.chalk-card[data-id="${people[6]}"]')`), 'let go, they’re off the board');

  check((await js(`document.querySelectorAll('.term-win').length`)) === 0, 'no click reached the office underneath');

  // the other views
  await key('t');
  check(await js(`document.querySelector('#chalk').hidden && !document.querySelector('#deck').hidden`), 'T swaps to the terminals');
  await key('b');
  check(await js(`!document.querySelector('#chalk').hidden && document.querySelector('#deck').hidden`), 'B swaps back');
  await sleep(300);
  // someone on the team stands where they were put, after a restart too
  const p1 = await card(people[1]);
  await drag(p1, { x: p1.x + 60, y: p1.y - 20 });
  await sleep(250);
  const spots = JSON.stringify((await store()).spots);
  await win.loadFile(page);
  check(await until(`!document.querySelector('#chalk').hidden`), 'it’s the view the app reopens in');
  check(await until(`document.querySelectorAll('.chalk-card[data-id]').length === 6`), 'with everyone on it');
  await sleep(1500);
  const now = JSON.stringify((await store()).spots);
  check(now === spots, 'right where they were', { spots, now });
}

app.whenReady().then(main).catch((e) => {
  failed++;
  console.error(e);
}).finally(() => {
  console.log(failed ? `${failed} failed` : 'all good');
  app.exit(failed ? 1 : 0);
});
