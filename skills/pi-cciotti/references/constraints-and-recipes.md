# Pi Subagents: Constraints And Recipes

This file is a detailed reference loaded from `skills/pi-cciotti/SKILL.md`.

## Important Constraints

- **Explicit forking requires a persisted parent session.** If the current session
  does not have a persisted session file or current leaf, explicit `context: "fork"`
  fails. An agent-level `defaultContext` is a preference: packaged `worker`, `oracle`,
  and `reviewer` declare `summary`, no packaged agent forks by default, and every
  implicit fork or summary falls back to `fresh` when those preconditions are not met
  yet. Use `context: "fresh"` when you do not want a fork or a brief even after the
  parent session exists.
- **Forked runs inherit parent history.** They are branched threads, not fresh
  filtered contexts. Use fresh context for adversarial reviewers unless the user explicitly asks for forked context.
- **Children cannot delegate.** A child session never registers a `subagent` tool,
  so all delegation lives with the parent — express fan-out as one parent workflow.
- **Attention signals are not lifecycle state.** `needs_attention` means no activity has been observed past the configured threshold. `paused` means the child turn was intentionally interrupted or is awaiting direction; it is not the same as `failed`.
- **Children report one-shot.** There is no parent↔child messaging channel; a child that cannot safely finish returns `BLOCKED:` and the parent decides the follow-up.
  ask wait state at a time.
- **Keep conversational authority clear.** Advisory subagents should not silently
  become second decision-makers.
- **Respect the fixed authority policy.** `authorityPolicy` is a small `auto` / `confirm` / `forbid` map for supported operational actions. Worktree discard, destructive cleanup, and spawn-budget grants default to confirmation; stop and steer remain automatic. Use `worktree.discard` with the durable `handoffPath`; confirm-required actions refuse safely without an interactive UI and retained paths include manual Git recovery commands.

Runtime config can change orchestration behavior. `asyncByDefault` and `forceTopLevelAsync` affect whether launches detach; `waitTool` can make direct `bg_wait()` calls return immediately while headless auto-drain remains active, and its effective value is propagated to child runtimes; `globalConcurrencyLimit` bounds concurrent fanout, while a positive `maxSubagentSpawnsPerSession` optionally caps cumulative launches (`0` or unset is unlimited). Status and doctor report the budget; static work preflights declared capacity; only the settled root interactive parent can use `grant-spawn-budget` after native confirmation, with total grants bounded by the original cap. Compaction does not reset usage or grants; `singleRunOutputBaseDir` and `worktreeBaseDir` route outputs and worktrees; `completionBatch` groups async notifications. `artifactDir` is `session` (default), `project`, or `temp` and chooses where subagent artifacts are stored. Set `asyncWidget: false` to hide the above-editor background-run widget when a companion footer or dashboard owns that space (fleet inspector remains available). Per-run `artifacts: false` disables artifact capture for that launch. Async status and result artifacts include `lifecycleArtifactVersion` and fields such as `workflowGraph`, `steps`, `results`, `totalTokens`, `totalCost`, `turnCount`, `toolCount`, and nested `children`. Prefer these artifacts and `status` views over scraping terminal output.

### Keep report artifacts out of the repository root

Treat review notes, council pass reports, and gate logs as scratch unless the user explicitly asks to keep them. Prefer `output: false` and the aggregate workflow result for short reports. When a later step needs a file, use the runtime-managed output artifact by setting a stable child key plus a relative `output` path such as `plans/deploy.md`; relative child outputs are saved under the run artifact directory, not the project root. Do not put `reports/...`, `*-report.json`, or similar repo-root paths in child task text.

For durable evidence, copy only the final summary to session memory, a PR body/comment, a mission artifact, or a user-approved docs path outside the repo. After the PR, issue, or gate reaches a terminal state, delete or move scratch reports from the active worktree before reporting completion. Keep a project `.gitignore` entry for ad-hoc report patterns only as a safety net; it is not the cleanup mechanism.

## Best Practices

- Run subagents asynchronously by default; direct one-child execution is enough for one bounded task, while a workflow script (`source`) is the composition surface for JavaScript control flow and data-dependent branching. Use `async: false` only when the parent must block. See `references/execution-controls.md` → Async/background for wait semantics.
- For a staged workflow, use ordinary `runs.run(...)`/`runs.all(...)` inside the script. Use raw `runs.run(...)`/`runs.all(...)` for conditional or rolling flows.
- Keep one writer per cwd/worktree. Parallelize reading, review, and validation; concurrent writers need isolated worktrees. Give every child a cold-start packet with its goal, target/ref, authority, context, success criteria, validation, output, and stop rules.
- Keep tasks narrow and standalone; do not rely on issue numbers, broad globs, or mid-run messaging to supply missing context.
- Keep authority with the parent. Escalate unapproved product, scope, architecture, merge, credential, or release decisions; checks, receipts, and review bots are evidence, not authority.
- Use `fresh` context for adversarial review. `fork` is a persisted, history-inheriting branch; see `references/execution-controls.md` for its preconditions.
- Use a same-session oracle follow-up only when its first answer leaves a material tradeoff. Treat `needs_attention` as a control signal, not failure, and do not interrupt a child merely because it is quiet during tools, tests, or reasoning.

## Workflow selection

This reference keeps cross-cutting policy and failure handling. Load the matching domain reference for detail:

| Need | Read |
| --- | --- |
| Execution syntax, lifecycle, async/wait, missions, controls, or worktrees | [`references/execution-controls.md`](execution-controls.md) |
| Role choice, prompt contracts, review/research/cleanup techniques, or model tiering | [`references/prompting-and-roles.md`](prompting-and-roles.md) |
| Fresh review, validation, gate failures, finding disposition, and final delivery checks | [`references/review-and-validation.md`](review-and-validation.md) |
| Agent management, file authoring, prompt integration, or RPC | [`references/management-authoring-rpc.md`](management-authoring-rpc.md) |

After delegation is operator-authorized, choose the smallest recipe that earns
its overhead. Recipes select a shape; they do not authorize delegation:

- **Recon → plan → implement:** run one focused `scout`, then one `worker` that consumes its findings.
- **Implementation:** clarify scope and acceptance, record user-owned decisions and seam/validation contracts, and use a bounded scout, writer, or fresh reviewer only where the requested delegation benefits from that stage. Keep one writer, inspect direct evidence, and require every added stage to earn its overhead. Optionally split large work into disjoint layers: independent layers get one writer each in an isolated worktree; dependent or overlapping layers run sequentially, one writer at a time. Never run concurrent writers in one checkout; do not stop at review without disposition.
- **Parallel analysis:** fan out only independent read/review/validation work, or isolate each writer in its own worktree. Never run concurrent writers in one checkout.

## Error Handling

- **Unknown agent:** run `subagent_control({ action: "list" })`; check scope/precedence and author new orchestration with `subagent_workflow` (`source`), not legacy chains.
- **Setup or discovery confusion:** run `/subagents-doctor`; `subagent_control({ action: "list" })` shows the discovered registry and `subagent_control({ action: "models" })` shows the models available to it.
- **Missing session file for a fork:** persist the parent session before using `context: "fork"`.

- **Parallel output-path conflict:** give each task a distinct output path, or disable output where no artifact is needed.
- **Worktree launch failure:** ensure the git tree is clean and task cwd overrides match the shared cwd.
- **Child fails before starting:** inspect `subagent_control({ action: "status", id: "..." })`, artifact metadata, output logs, and `/subagents-doctor`; loader errors usually appear in child logs.
