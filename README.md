# Letting Go Is Hard

A 2D pixel-art workspace for AI agents, set in a 1990s office on the 88th floor
of the World Trade Center. Every agent is an employee: you see what it's doing by
where it walks, and it comes to your desk when it needs permission.

It's a desktop app (Electron).

```
npm install
npm run dev          # opens the app window with hot reload
npm start            # builds and runs the app
npm run dist:win     # Windows build: release/Letting Go Is Hard-<version>-win.zip
npm run dist:linux   # Linux AppImage
```

`npm run dist:win-installer` makes a Setup .exe, but it must be run on Windows
(or on Linux with Wine installed).

## How agents work

New hires sit **idle** until you give them something to do: message them, or tick
**Come up with ideas** in their panel (or type `/ideas on` in their terminal). Ticked,
they loop through the cycle below on their own, but only once you've left them with nothing
to do for 5 minutes (change it under *Settings → Pace & usage*); a message from you in that time
puts them to work on that instead.

Looking for an idea is kept cheap: it runs on Haiku by default (*Settings → Pace & usage*), in a
lean session with no MCP servers, subagents, skills or web searches, and the agent is handed a summary
of every project so it reads a few files instead of exploring. Approved work runs on the
agent's own model with everything.

**Pace & usage** (in *Settings*) trades how hard and fast everyone works against how much of
your plan it uses. Pick your **plan** (Pro, Max 5x, Max 20x or an API key; the first time it's
read from Claude Code's login) and a **style**, and every knob is set to suit both. Change any
knob yourself and it becomes *Custom*.

The styles, as they are on Max 5x:

| | Minimize | Normal (default) | 24/7 | Full speed |
|---|---|---|---|---|
| Approved work thinks at | medium effort | the model's own | medium | the model's own |
| Answers, replies, looking for ideas | low effort | medium | low | the model's own |
| Everyone works lean (reads only what they need, no subagents, one effort level lower) | yes | no | no | no |
| Workers with no model picked use | Haiku | Sonnet | Sonnet | Claude Code's default |
| Match the model and effort to the job | yes | yes | yes | no |
| Large jobs use | their usual model | their usual model | their usual model | their usual model |
| Approved work may start subagents | no | yes | no | yes |
| Approved work loads your MCP servers | no | yes | no | yes |
| Fresh conversation past | 60k tokens | 100k | 60k | 200k |
| Messages to colleagues per person per 10 min | 3 | 6 | 4 | 12 |
| Pitch after this long with nothing to do | 30 min | 5 min | 15 min | 2 min |
| Look for ideas with | Haiku | Haiku | Haiku | their own model |
| Pacer | pause before a limit | pause before a limit | spread evenly | pause before a limit |

On **Pro** conversations are shorter, there are fewer messages and Normal has no subagents. On **Max 20x** Normal keeps longer conversations, 24/7 runs at full effort with
everything on, and large jobs in both go to Opus 5.6. With an **API key** there are no usage windows: the pacer
keeps to the spending cap instead (below).

**The pacer** watches your plan's usage windows (5-hour, weekly, and weekly per model):

- *Pause before a limit*: at 85% of the 5-hour window (90% of a weekly one) nobody starts looking
  for ideas; at 92% (96%) whoever is working goes on hold, keeping their job and conversation, and
  they all get back to work by themselves when the window resets.
- *Spread evenly (24/7)*: the usage is spread over each window, so halfway through the week about
  half of it is used. Ahead of that line the office slows down (nobody looks for ideas), well ahead
  of it whoever is working goes on hold until the line catches up. The work never stops for hours
  at a hard limit; on Pro that means one agent working in short stretches around the clock.

When the pacer pauses the office, whoever is mid-job finishes the step they're on, commits what
works and writes a handover note before going on hold, rather than being cut off halfway. After a
pause of an hour or more they carry on from the note in a fresh conversation, since re-reading one
that has dropped out of the prompt cache costs the whole conversation again.

Reopening someone the pacer held lets them carry on through that pause. The usage panel says
what the pacer is doing and until when, and where the last 7 days' usage went, by kind of work
and by model.

**The spending cap** (*Pace & usage*, a daily and a monthly amount in dollars) is for engines paid
by the token: anything on an API key (Claude, Codex, Antigravity, Gemini CLI) and the gateway's providers (below). The pacer treats it like a plan's
window: *pause before a limit* slows down at 80% of it and puts whoever is working on hold at 90%,
*spread evenly* spreads it over the day and the month. Past the cap nothing more is spent: the
gateway refuses another provider's calls and a Claude engine on an API key isn't started, and
everyone it holds gets back to work by themselves at midnight (or on the 1st). Each limit only
holds the agents it applies to: the plan's windows hold the people on your plan, the cap holds
the people on engines paid by the token, and a model on this computer is never held. The usage
panel shows today's and this month's spending against the cap, and what it went on by model.

**Keeping idle agents' caches warm** (*Pace & usage*, off by default) is for agents on Claude Code.
Their conversation is cached at Anthropic for an hour; an agent idle for longer comes back to a
cold cache, and their next step writes the whole conversation again at twice the input price.
With this on, their Claude Code runs through a relay on this computer that passes everything to
Anthropic untouched (with their own login) and keeps their last step. 55 minutes after it (you
pick, up to 58), the relay sends that step again, word for word, for a single token: that only
reads the cache, at a twentieth to a tenth of the input price by model, and the hour starts over.
Nothing is added to their conversation. Every refresh costs about 1/20 to 1/80 of writing the
cache again, so it pays off when idle agents usually get something to do within a day. It stops by
itself after the hours you set (12 to begin with), when their Claude Code stops, near your plan's
limits, over the spending cap, when Anthropic turns a refresh down, or when a refresh finds the
cache already gone. Agents are asked for the 1-hour cache (on an API key its writes cost 2x
instead of 1.25x), and refreshes on an API key go on the spending count as *(keep warm)*. It
starts for each agent the next time their Claude Code starts. `lgih warm on|off` (and `/warm`)
turn it on or off from the terminal, with `--minutes` and `--hours`.

**Matching the model and effort to the job**: every pitch says whether the job is small, medium
or large. A small job runs on the lighter model (the one ideas are looked for with) at medium
effort; if it turns out bigger, the agent says so and the job starts again on their usual model.
A large job gets full effort even when the pace is set lower or everyone works lean (only telling
that agent to save usage holds it back). *Large jobs use* can send them to a stronger model (Opus 5.6 on Max 20x). Team leads are never moved to the lighter model.

**A model you pick for someone is final** until you change it. Everything in this table that
picks a model or lowers effort only applies to agents left on the default: someone you put on
Opus 5.5 looks for ideas, answers, does small jobs and large ones on Opus 5.5, at its own effort
(unless you told that agent to save usage). Their subagents run on it too, and Claude Code
doesn't switch to another model by itself when the model is refused or a request is flagged. The
model that actually answered shows next to their name in the terminal, in red with a note in
their terminal if it isn't the one picked.

Changes apply the next time each agent starts working on something.

Other ways tokens are saved without hurting the work:

- **Effort to match the job.** Answering a question, answering a colleague, working out what you
  asked for and looking for ideas run at lower effort than approved work (set under *Pace & usage*).
- **Shared prompt cache.** Agents start with `--exclude-dynamic-system-prompt-sections`, so the
  folder and git status go in the first message and the rest of Claude Code's prompt is cached
  once for everyone instead of once per agent.
- **The roster goes in the prompt**, not the system prompt, so hiring someone doesn't throw away
  everyone's cached conversation.
- **Instructions stay current without starting over.** Claude Code keeps a conversation's first
  system prompt even when it's resumed, so when an agent's instructions have changed (an app
  update, new skills, or from looking into a job to doing it) the office sends only the paragraphs
  that are new, once, as a message (`briefs.json` in the app's data folder remembers what each
  conversation was told, paragraph by paragraph). The screenshot server keeps the same
  port and key between runs (`screen.json`), so that doesn't count as a change.
- **Conversations that go in circles are cut off:** 12 messages to colleagues in 10 minutes at most. Unticked, they stop looking for ideas and go back to idle
once their current job is done.

**No pitches by default.** Whatever someone would start on (what you ask for, a request a
colleague passes on, a package's plan, or with *Come up with ideas* ticked, an idea of their own)
they start straight away, on its own branch. Settings → Approvals → *Ask me before they start*
(or `lgih pitches on`) brings the pitches back: then it goes like this.

1. **Research**: looks through the folders in `~/proiecte` (in the conference room and the archive).
2. **Queue**: walks to the line outside Ahmad's office. One pitches at a time, three
   wait at the door, the rest wait at their desks.
3. **Pitch**: stands at Ahmad's desk. The idea and its plan show in their terminal (and the
   team's), Claude Code style, and in the *Office* panel. You can:
   - **Approve** (1 in the terminal): they go and do it, on its own branch.
   - **Don't approve** (2): they go back to idle, and pitch something else only after
     another stretch with nothing to do.
   - **Tell them what to do instead** (type it in their terminal, or in the pitch card): they work out which project you mean, or start a new one, and get going
     without pitching again.
4. **Work**: types at their desk, runs things at the mainframe, and asks before risky
   commands (the *OKs* panel), then drops the result in the mail room outbox.
5. **Afterwards**: they still remember the job. Ask "are you finished?" or "what did you
   change?" any time later and they answer from that job's own conversation (a manager can
   even hand out more of it to the team). Ask for something new and they start on that instead.
   A plain question to someone with nothing on just gets an answer, not a pitch.

*Auto-approve everything they ask for (let go)* approves commands (and, when pitches are on, pitches)
without asking.

**Hand-offs.** When you've made something outside the office (art from another Claude
session, a design, a script) and want it built into a project, hand it over instead of
explaining it in chat: drop the files or the whole folder (or paste a claude.ai artifact link)
on an agent's message box, their desk or character in the office, the pitch box, a new team's
task, or a person or team in the terminal view's side list. Then:

1. **It's recorded.** The app copies it into a hand-off folder in its own data (`handoffs/` in
   the app's data folder, never your project) and writes `MANIFEST.md`: every file with its size
   and type, your message, the project if you named one, and the time. Big binaries (over 8 MB)
   are referenced where they are instead of copied. Secret files (`.env`, keys, `.ssh`...) are
   left out and only named in the manifest; nobody reads them.
2. **It lands in the mail room inbox** as a box on the floor, and the agent walks over to
   collect it (as soon as they're free; a pitch of their own is put aside for it). A worker's
   goes to their manager.
3. **They read it before touching anything**: the manifest, then the brief, then only the files
   they need, plus the project's `CLAUDE.md`. This runs read-only, at the *answers* effort from
   *Pace & usage*. If they can't tell which project it's for, they ask you.
4. **They bring you a plan**, like a pitch: what the package is, what will change in the
   project, what they won't touch, and what only you can decide (with their suggestion).
   *Approve* builds it as planned with those suggestions; typing in the pitch box changes the
   plan (they come back with a new one); *Don't approve* puts the package aside.
5. **They build it the usual way**: on a branch, following the project's `CLAUDE.md`, with
   screenshots or test output in their report. Nothing is committed or pushed until you say so.
   Once it's built in, they write the package's rules (style, file layout, how to regenerate)
   into the project's `CLAUDE.md` so later agents follow them without the package.

**HANDOFF.md** at a package's root is its brief: the goal, the decisions already made (not to
be redesigned), the files that matter, the files to ignore, and what "done" looks like. Without
one they read `PROMPT.md`, then the README. A package with neither shows **Make a hand-off** on
its chip, a small form (goal, decisions, done when) that adds a HANDOFF.md to the copy; *Settings
→ Hand-offs → Make a hand-off...* writes one into a folder of yours.

### Teams

*New team...* groups people you've hired: one **manager** and any number of **workers**.
Give the team a task, or leave it empty and, if you give them nothing for a few minutes,
the manager researches and pitches an idea big enough for the team. Once the work starts:

- The manager plans it and hands each worker a piece. Nobody waits on a worker who was never
  handed anything: a manager's message to a worker with no task becomes that worker's task, and
  a manager who says they're waiting on someone with nothing to do (during the job, or when you
  ask about it afterwards) is told to hand it out.
- Each worker builds on their own branch, started from the team's branch, and reports
  back when done. Workers wait at their desks between tasks.
- The manager reviews their work, merges it into the team branch, runs the checks, and
  tells you it's done. Then the manager goes looking for the team's next idea if their
  *Come up with ideas* box is ticked, or waits idle if not.

*✕ Delete* next to a team's name (or on its terminal, or the ✕ in the terminal view's side list)
deletes it, asking only whether its people stay, working on their own again, or leave with it.

Roles are quick to change:

- **Staff list:** each person has a role picker: *Solo*, *Manager* or *Worker* of any team,
  or *Manager · new team*.
- **Any terminal:** just say it, e.g. `Dana you're the manager, Bob and Sam are workers`,
  `make Kim a worker`, `Lee is on his own now`, or `Dana manager, the rest workers`. In
  someone's own terminal `you` means them (`u are manager`). Or use `/role Dana manager`,
  and `/teams` to see who's where. A new manager takes over their team and the old one stays
  on as a worker; a manager going solo breaks the team up. Anything that isn't only about
  roles is sent to the agent as a normal message.

In the desktop app every employee is a real **Claude Code** session: the `claude` CLI
installed on this machine, using its existing login (no API key). Electron's main process
runs one headless session per agent (`electron/agents.mjs`) and the office answers its
permission prompts:

- **The whole PC:** agents are told where your home folder, Desktop, Documents, Downloads and
  every drive are (`electron/pc.mjs`), and find files and folders by name themselves instead of
  asking where they are. Reading and searching are allowed anywhere without asking, except
  where secrets are kept (`.ssh`, `.aws`, `.env` files, keys); changes stay inside their own folder.
- Agents get everything Claude Code has in a terminal: every built-in tool, every installed
  skill, and the MCP servers set up on this machine (e.g. a Blender server). Only moving
  between worktrees is left to the office.
- While researching, agents may only read. Anything that would change a file is refused.
- Approved work happens in a git worktree under `~/proiecte/.letting-go/worktrees/` on the
  agent's own branch, so your checkout is never touched. Agents commit there and never push.
  A project without git history gets edited in place, and every change asks first.
- Commands that need permission show up in the *OKs* panel.
- **Questions:** when something is your call, agents ask with multiple choice (Claude Code's
  AskUserQuestion). It shows in their terminal: press a number, or type your own answer.
- **Apps and the screen:** agents can start programs to test their work (the app they're
  building, Blender, a browser) and look at the screen: the app runs a small screenshot
  server on 127.0.0.1 (`electron/screen.mjs`), and each agent is told its address and key.
- **Missing skills:** if a task needs a skill that isn't installed, the agent looks through the
  plugin marketplaces and asks you to install it (it shows in the terminal and the OKs panel).
  Say yes and the office installs the plugin and restarts the agent with it loaded, in the same
  conversation.

**Pictures:** paste (Ctrl+V) or drop pictures into an agent's message box, the "do this
instead" box on a pitch, or a new team's task. They go to Claude along with your words. Drop a
folder, or any file that isn't a picture, and it becomes a package to hand over instead (see
*Hand-offs*); pictures dropped along with it go into the package.

**Shells:** the terminal view is nothing but real terminals: bash in WSL on Windows (it
needs `python3` there, which Ubuntu has), so `cd`, `ls` and everything else work. Open as many
as you like with `[+] new shell`. They **keep running when you close the app** (and keep WSL
running with them), and come back with their last output when you open it again; only ✕ on a
shell (or *Close shell* on its tab's right-click menu), or `exit` in it, ends one.

Every team and everyone in the office is listed down the side. **Drag one onto a shell** (or
its tab) and their terminal opens in that shell and stays there, across restarts too, until
Ctrl+C or *✕ back to the shell*. A click puts them in the shell you're in; right-click to
open them in a new shell, fire them or delete the team. `claude linda` or `claude team alpha`
typed in a shell does the same as a drag; `claude` on its own runs Claude Code in the current
folder. /exit or Ctrl+C ends it; if Claude Code crashes it picks the conversation back up.

**Music:** lo-fi office music plays in the background, generated live in the app (no audio
files). Turn it off or change the volume in the *Music* panel; it remembers your choice.

The *Usage* tab carries a small meter for your plan's 5-hour window; its panel shows every
window (5-hour, weekly), when they reset, and how many tokens each agent has used. The
numbers come live from Claude every minute, the same ones Claude Code's `/usage` shows,
using Claude Code's saved login (`electron/usage.mjs`).

**Auto mode:** approved work runs in Claude Code's auto mode, so agents decide what's safe
on their own and only genuinely risky actions ask. Switch to "ask me" in Settings, or to
**Full access** (Claude Code's bypass permissions: nothing is checked or asked, deleting
files included).

**Closing with work in progress:** the app asks whether to let agents finish in the
background. If yes, the window hides, each agent finishes only the job you already approved,
nobody starts anything new, and the app quits by itself when everyone is done. In auto mode
or full access they carry on just as they would with you there; in "ask me" mode anything
needing approval is allowed inside their branch folder and refused elsewhere. Questions and
plugin installs can't wait for you, so they decide for themselves and say so in their
summary. Open the app again to bring the window back.

**Settings** (the gear on the right): your projects folder, your AI engines, which engine and model new
hires use, approvals, and what closing does. An engine says which agent harness someone works
in and whose models it runs on. Claude Code on your plan is built in.

**GPT or Gemini in one click:** *+ GPT (Codex)* and *+ Gemini (Antigravity)* at the top of the
engines use the Codex or Antigravity already signed in on this computer (your ChatGPT plan, your
Google account), with every model they offer to pick per person or per team seat. It's kept at
once; if the program isn't installed or signed in, it says so (with a *Sign in* button). Clicking
again brings the list of models up to date. Each engine shows as one line; click it for its
details. In the terminal it's F6 (Settings, below), where *+ Add* also adds another account, or
`lgih engines add gpt` / `lgih engines add gemini`. Everything else is under *Other engines*, whose *Add engine* adds:

| Engine | Runs in | Paid by |
|---|---|---|
| **Codex** (OpenAI) | OpenAI's own agent, `codex app-server` | your ChatGPT plan (default), or an OpenAI API key |
| **Antigravity** (Google) | Google's own agent, `agy acp` | your Google account, free or on a Google AI plan (default), or a Gemini API key |
| Gemini CLI (Google) | Google's older agent, `gemini --acp` | a Gemini API key, or a work account with Code Assist Standard or Enterprise |
| Claude Code, another account | Claude Code, on a login of its own | that account's plan |
| OpenRouter, DeepSeek, Ollama, any OpenAI-compatible API | Claude Code, through a gateway in the app | the token (Ollama and other local models: free) |

GPT and Gemini work best in the harnesses they were made for, so Codex and Antigravity run them
with their own tools and instructions. Install Codex with `npm install -g @openai/codex`, and
Antigravity with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (on Windows, in
PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`). Since June 2026 Google no
longer lets personal accounts sign in to Gemini CLI; Antigravity is how they use Gemini now, and
Google allows running it from another app this way. The office's instructions go into
Antigravity's system prompt, and until a job is approved every file it would write is asked
about first, like Claude Code's (its own default lets it write inside the project without asking).
On the plan, *Sign in* runs their own login (the browser opens). On a key, the key is kept encrypted by the app (Electron's safeStorage; on Linux without a
keyring it is only obscured, and Settings says so), never written into their own settings, and
every call is priced for the spending cap.

*Load models* lists what the login or key can use; pick a **main** model (stands in for Sonnet:
does the work), optionally a **light** one (for Haiku: small jobs and looking for ideas) and a
**large** one (for Opus: large jobs when the pace matches the model to the job). On a key, prices
per million tokens are filled in from OpenRouter's public price list where it has them; check
them, since they're what the spending cap counts. *Test* checks it starts, is signed in (or the
key works) and offers the models picked.

**Mixed teams:** everyone works together whatever they run on. A team can have a Codex manager
with an Antigravity worker and a Claude Code worker: the manager hands out pieces with assign
blocks, each worker builds theirs on their own branch, and the reports come back to the manager to
merge, the same as an all-Claude team. They share the office's instructions and your MCP servers
(the ones set up for Claude Code), and each harness is told about its own tools. Claude Code's
skills and plugins stay with Claude Code; an agent in Codex or Antigravity asks you things in plain
words instead of a question box.

Each plan is watched on its own: Claude's windows hold the people on Claude, a ChatGPT plan's
windows (5-hour and weekly, or 30 days on the free plan) hold the people on Codex, a Google
account's quota (weekly on Google AI Plus and up, read with `agy usage`) holds the people on
Antigravity, and the spending cap holds the people on a key. All of them show in the usage panel.
A harness that's signed out, or a key that's turned down, holds only the agents on that engine.

**More than one account:** an engine on a plan can use the login on this computer or a *login of
its own* (Settings → the engine → *Login*; in the terminal, F6 → *+ Add* ‹another … account›),
which the app keeps for that engine alone: sign in there with the other account. Each engine shows
the email it's signed in with (in Settings, F6 and `lgih engines`), or *not signed in*, so you
always see which account an agent works on. While signing in, what the sign-in prints (the page
to open, a code to type) shows in Settings and in F6, so a browser that didn't open, or opened
somewhere else, isn't a dead end; *Cancel* (Esc in F6) stops one that's waiting. Codex can also
*Sign in with a code* (`codex login --device-auth`, or `lgih engines add gpt --code`): open the page
in any browser, on any computer, and type the code. (It has to be turned on first: device code
authorization in ChatGPT's security settings, or by an admin for a workspace. Until then the page
just signs you in to ChatGPT without asking for the code.) Nothing has to come back to this computer,
which helps under WSL or on a machine without a browser. Each account is its own pool, so a second Claude, ChatGPT or Google
account has its own section in the usage panel and is paced on its own, holding only the people
on it. (A Claude Code engine can also be pointed at a Claude Code folder with `CLAUDE_CONFIG_DIR`.)
Use accounts that are yours: the providers' terms are for one person per subscription and don't
allow getting around their limits.

The **gateway** (for OpenRouter, DeepSeek, Ollama and other OpenAI-compatible APIs, which have no
agent of their own) sits between Claude Code and the provider, translating Anthropic's Messages API
both ways, so every tool, permission, skill and worktree works the same. Web search goes through
OpenRouter's own search; other providers say there is none rather than making results up.

**Blackboard** (the easel icon in the top bar, or **B**): everyone as a card on one big board, to
lay out however you like. They're the same people as in the office.

- **Right-click** empty board to add an agent right there, on the default model or one you pick.
- **Click** a card to chat with them in speech bubbles; questions, permissions and pitches are
  answered in the chat, and `>_` opens the full terminal. A red dot means they said something new.
- **Shift-click** several (or shift-drag a box around them), then *Group them* (**G**) or message
  them all at once.
- A **group** is a dashed circle with a chat of its own: a message there goes to everyone in it, and
  each is told who else heard it. Start with a name (*Dana, ...*) to reach just that one. Drag a card
  onto a group to add it, or well clear to take it out. Right-click the group to add an agent
  to it, rename it, or make it a team.
- A **team** has a solid line, and its lead splits the work up, as everywhere else.
- Drag the board to move around, scroll to zoom. *Tidy up* lines everyone up. The layout is kept.

**Work Board:** click the corkboard in Ahmad's office (or *Board* on the right) to see everyone, grouped by team, with where they are in the cycle, what they're
doing, the project and branch, and how long they've been at it.

**Hold:** every card on the board has *Hold*, and every team *Hold team*. Held agents stop
where they are and keep their job, branch and conversation until you *Reopen* them; then
they pick up exactly where they stopped. Messages for them (yours, or a worker's report to
a held manager) wait until they're back. Holds survive closing the app.

Click an agent to see their full log, switch their model (Fable 5.2, Opus 5.6, Sonnet 5.6,
Haiku 5.5, older versions, or Claude Code's default), stop them, message them, or fire them.

**Terminals:** click a character (or the `>_` next to them in Staff) to open their terminal,
which looks and works like Claude Code: their replies, tool calls and results scroll by, you
type at the `❯` prompt (Enter sends, Shift+Enter for a new line, Esc interrupts, ↑ for
earlier messages, Ctrl+V for pictures), and permission questions are answered right there
with 1 or 2. `/help` lists the commands (`/clear`, `/stop`, `/hold`, `/reopen`, `/model`).
Click a team's name in Staff (or its `>_ Team`) for the team's terminal: everyone's lines
together, tagged by name. A message there goes to the whole team and the manager decides
what happens; start with `@Name` for one person. Everyone in the office can talk to
everyone else, on a team or not, with the office's own tools (an MCP server the office runs for
its agents, on every harness): `message` (to a name, `team` or `everyone`), `ask` (one colleague,
waiting for the answer, which comes back in the same step with no extra turn), `answer` and
`colleagues`. A ```` ```tell ```` block still works where there are no tools. Each session starts
with a list of who's around and what they're on.
Someone free who gets a question is started up to answer it. When you ask someone to get a
colleague to do something, they pass it on as your request, and the colleague does it as if you'd
asked; with pitches on, anything else a colleague asks for comes to you as a pitch. Inside a team the manager has the
final say. Someone sending more than 12 messages in 10 minutes is told to wrap it up. Windows can be
dragged, resized and minimized, and the history is kept between runs.

**Terminal view** (the `>_` icon in the top bar, or **T**): your shells in one grid, with the
office's teams and people down the side (see *Shells*). Drag a shell to move it (the order is
kept); click one to zoom in and work in it. Esc, `[esc] all` or Ctrl + scroll down zooms back
out, Ctrl + scroll up over a shell zooms into it. The numbered tabs along the top jump straight
to any shell (Alt + its number) and flag the ones showing someone who's waiting on you, a pitch
included (the side list flags them too); the line along the bottom counts who's busy and what's
waiting. `[+] new group` puts agents together.

**Themes:** the whole app follows one theme: the terminals, the office's panels, and the
view out of the office window. *normal* (Claude Code dark, the city at night), *purple*
(Windows Terminal's Ubuntu colours, at dusk), *night* (deep blue, lights low), *light*
(Claude Code light, in daylight) and *retro* (Windows 95 panels and cmd.exe terminals, in
daylight). Each has its own pixel picture in the terminals' welcome box: a sun behind a
cloud, a sunset, the moon, the sun, a floppy disk. Pick one in *Settings → Theme*, with the
theme button in the terminal view, or with `/theme` in any terminal.

**Commands** in any terminal: `/model`, `/status`, `/cost`, `/skills`, `/engine`, `/stop`,
`/hold`, `/reopen`, `/ideas`, `/approve`, `/pass`, `/theme`, `/clear`, `/help`. In a group
terminal each person answers on their own line, and `@Name /model ...` runs it for one
person. Anything else starting with `/` goes to Claude Code itself (e.g. `/compact`, or a
skill).

**Skills:** every agent can use every skill installed on your machine, and picks what fits
the task. The Skills button on an agent marks their go-to skills, which they reach for first
(tick "Give new hires these skills too" to make them the default); they show as tags on the
agent's panel. A change applies from their next job.

In a plain browser (`npx vite`) the agents are simulated instead (`src/agents/sim.ts`).

**Staff are remembered.** Close the app and open it again and everyone is back at their
desk, with their model, team, full log and usage, and they continue their own Claude Code
conversation (`--resume`), so they remember what was said and done. Whoever was in the
middle of an approved job picks it back up on the same branch, whoever was waiting to pitch
gets back in line, and the rest carry on researching (or stay idle). People only leave when you **Fire** them (in their
panel, with a confirmation): they stop, walk to the elevator and go, their desk frees up,
and their branches stay. The office is saved in `office.json` in the app's data folder
(an office that suddenly goes empty keeps the previous one in `office.bak.json`).

**Screen:** the office fills the window. The tabs down the right edge (Staff, Office, OKs,
Agent, Usage, Music) slide their panels out over the floor and back; a badge on *Office*
counts who's waiting to pitch and *OKs* counts commands waiting for you. Zoom is in the
bottom-left corner. Open panels are remembered too.

`LETTING_GO_PROJECTS=/some/folder npm run dev` points the agents at another projects folder,
and `CLAUDE_BIN` picks a different `claude` executable.

People only go to two places, so they're easy to keep track of: **their own PC**, and
**Ahmad's office** when they have something to pitch. Everything else shows at their desk:

| Agent activity | At their PC |
|---|---|
| thinking, talking, standby | sits at the desk, desktop on screen |
| reading, writing | types, code scrolls on the CRT |
| running | types, a progress bar on the CRT |
| awaiting | sits with a red "!" bubble and an alert on screen until you answer |
| done | a check-mark bubble; the finished work lands in the mail room outbox |
| idle | screensaver |
| queued | waits in line outside Ahmad's door (the first three), or at the desk |
| pitching | stands at Ahmad's desk |

Outside it's always night: the 1990s skyline with lit windows, across the river.

Closing the window turns the lights off room by room (Ahmad's office last), leaves the
CRTs glowing, and says goodbye before the app quits. Running agents are stopped first.

## The terminal

The office works from any terminal too. Settings → *The terminal* → *Install lgih* puts the
`lgih` command on your PATH (`~/.local/bin`; on Windows, the user's WindowsApps folder). It runs
on Node, or on the app's own when there's none, and stays at the app's version.

**You don't need to open the app.** When the office isn't running, any `lgih` command (and your
agents' office tools) starts it in the background, with no window, and goes on once it's ready.
`lgih show` opens the window, `lgih quit` closes the office (everyone picks up where they were
next time; `--finish` lets approved jobs finish first), and `lgih start` just starts it.
Settings can also start it hidden when you log in, and make closing the window keep it running
(*Closing* → *Keep the office running in the background*). Hidden, the office runs exactly as
it does on screen. `--no-start` (or `LETTING_GO_NO_START=1`) stops lgih starting it.

**`lgih` on its own** is the office in your terminal: everyone's work streams past above where
you type, each person in a colour of their own, and approvals, questions and pitches show the
moment they wait for you. It's kept short: what they say (whole and wrapped; past 30 lines
Ctrl+O or `/more` shows the rest), one line of steps each that updates as they work, errors
(Ctrl+O for the whole of one), and the office's notes worth knowing. `/detail` shows everything
(every step and what it gave back).

A status bar stays at the bottom: how many people, how many working, what's waiting for you,
how much of the plan is used (and whether the office is slowing down), jobs shipped. Above it,
a line for each person working, Claude Code style: a spinner, what they're up to said a little
sillier ("Dilly-dallying…", "Herding cats…"), how long they've been at it and this turn's tokens
climbing. Small panels open above those, worked with the keyboard:

- **F2 (or `/people`)**: everyone, with their engine and model. ↑↓ chooses someone, ←→ changes
  their model, `e` their engine, `i` turns ideas on or off, `s` opens their skills, Enter talks
  to them, `x` twice lets them go, `+` hires someone.
- **F3 (or `/skills dana`)**: the skills installed for their engine; type to filter, space picks,
  Enter saves. Nothing picked: they use any skill that fits.
- **F6 (or `/settings`)**: every setting the app's Settings window has. The engines first: Enter
  on one opens its page (name, command, login, *Sign in*, API key, its models and which one does
  the work, prices, *Test it*, *Remove*); *+ GPT (Codex)* and *+ Gemini (Antigravity)* are one
  Enter away (not signed in: `s` signs in); *+ Add* ‹another Claude, ChatGPT or Google account, an
  API key, OpenRouter…› adds one and opens it. Then new hires, approvals, pitches, the theme, the
  whole of Pace & usage (plan, style, effort, lean, matching, subagents, MCP, models, limits,
  pacer, spending caps, warm caches), the terminal (install lgih, give your own agents the
  office's tools, start at login) and closing the window. ←→ changes a choice or a number
  (or type the number), Enter types text, runs an action or opens a page, Esc goes back. Each
  change is kept at once; full access and removing an engine want a second Enter. A key is never
  shown: only its last four characters once it's saved.

**Claude's models** come from the Claude Code you have installed: the office asks it which ones it
offers when it opens and every few hours, without using any tokens, so a new model shows up by
itself. To ask now: *↻ Claude's models* in Settings, the same line in F6, or `lgih engines refresh`.

**Teams, a click apart.** Across the top, a tile for the whole office, one for each team and a
last one that says *+ new team*. Each tile shows the last couple of things that terminal said and
how it's doing (how many are working, ▲ when something waits for you). Click a tile (or F4 /
shift+F4, alt+1..9, `/view backend`) and the console switches to that team's terminal: its recent
lines come back, only its people stream past, and what you type goes to the team (its lead decides
what happens). Click *+ new team* (or F5, or `/team new`) for a small panel: a name (one is
suggested) and a row for each seat, the lead and the workers, each with its own engine and
model, so one team can be an Opus lead with Sonnet and GPT workers (←→ the model, `e` the engine,
`+` another seat, `x` one fewer). A free person who isn't on a team and already works on a seat's
engine and model takes it; everyone else is hired for theirs. Enter makes the team and switches
to it. From a shell: `lgih team new Web --seats opus,sonnet,codex/gpt-5.5` (a model, an engine,
or `engine/model` for each seat; the first leads). GPT and Gemini need their engine (Codex,
Antigravity) added in the app's Settings → Engines first.
To delete a team, click the × in its tile's corner (or F7, or `/team delete backend`): Enter
deletes it and keeps its people, ↓ Enter lets them go too. From a shell:
`lgih team delete backend` (`--people`: they go too).
With the console asking for clicks, shift+drag selects text in most terminals; the wheel gives
the mouse back to the terminal for scrolling until you press a key. `LGIH_NO_MOUSE=1` leaves the
mouse alone.

```
@dana fix the login bug          to Dana (a team's name: the whole team; @all: everyone)
and add a test for it            plain text goes on to whoever you last talked to
/approve dana                    /deny, /answer, /pitch approve | reject | instead ...
/task make the README clearer    a job for whoever is free, or someone new
/watch backend                   only some people, or a team    /detail: everything
/hire --engine codex             /hold /reopen /stop /fire, /team, /status, /log dana, /help
```

**Picking a conversation up yourself.** `lgih resume dana` (or `/resume dana`) prints the
command that opens Dana's conversation in her own harness, the way Claude Code says *Resume this
session with...*: in her folder, on her account and model (`claude --resume ...`, `codex resume
...`, `agy --conversation ...`, `gemini --resume ...`). `lgih resume` prints everyone's, and so do
`lgih quit` and leaving the console; firing, stopping or holding someone prints theirs. Hold
someone first if they're working, so you and the office don't both write to it.

A line that starts with `lgih` runs as that command (`lgih team new alpha --manager Dana --workers Rick`),
the same as with a slash, and `/teams` is `/team`.

Tab completes names and commands, and the history is kept.

**Work happens in the folder you're in.** Messages are about the folder `lgih` runs in (any
folder but your home folder or the projects folder itself), and a job about it is done right
there, the way Claude Code works: files changed in place and left uncommitted for you to look
at, nothing of yours committed, stashed or undone, no branch of its own. Anything else still
gets its own branch in a worktree.

**One-off commands** do the same for scripts: `lgih status`, `lgih log dana -f`, `lgih watch`,
`lgih tell dana ...`, `lgih approve`, `lgih pitch approve`, `lgih team new Backend --manager
dana --workers rick,sam`, and `lgih help` for the rest; `--json` answers as JSON.
`lgih task "..." --to dana --wait` stays until the job is done, showing the work, and ends with
what they said, with an exit code that says how it went (0 done, 2 waiting for you, 3 still
working).

**Your own agents can use the office.** `lgih mcp` is an MCP server with four tools
(`office_status`, `office_delegate`, `office_log`, `office_wait`), so Claude Code, Codex or
Antigravity in your own terminal can hand jobs to the office's agents, wait for them and read
what they did. Settings → *The terminal* adds it to each with a click (or `lgih setup`), using
their own `mcp add` commands. For Claude Code there's also a plugin with `/letting-go:office`
and `/letting-go:delegate`:

```
/plugin install letting-go --marketplace Ahmad1827/letting-go-is-hard-
```

Approving stays with you: there's no tool for an agent to approve what an office agent asks.
Agents working inside the office never get these tools, so it can't end up giving work to
itself. The tools cost a few hundred tokens of context, and only where they're added.

The app listens for the terminal on a port of this computer only, behind a password it keeps
in `~/.letting-go/remote.json`, a file only you can read; it changes every time the app starts.
On Linux, while the app shows a dialog it can't answer the terminal: lgih says so rather than
hang. When the app runs on Windows, use lgih from a Windows terminal (WSL can't reach it).

## Layout

- `electron/main.mjs`: the desktop window.
- `electron/agents.mjs`: runs one headless Claude Code session per agent and prepares worktrees.
- `electron/settings.mjs`: saved settings and AI engines, and who pays for each (plan, by the token, or free).
- `electron/gateway/`: the gateway that runs Claude Code on other providers: `anthropic.mjs` (the Messages API side), `responses.mjs`, `gemini.mjs` and `chat.mjs` (one per provider API), `providers.mjs` (presets, model lists, prices), `memory.mjs` (reasoning and signatures kept between steps), `server.mjs`.
- `electron/keys.mjs`: providers' API keys, encrypted.
- `electron/spend.mjs`: money spent on engines paid by the token, and the spending cap.
- `electron/warm.mjs`: the relay that keeps idle agents' Claude caches warm, when that's on.
- `scripts/warm-check.mjs`: runs the real Claude Code through that relay against a stand-in Anthropic, and walks its clock (`node scripts/warm-check.mjs`).
- `scripts/gateway-check.mjs`: runs the real Claude Code through the gateway against stand-in providers (`node scripts/gateway-check.mjs`).
- `electron/runners/`: agents in other harnesses: `codex.mjs` (Codex's app-server protocol), `acp.mjs` (the Agent Client Protocol, shared by `antigravity.mjs` and `gemini.mjs`), `rpc.mjs`, `shared.mjs` (MCP servers, pictures, models and prices, an engine's own login folder).
- `scripts/runners-check.mjs`: runs the real Codex and Gemini CLI through those runners against stand-in model APIs (`npx electron scripts/runners-check.mjs`; `CODEX_BIN` and `GEMINI_BIN` name them if they aren't on PATH).
- `electron/talk.mjs`: the office's MCP server for its agents (message, ask, answer, colleagues), over HTTP on this computer, an address per agent.
- `electron/briefs.mjs`: which standing instructions each conversation already has, so a change sends only what's new.
- `electron/resume.mjs`: the command that picks an agent's conversation up in a terminal, for each harness and account.
- `scripts/talk-check.mjs`: the office's MCP server the way a harness uses it (`--claude`: with the real Claude Code).
- `scripts/briefs-check.mjs`, `scripts/models-check.mjs`: what a changed brief sends; whether the model that answered is the one picked (`node scripts/...`).
- `scripts/resume-check.mjs`: the resume command for every kind of engine (`npx electron scripts/resume-check.mjs`).
- `scripts/signin-check.mjs`: signing in from Settings with a stand-in `codex`: its lines as they come, cancelling, the code sign-in (`npx electron scripts/signin-check.mjs`).
- `scripts/accounts-check.mjs`: the email each engine is signed in with, read from each harness's login files (`npx electron scripts/accounts-check.mjs`).
- `scripts/agents-check.mjs`: two real agents (Haiku) in a throwaway office: one asks the other, both on exactly the model picked, each with a resume command, and the tokens next to plain `claude -p` conversations (`npm run build`, then `node scripts/agents-check.mjs`).
- `electron/remote.mjs`: where the terminal reaches the office (a local port behind a password); `src/remote.ts` carries out its requests in the office.
- `electron/terminal.mjs`: puts lgih on the PATH (with how to start the app) and adds its MCP server to your own agents.
- `electron/login.mjs`: starting the office hidden when you log in.
- `bin/lgih.mjs`: the `lgih` command; `bin/lib/` has the console (with its status bar, panels and the teams' tiles, `tiles.mjs`), watching, waiting, starting the office, the MCP server and setup.
- `plugin/letting-go/`: the Claude Code plugin (listed in `.claude-plugin/marketplace.json`).
- `scripts/terminal-check.mjs`: runs lgih and its MCP server against a stand-in office (`node scripts/terminal-check.mjs`).
- `electron/skills.mjs`: lists an engine's installed skills and limits an agent to the picked ones.
- `electron/projects.mjs`, `electron/preload.cjs`: read-only scan of the projects folder, exposed to the page.
- `scripts/dev.mjs`: starts Vite and opens Electron on it.
- `src/agents/types.ts`: the `AgentEvent` contract. Anything that emits these can drive the office.
- `src/agents/crew.ts`: the interface the office uses to drive agents, simulated or real.
- `src/agents/real.ts`: real agents: turns Claude Code events into office activity, pitches and approvals.
- `src/agents/sim.ts`: simulated agents for the browser.
- `src/agents/ideas.ts`: pitches made from what's in each project folder.
- `src/owner.ts`: whose office it is.
- `src/scenes/OfficeScene.ts`: turns events into movement, bubbles, screens and approvals.
- `src/world/map.ts`: floor plan, furniture, walkable grid, pathfinding.
- `src/art/`: all pixel art, drawn in code (no image assets).
- `src/ui/hud.ts`: what's in the side panels.
- `src/ui/panels.ts`: the tab rail, sliding panels and pixel icons.
- `src/ui/windows.ts`: Settings and the Work Board.
- `src/ui/deck.ts`, `src/ui/shell.ts`, `electron/shell.mjs`: the terminal view and its shells, which outlive the app.
- `src/ui/chalk.ts`, `src/ui/chalkchat.ts`: the blackboard and its chat.
- `scripts/chalk-check.mjs`: works the blackboard with a real mouse and keyboard on simulated staff (`npm run build`, then `npx electron scripts/chalk-check.mjs`).
- `src/agents/pace.ts`: the *Pace & usage* presets.
- `src/agents/pacer.ts`: the pacer: the plan's windows and the spending cap, each holding only its own agents.
- `src/agents/pools.ts`: who pays for an engine's work (the same rule as `electron/settings.mjs`).
- `src/ui/paste.ts`: pasting and dropping pictures into text boxes, and packages to hand over (the chip, the HANDOFF.md form).
- `electron/handoff.mjs`: copies a hand-off into the app's data, leaves secret files out, and writes its MANIFEST.md and HANDOFF.md.
- `src/audio/lofi.ts`: the generated lo-fi music.
