import { bus } from '../bus';
import { addressees } from '../agents/address';
import type { Picture, Question, Team, TermEntry } from '../agents/types';
import { OWNER } from '../owner';
import { byId, el } from './dom';
import { DOT, labelOf, type AgentView, type ApprovalView } from './hud';
import { acceptPictures } from './paste';
import { md } from './terminal';

/**
 * The blackboard's chat: one person, a team or a group, as speech bubbles.
 * What they did in between (tool calls) folds into one line; the full terminal
 * is a click away. Permission questions and pitches are answered right here.
 */

/** People circled on the blackboard: only a group chat, no manager or branches (that's a team). */
export interface Group { id: string; name: string; color: number; members: string[]; /** When it was drawn: the chat starts there. */ at: number }

export type Target = { kind: 'agent' | 'team' | 'group'; id: string };

export interface ChatOffice {
  view(id: string): AgentView | undefined;
  team(id: string): Team | undefined;
  group(id: string): Group | undefined;
  approvals(): ApprovalView[];
  toast(text: string): void;
  /** The chat was opened, switched or closed. */
  shown(target: Target | null): void;
}

/** How far back the bubbles go; the terminal has the rest. */
const MAX_LINES = 400;
/** The same message to several people within this long is one bubble. */
const SAME_MS = 4000;

const heading = (group: string, names: string[]) => `[To everyone in the group “${group}”: ${names.join(', ')}]\n`;
const HEADING = /^\[To everyone in the group “[^”]*”: [^\]]*\]\n/;

/**
 * A message to people who aren't a team: each of them gets it. In a named
 * group they're told who else heard it, so they can sort it out between them.
 * "Dana, ..." or "only Rick" goes to just the people named.
 */
export function sayToEach(people: { id: string; name: string }[], text: string, pictures: Picture[] = [], group?: string) {
  const only = addressees(text, people);
  const to = only ? people.filter((p) => only.includes(p.id)) : people;
  const head = group && to.length > 1 ? heading(group, to.map((p) => p.name)) : '';
  for (const p of to) bus.emit('agent:say', { id: p.id, text: head + text, pictures });
}

/** Someone's portrait with a ring in the colour of what they're doing. */
export function face(a: AgentView, cls = '') {
  const box = el('span', `chalk-face ${cls}`);
  const img = el('img');
  img.src = a.avatar;
  img.alt = '';
  img.draggable = false;
  box.append(img);
  box.style.setProperty('--dot', DOT[a.activity]);
  return box;
}

export function initChat(office: ChatOffice) {
  const root = byId('chalk-chat');
  const head = el('header');
  const log = el('div', 'chat-log');
  const typing = el('div', 'chat-typing');
  const ask = el('div', 'chat-ask');
  const form = el('form', 'chat-form');
  const input = el('textarea');
  input.rows = 1;
  const pics = acceptPictures(input);
  const send = el('button', 'chat-send', 'Send');
  send.type = 'submit';
  const row = el('div', 'chat-row');
  row.append(input, send);
  form.append(pics.strip, row);
  root.append(head, log, typing, ask, form);

  let target: Target | null = null;
  /** What each person is writing right now. */
  const live = new Map<string, string>();
  /** Half-written messages, per chat. */
  const drafts = new Map<string, string>();
  let headKey = '', logKey = '', askKey = '';
  let quiz: { key: string; at: number; answers: Record<string, string>; picked: Set<number> } | null = null;

  const keyOf = (t: Target) => `${t.kind}:${t.id}`;

  function who(): { name: string; ids: string[]; since: number } | null {
    if (!target) return null;
    if (target.kind === 'agent') {
      const a = office.view(target.id);
      return a ? { name: a.name, ids: [a.id], since: 0 } : null;
    }
    if (target.kind === 'team') {
      const t = office.team(target.id);
      return t ? { name: t.name, ids: [t.manager, ...t.workers].filter((id) => office.view(id)), since: 0 } : null;
    }
    const g = office.group(target.id);
    return g ? { name: g.name, ids: g.members.filter((id) => office.view(id)), since: g.at } : null;
  }

  const grow = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, 160)}px`;
  };

  function open(t: Target) {
    if (target) drafts.set(keyOf(target), input.value);
    const same = target && keyOf(target) === keyOf(t);
    target = t;
    root.hidden = false;
    if (!same) {
      headKey = logKey = askKey = '';
      quiz = null;
      input.value = drafts.get(keyOf(t)) ?? '';
      pics.take();
    }
    update();
    grow();
    log.scrollTop = log.scrollHeight;
    input.focus({ preventScroll: true });
    office.shown(t);
  }

  function close() {
    if (!target) return;
    drafts.set(keyOf(target), input.value);
    target = null;
    root.hidden = true;
    office.shown(null);
  }

  function renderHead(name: string, ids: string[]) {
    const views = ids.map((id) => office.view(id)!);
    const sub = target!.kind === 'agent' ? [office.approvals().some((p) => p.id === ids[0]) || views[0].status.pitch ? 'Needs you' : labelOf(views[0]), views[0].team].filter(Boolean).join(' · ')
      : target!.kind === 'team' ? `Team · ${views[0]?.name ?? ''} leads and decides who does what`
      : `Group · ${views.map((v) => v.name).join(', ')}`;
    const key = JSON.stringify([name, sub, views.map((v) => [v.id, v.activity])]);
    if (key === headKey) return;
    headKey = key;
    const faces = el('div', 'chat-faces');
    faces.append(...views.slice(0, 4).map((v) => face(v)));
    if (views.length > 4) faces.append(el('span', 'chat-more', `+${views.length - 4}`));
    const text = el('div', 'chat-title');
    text.append(el('b', undefined, name), el('span', undefined, sub));
    text.title = sub;
    const tools = el('div', 'chat-tools');
    if (target!.kind !== 'group') {
      const term = el('button', undefined, '>_');
      term.title = 'Open the full terminal: every step they take, and the / commands';
      term.setAttribute('aria-label', 'Open the full terminal');
      term.onclick = () => target && bus.emit(target.kind === 'team' ? 'term:team' : 'term:open', target.id);
      tools.append(term);
    }
    const x = el('button', undefined, '×');
    x.title = 'Close (Esc)';
    x.setAttribute('aria-label', 'Close the chat');
    x.onclick = close;
    tools.append(x);
    head.replaceChildren(faces, text, tools);
  }

  function renderLog(ids: string[], since: number) {
    const lines: { id: string; e: TermEntry }[] = [];
    for (const id of ids) for (const e of office.view(id)!.term) if (e.t >= since) lines.push({ id, e });
    lines.sort((a, b) => a.e.n - b.e.n);
    const key = `${lines.length}|${lines[0]?.e.n}|${lines[lines.length - 1]?.e.n}`;
    if (key === logKey) return;
    const first = !logKey;
    logKey = key;
    const stick = first || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const many = target!.kind !== 'agent';
    const parts: HTMLElement[] = [];
    let last = '';
    let steps: { id: string; names: string[]; node: HTMLElement } | null = null;
    let mine: { text: string; t: number } | null = null;
    for (const { id, e } of lines.slice(-MAX_LINES)) {
      const v = office.view(id)!;
      if (e.k === 'out') continue;
      if (e.k === 'tool') {
        if (!steps || steps.id !== id) {
          steps = { id, names: [], node: el('div', 'chat-steps') };
          parts.push(steps.node);
        }
        steps.names.push(e.name);
        const kinds = [...new Set(steps.names)];
        steps.node.textContent = `${many ? `${v.name}: ` : ''}${steps.names.length} step${steps.names.length === 1 ? '' : 's'} · ${kinds.slice(0, 4).join(', ')}${kinds.length > 4 ? '…' : ''}`;
        steps.node.title = `Latest: ${e.name}(${e.arg})`;
        last = '';
        continue;
      }
      steps = null;
      if (e.k === 'note') {
        parts.push(el('div', 'chat-note', many ? `${v.name}: ${e.text}` : e.text));
        last = '';
        continue;
      }
      if (e.k === 'user' && !e.from) {
        const text = e.text.replace(HEADING, '');
        if (mine && mine.text === text && e.t - mine.t < SAME_MS) continue;
        mine = { text, t: e.t };
        const b = el('div', 'bubble mine', text);
        if (e.pics) b.append(el('div', 'bubble-pics', `${e.pics} picture${e.pics === 1 ? '' : 's'}`));
        parts.push(b);
        last = '';
        continue;
      }
      const from = e.k === 'user' ? `${e.from} → ${v.name}` : v.name;
      if (last !== from && (many || e.k === 'user')) {
        const by = el('div', 'chat-by');
        if (e.k !== 'user') by.append(face(v, 'tiny'));
        by.append(from);
        parts.push(by);
      }
      last = from;
      const b = el('div', `bubble${e.k === 'user' ? ' aside' : ''}`);
      b.append(md(e.text));
      parts.push(b);
    }
    if (!parts.length) parts.push(el('p', 'chat-empty', target!.kind === 'agent' ? 'Nothing said yet. Tell them what you need and they start on it.' : target!.kind === 'team' ? 'Give the team a job: the lead splits it up.' : 'A message here goes to everyone in the group. Start with a name to reach just one of them.'));
    log.replaceChildren(...parts);
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function renderTyping(ids: string[]) {
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const busy = ids.map((id) => office.view(id)!).filter((v) => ['thinking', 'reading', 'writing', 'running', 'talking'].includes(v.activity));
    typing.hidden = !busy.length;
    if (busy.length) {
      const writing = busy.map((v) => live.get(v.id)).find(Boolean);
      const text = busy.length === 1 ? `${busy[0].name}: ${labelOf(busy[0]).toLowerCase()}` : `${busy.map((v) => v.name).join(', ')} are working`;
      // the dots keep their rhythm: only the words change
      if (!typing.firstChild) {
        const dots = el('span', 'dots');
        dots.append(el('i'), el('i'), el('i'));
        typing.append(dots, el('span'));
      }
      typing.lastElementChild!.textContent = writing ? `${text} · ${writing.trim().split('\n').pop()!.slice(-90)}` : text;
    }
    if (stick) log.scrollTop = log.scrollHeight;
  }

  /** Whatever waits on the owner: a question, a permission, then a pitch. */
  function renderAsk(ids: string[]) {
    const p = office.approvals().find((x) => ids.includes(x.id));
    const pitcher = p ? undefined : ids.map((id) => office.view(id)!).find((v) => v.status.pitch);
    const qKey = p?.ask?.kind === 'question' ? `${p.id}|${p.detail}` : '';
    if ((quiz?.key ?? '') !== qKey) quiz = qKey ? { key: qKey, at: 0, answers: {}, picked: new Set() } : null;
    const key = p ? `${p.id}|${p.detail}|${quiz ? `${quiz.at}:${[...quiz.picked]}` : ''}` : pitcher ? `pitch|${pitcher.id}|${pitcher.status.pitch!.title}` : '';
    ask.hidden = !key;
    if (key === askKey) return;
    askKey = key;
    ask.replaceChildren();
    if (p?.ask?.kind === 'question') return renderQuestion(p, p.ask.questions);
    if (p) {
      const run = p.detail.match(/^run: ([\s\S]*)$/);
      const install = p.ask?.kind === 'install' ? p.ask : null;
      ask.append(el('b', undefined, `${p.name} ${run ? 'wants to run' : install ? 'would like a plugin' : 'needs your OK'}`), el('pre', undefined, run ? run[1] : install ? `${install.plugin}\n${install.why}` : p.detail));
      ask.append(choice('Allow', () => bus.emit('approval:resolve', { id: p.id, ok: true }), "Don't allow", () => bus.emit('approval:resolve', { id: p.id, ok: false })));
    } else if (pitcher) {
      const idea = pitcher.status.pitch!;
      ask.append(el('b', undefined, `${pitcher.name}: ${idea.title}`), el('p', undefined, idea.summary));
      const decide = (kind: 'approve' | 'reject') => bus.emit('pitch:decide', { id: pitcher.id, decision: { kind } });
      ask.append(choice('Go ahead', () => decide('approve'), 'No', () => decide('reject')));
    }
  }

  function choice(yes: string, onYes: () => void, no: string, onNo: () => void) {
    const box = el('div', 'chat-choice');
    const y = el('button', 'yes', yes), n = el('button', undefined, no);
    y.onclick = onYes;
    n.onclick = onNo;
    box.append(y, n);
    return box;
  }

  function renderQuestion(p: ApprovalView, questions: Question[]) {
    const q = questions[quiz!.at];
    ask.append(el('b', undefined, `${p.name}: ${q.question}`));
    if (questions.length > 1) ask.append(el('span', 'chat-count', `${quiz!.at + 1} of ${questions.length}`));
    const box = el('div', 'chat-options');
    q.options.forEach((o, i) => {
      const b = el('button', quiz!.picked.has(i) ? 'on' : '');
      b.append(el('span', undefined, o.label));
      if (o.description) b.append(el('small', undefined, o.description));
      if (q.multiSelect) b.setAttribute('aria-pressed', String(quiz!.picked.has(i)));
      b.onclick = () => {
        if (!q.multiSelect) return answer(o.label);
        if (!quiz!.picked.delete(i)) quiz!.picked.add(i);
        update();
      };
      box.append(b);
    });
    ask.append(box);
    if (q.multiSelect) {
      const done = el('button', 'yes', 'Answer');
      done.disabled = !quiz!.picked.size;
      done.onclick = () => answer([...quiz!.picked].sort((a, b) => a - b).map((i) => q.options[i].label).join(', '));
      ask.append(done);
    }
    ask.append(el('small', 'chat-own', 'Or type your own answer below.'));
  }

  /** Answer the question that's up; after the last one they all go over. */
  function answer(text: string) {
    const p = office.approvals().find((x) => who()?.ids.includes(x.id));
    if (!p || p.ask?.kind !== 'question' || !quiz) return;
    quiz.answers[p.ask.questions[quiz.at].question] = text;
    quiz.picked.clear();
    if (++quiz.at < p.ask.questions.length) return update();
    const answers = quiz.answers;
    quiz = null;
    askKey = '';
    ask.replaceChildren();
    ask.hidden = true;
    bus.emit('approval:answer', { id: p.id, answers });
  }

  function update() {
    if (!target) return;
    const w = who();
    // they left, or the group was rubbed out
    if (!w || !w.ids.length) return close();
    renderHead(w.name, w.ids);
    renderLog(w.ids, w.since);
    renderTyping(w.ids);
    renderAsk(w.ids);
    const p = office.approvals().find((x) => w.ids.includes(x.id));
    input.placeholder = p?.ask?.kind === 'question' ? 'Your own answer…' : target.kind === 'agent' ? `Message ${w.name}…` : `Message everyone in ${w.name}…`;
    input.setAttribute('aria-label', input.placeholder);
  }

  async function submit() {
    const w = who();
    if (!w || !target) return;
    const t = target;
    let text = input.value.trim();
    const clear = () => {
      input.value = '';
      drafts.delete(keyOf(t));
      grow();
      input.focus({ preventScroll: true });
    };
    if (quiz && text) {
      clear();
      return answer(text);
    }
    if (pics.hasPackage(text)) {
      if (t.kind === 'group') return office.toast('Hand a package to one person or a team, not a group.');
      const handoff = await pics.takeHandoff(text);
      if (!handoff) return;
      bus.emit('handoff', { id: t.kind === 'agent' ? t.id : undefined, teamId: t.kind === 'team' ? t.id : undefined, text, pictures: pics.take(), handoff });
      return clear();
    }
    const pictures = pics.take();
    if (!text && !pictures.length) return;
    text ||= 'Have a look at this picture.';
    const people = w.ids.map((id) => ({ id, name: office.view(id)!.name }));
    // an idea on the table: what's typed is "not that, do this instead"
    const pitching = t.kind === 'agent' && !!office.view(t.id)?.status.pitch;
    if (pitching) bus.emit('pitch:decide', { id: t.id, decision: { kind: 'instead', text, pictures } });
    else if (t.kind === 'agent') bus.emit('agent:say', { id: t.id, text, pictures });
    else if (t.kind === 'team') bus.emit('team:say', { id: t.id, text, pictures, only: addressees(text, people) ?? undefined });
    else sayToEach(people, text, pictures, w.name);
    clear();
    log.scrollTop = log.scrollHeight;
  }

  form.onsubmit = (e) => {
    e.preventDefault();
    void submit();
  };
  input.oninput = grow;
  input.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void submit();
  };

  // several lines can land at once: one redraw for all of them
  let due = 0;
  const soon = () => {
    if (!target || due) return;
    due = requestAnimationFrame(() => {
      due = 0;
      update();
    });
  };
  bus.on('term:line', soon);
  bus.on('term:live', ({ id, text }: { id: string; text: string | null }) => {
    if (text) live.set(id, text);
    else live.delete(id);
    soon();
  });

  root.setAttribute('aria-label', `Chat with ${OWNER}'s agents`);
  return { open, close, update, get target() { return target; } };
}
