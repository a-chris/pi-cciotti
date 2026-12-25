---
name: pi-cciotti
description: |
  Technical guidance for delegation to builtin or custom subagents:
  bounded handoffs, parallel review, scripted workflows, async work, forked
  context, isolation, and coordinated execution.
---

# Pi Subagents

The parent is the orchestrator — the brain of the session. It holds intent,
constraints, routing, arbitration, decisions, synthesis, final acceptance, and
publication authority, and may work directly when most efficient.
It delegates bounded execution to subagents as the session's
`delegationLevel` guideline directs; do not re-derive a stricter gate from task size,
complexity, risk, tool-call count, recipe fit, or an available specialist.

Once authorized, choose the smallest bounded shape that earns its token and
elapsed-time overhead through concrete evidence, independent review,
specialization, useful parallelism, or needed isolation. A single child is
valid; writer, challenge, and review stages must earn their overhead.

Children never spawn subagents: delegation is parent-only.

## Launch shape

- One bounded task for one child: direct `{ agent, task }`.
- JavaScript control flow or data-dependent branching; sequence, fanout, retry, rolling fanout, or aggregation: `subagent_workflow` with `source`.
- Council of advisors: `../council-mode/SKILL.md`.
- Management, status, steering, authoring, or inspection: `action`.

`subagent_workflow` uses `runs.run(...)` for keyed steps, `runs.all([...])` for
fanout, and plain JavaScript for branching and aggregation. Keep scripts
portable (top-level `await`, plain helpers, or explicit Promise chains, not
nested async helpers) and assignments bounded. Legacy top-level `chain`/`tasks`
inputs and durable `.chain.md` execution are inspection or migration material
only.

For `runs.run(...)` or `runs.all(...)`, pass a short verb + behavior `label`
(or preserve the user's label) separate from the stable `key`, for example
`issue2011-writer` with `label: "Fix workflow steering"`. Label reviews and
retained-child follow-ups too, for example `Review workflow steering`. Compose
labels at launch with no extra model call. Direct `{ agent, task }` calls have
no `label` parameter; do not invent one or wrap a tiny task in a workflow.

Async is the default; set `async:false` only when the parent must block. Final
reviews, validation gates, oracle checks, and publication checks stay async.

In interactive sessions, yield after launching or triaging useful async runs;
Pi wakes the parent on completion. Do not call `bg_wait()` just because a child
is active. Use blocking `bg_wait()` only for provider, detached, or other
background work without a native notification, when a headless contract or a
same-turn artifact needs the result before the turn ends. For
“continue/orchestrate/work until done,” keep moving while a safe immediate
action remains; otherwise record the revisit trigger and yield.

Package agents appear in `subagent_control({ action: "list" })`. External CLI/job
agents use their own runner contract; do not pass native Pi child options
unless that runner supports them.

## Read the reference for the branch

For exact API fields and worked examples, read `/subagents-guide tool-reference`,
`/subagents-guide workflows`, or `subagent_control({ action: "guide" })`. Use
`topic:"missions"` for mission records and goal missions.

- Delegate or choose roles, prompts, models, or slash commands: `references/prompting-and-roles.md`
- Execute single, scripted, async, mission, forked, oracle, or blocked-reporting workflows: `references/execution-controls.md`
- Review, validate, triage gate failures, or prepare delivery: `references/review-and-validation.md`
- List, create, edit, disable, eject, or expose agents/RPC: `references/management-authoring-rpc.md`
- Check safety constraints, recipes, or error handling: `references/constraints-and-recipes.md`

For an authorized complex workflow, read `prompting-and-roles.md` and
`execution-controls.md`, then `review-and-validation.md` and
`constraints-and-recipes.md` before launch or review.

## Operating rules

### Routing and prompts

- Optional layer fanout (`references/prompting-and-roles.md`): a large change with non-overlapping layers gets one scout per layer in a single `runs.all`, then one worker per independent layer in its own worktree. Parallel prompts must differ by source seam, evidence, and decision, never by item number alone; no duplicate scouts, no split across a shared seam. The parent keeps sequencing, merging, and final validation.
- Keep the parent on the ordinary strong default model; route workers and scouts to a fast capable tier, serious reviews to a strong tier, and top reasoning to bounded read-only critique.
- Put model names in user/project `subagents.agentOverrides`, not package guidance.
- Give every child a compact checklist: objective; repo/cwd/ref; authority and edit boundary; relevant files, contracts, and constraints; success criteria; validation; output; stop and escalation conditions. See `references/prompting-and-roles.md`.
- Prefer fresh-context review fanout, then synthesize and apply fixes in the parent.

### Isolation

- For mutation work, use an isolated worktree when isolation, overlap, or concurrency matters; keep one writer per cwd/worktree.
- For cross-codebase work, record the repo, explicit `cwd`, authority boundary, and expected output before launch.
- For Pi extension repos under `~/.pi/agent/extensions`, put workflow worktrees outside extension auto-discovery, such as `~/.pi/agent/worktrees`.
- Keep long or high-output validation out of chat: use `interactive_shell` dispatch, background monitors, bounded logs, or subagent reports. Return a concise summary plus report path unless same-turn output is required.

### Failures and interruption

- Workflow, launch, prompt runtime, extension load, or child tooling failures are workflow infrastructure blockers: stop, report the exact failure and run/worktree state, verify a clean worktree or capture a partial diff, and retry only with a clear same-protocol retry or an owner-approved execution-mode fallback.
- Do not use `interactive_shell` as an implicit fallback for a failed `subagent` workflow; see `references/execution-controls.md`.
- If interrupted after a tool call starts, checkpoint after the current tool returns: changed files, build/test state, and commit or PR state.

### Policy limits

- Preserve parent authority and escalate unresolved choices.
- Preserve capability ceilings, child tool limits, and allowed-agent restrictions.
- Treat receipts, CI, review bots, and external-run records as evidence, not authority.
- Load the matching user/project skill for backlog, release, merge-queue, or public-repo mutation policy; this package defines delegation primitives, not private policy.
- As a conservative orchestration policy, do not pass a hard `toolBudget` to mutation-capable workers: the default tool budget blocks read/search tools rather than mutation tools.
