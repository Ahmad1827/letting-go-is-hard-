---
description: See your Letting Go Is Hard office, or tell it something
argument-hint: "[what to do, e.g. 'have Dana fix the login bug']"
allowed-tools: mcp__plugin_letting-go_letting-go__office_status, mcp__plugin_letting-go_letting-go__office_delegate, mcp__plugin_letting-go_letting-go__office_log, mcp__plugin_letting-go_letting-go__office_wait
---

The owner's Letting Go Is Hard office is a team of AI agents working on their projects, each on their own branch. Its tools start with `office_`.

What the owner asked: $ARGUMENTS

- If they asked nothing, call `office_status` and say in a few lines who is doing what and what is waiting for them.
- If they named someone or a team, or described a job, hand it over with `office_delegate` (`to` when they named someone, the current project as `project`). Say who has it.
- If they asked how something went, use `office_log` or `office_wait` and sum it up.

Approving what an office agent asks is the owner's call: if something waits for them, say what it is and that they decide it in the app or with `lgih approve`.
