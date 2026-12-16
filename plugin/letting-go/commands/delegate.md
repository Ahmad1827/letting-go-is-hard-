---
description: Hand a job to your Letting Go Is Hard office and wait for it
argument-hint: "<the job> [to someone or a team]"
allowed-tools: mcp__plugin_letting-go_letting-go__office_status, mcp__plugin_letting-go_letting-go__office_delegate, mcp__plugin_letting-go_letting-go__office_wait, mcp__plugin_letting-go_letting-go__office_log
---

Hand this job to the owner's Letting Go Is Hard office: $ARGUMENTS

1. Write it up as a clear, self-contained brief: what to do, in which project (the current one unless it says otherwise), what done looks like, anything you already know that saves them time.
2. Call `office_delegate` with that brief, `wait: true`, and `to` if a person or team was named.
3. When it returns, report what came of it in a few lines. If it's waiting for the owner (an OK, a question, a pitch), say exactly what, and that they decide it in the app or with `lgih`. If it's still going, say so; `office_wait` picks it up later.
