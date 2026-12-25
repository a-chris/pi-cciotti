# pi-cciotti

A de-bloated subagent system that keeps your AI's focus where it actually matters.

`pi-cciotti` lets one parent Pi session delegate bounded work to focused child agents. The parent keeps intent, decisions, and final acceptance. Each child gets only the context its job needs, runs one task, and returns a result or `BLOCKED: <reason>`. Use it for code review, scouting, planning, implementation, research, writing, parallel audits, and background jobs.

<p align="center">
  <img width="800" height="500" alt="picciotti" src="https://github.com/user-attachments/assets/85804928-8632-41a1-abdc-90ada8ffe3d6" />
</p>

## Why pi-cciotti

- **Focused context for every child.** A child starts fresh, forks the parent session, or receives a role-directed summary brief. The brief carries the requirements, decisions, constraints, paths, and open questions that child's job needs instead of a generic transcript dump. Summary briefs reuse the parent's cache when available to reduce token usage.
- **A small, deliberate model surface.** Three delegation tools (`subagent`, `subagent_workflow`, `subagent_control`) plus `bg_wait`. Schemas reject invalid call shapes before launch, served guides return bounded sections, and contract tests fail when docs drift from the tools.
- **Clear handoffs.** One bounded task per child, one-shot report back. A child that cannot finish safely returns `BLOCKED: <reason>` as a first-class terminal status. Acceptance gates and structured results keep completion evidence-based.
- **Control stays with the operator.** `delegationLevel` sets how eagerly Pi delegates. Agents own their policy for default context, model, and skills. Spawn caps, concurrency limits, and worktree isolation bound what runs, and every live run stays visible.
- **Orchestration when it earns its keep.** `/perla` pauses for review of `plan.md` before execution; `/perl` runs the same plan, plan review, scout(s), worker(s), and review loop unattended. Both work in an isolated Git worktree. Scripted `subagent_workflow` runs cover custom fanout, sequencing, steering, and retries.
- **Specialists included.** `scout`, `planner`, `worker`, `reviewer`, `oracle`, `researcher`, `evidence-auditor`, `copywriter`, and `delegate` ship ready to use.

## Install

Install from this repository, not the npm registry:

```bash
pi install https://github.com/a-chris/pi-cciotti
```

> **Not on npm.** The registry name `pi-subagents` belongs to a different project: `pi install npm:pi-subagents` installs that package instead of `pi-cciotti`, and its versions do not match the tags in this repository.

Background children use the host SDK. Npm Pi keeps its detached Node runner. The official Pi 0.85.1 Linux x64 standalone release loads the same runner through Pi's embedded SDK without a separate SDK install. See [Standalone background execution](docs/standalone-background.md) for the supported boundary and validation gate.

## Try this first

No agent files, config, or slash commands are required to start. Ask Pi in plain language:

```text
Use reviewer to review this diff.
```

```text
Ask oracle for a second opinion on my current plan. Challenge assumptions and tell me what I might be missing.
```

```text
Use scout to understand this code based on our discussion, then ask me clarification questions.
```

```text
Run parallel reviewers: one for correctness, one for tests, and one for unnecessary complexity.
```

Or run `/perla <task>` to write `plan.md` and stop for your review.

Pi decides whether to call `subagent`, which agent fits, and how to compose the work.

Native launches require an explicit model for the selected agent. In a TUI session, if any runnable agent still lacks a model, onboarding opens automatically at session start; you can also run `/subagents-onboarding` to pick concrete models or `Inherit parent session model` (saved as `"inherit"`). Headless sessions never open a picker and report the setup error instead. See [Models](docs/models.md#setup-readiness-and-onboarding).

## How it works

Pi is the parent session. A subagent is a focused child Pi session with its own prompt, tools, and model policy.

When you ask for a subagent, Pi starts the child, passes the task, and brings the result back into the conversation. Foreground children run inside the parent Pi process and stream progress in the conversation. Background children run in a detached runner process that keeps working after control returns to you. An omitted `async` backgrounds the run by default.

Installing `pi-cciotti` does not launch an automatic reviewer on every edit. Delegation is operator-directed. To request review after implementation, say so in your prompt or project instructions:

```text
When you finish implementing, run a reviewer subagent before summarizing.
```

To set that appetite once in config instead of per request, configure `delegationLevel` (`never`, `rarely`, `standard`, or `aggressive`). See [Configuration](docs/configuration.md#delegationlevel).

## Context for each child

Each agent declares its own `defaultContext` in frontmatter or settings overrides:

- **Fresh:** The child starts with a clean session and only the task, reads, and agent prompt.
- **Fork:** The child branches from the parent session file and current leaf when both exist. If not, the implicit default falls back to fresh.
- **Summary brief:** The runtime distills a role-directed brief from the parent session and prepends it to the child task. The brief is shaped by the agent's `description` and optional `contextBrief`, so a scout gets entry points while a reviewer gets decisions and diffs. The child has no access to the parent chat, so the brief carries the requirements, decisions, constraints, paths, and open questions its job needs. Cache-aware replay reuses the parent's provider prompt cache when available. If brief generation fails or no persisted parent session exists, the run falls back to fresh with a warning.

Policy stays on the agent definition rather than on individual tool calls.

## Builtin agents

Nine builtins ship in the package and can be overridden in user or project config:

| Agent | Use it when you want... |
|-------|--------------------------|
| `scout` | Fast local codebase recon: relevant files, entry points, data flow, and risks. |
| `planner` | An executable `plan.md` from the settled direction (with optional `## Layers` for large independent changes); the plan phase of `/perl` and `/perla`. Not advertised by default. |
| `worker` | Implementation of a bounded task. Edits files, validates, and escalates unapproved decisions. |
| `reviewer` | Read-only review of diffs, plans, and PRs: tests, edge cases, and simplicity. Reports fixes instead of applying them. |
| `oracle` | A second opinion before acting. Challenges assumptions without editing files. |
| `researcher` | Web and docs research with sources and a concise brief. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `evidence-auditor` | Independent check of whether research claims are supported by their sources. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `copywriter` | Clear, factual prose for docs, READMEs, changelogs, wiki pages, notes, and PR descriptions. Read-only. |
| `delegate` | A lightweight general delegate that inherits the parent model. |

Rule of thumb: `scout` before you understand the code, `planner` to settle the plan before implementing, `researcher` before you trust external facts, `evidence-auditor` before you rely on important research, `copywriter` before you write prose about the work, `worker` to implement, `reviewer` to check, and `oracle` when the decision feels risky.

## Workflows and orchestration

| Want | Ask naturally |
|------|---------------|
| Get a second opinion | "Ask oracle to review this plan and challenge assumptions." |
| Investigate before editing | "Use oracle to investigate this bug before we edit." |
| Review a diff | "Use reviewer to review this diff." |
| Run parallel reviewers | "Run reviewers for correctness, tests, and cleanup." |
| Debate a material decision | "Use `/council` to compare this decision with independent advisors." |
| Implement then review | "Implement this, then review it." |
| Review until clean | "Run a review loop on this change with a max of 3 rounds." |
| Plan, review, then execute | "`/perla <task>` writes `plan.md` and stops; `/perla` runs plan review and executes the reviewed plan." |
| Plan and execute unattended | "`/perl <task>` writes `plan.md`, runs plan review, and runs scout(s), worker(s), and review rounds without pausing." |
| Scout before planning | "Use scout to inspect the auth flow before planning." |
| Run in the background | "Run this in the background." |
| Browse agents | "Show me the available subagents." |
| See running work | "Show active async runs." or "Show the subagent fleet." |
| Check setup | "Check whether subagents are configured correctly." |

For implementation work, the recommended loop is `clarify -> scout -> worker -> fresh reviewers -> worker`.

- `/perla` writes `plan.md` and stops for your review. Calling `/perla` with the same slug runs plan review (revising `plan.md` if needed), then executes through scout(s), worker(s), and a bounded reviewer loop in a shared Git worktree.
- `/perl` runs the same engine without pausing. Add a `slug` argument to give a concurrent task its own worktree lane.
- `/council` uses the bundled `council-mode` skill to convene advisor profiles you define yourself (`council-*` agents are not builtins).
- Packaged prompt shortcuts such as `/parallel-review` and `/review-loop` make repeatable patterns easy to invoke.
- For multi-step fanout, sequencing, steering, and retries in code, use `subagent_workflow` with the `source` parameter. See [Workflows](docs/workflows.md).

## Visibility and control

Foreground runs stream progress in the conversation. Background runs keep working in a detached runner process.

In the TUI, a persistent FleetView below the editor (or above it with `fleetViewPlacement`) keeps active runs visible. While children are live, it also shows each child's current context size in Pi's footer, so you can see how full each window is.

Run `/subagents-fleet` to open the live inspector: browse children, read transcripts, steer a running child, or stop a run. `/subagents-stop` and `/subagents-steer` cover the same controls from a non-TUI session, and `subagent_control` exposes status, stop, steer, and resume to the model. You can also ask Pi: "Show the current async runs."

Nested children are checked for stalls and dead runner processes, and a notice reaches the parent instead of a hidden failure.

`maxSubagentSpawnsPerRun` caps how many children one top-level run can spawn. It defaults to 64 and is separate from active-concurrency and session-wide spawn limits. See [Configuration](docs/configuration.md#maxsubagentspawnsperrun).

## Configuration

Set `delegationLevel` in subagent config to control how eagerly Pi delegates:

- `never`: delegate only when asked explicitly in the current request. The advertised agent catalog is withdrawn from each parent turn (about 2.8 KB saved per turn on a 16-agent setup), while agents stay callable by name.
- `rarely`: delegate for large slices or when delegation is clearly needed.
- `standard`: the default. Delegate moderate or complex bounded work when it materially helps; the parent keeps decisions and final acceptance.
- `aggressive`: to prefer delegation whenever it materially helps; the parent keeps decisions and final acceptance.

See [Configuration](docs/configuration.md#delegationlevel) for all keys and environment variables. Config validation fails closed: an invalid value stops the config load with an explicit error instead of silently falling back to defaults.

Run `/subagents-doctor` to check your setup.

## Documentation

| Doc | What's in it |
|-----|--------------|
| [Agents](docs/agents.md) | Custom agents, frontmatter reference, overriding builtins, tools, extensions, skills, per-agent memory. |
| [Models](docs/models.md) | Single-model selection and launch, defaults, per-role overrides, fallback models, recommended tiering, thinking levels, model scope enforcement. |
| [Workflows](docs/workflows.md) | Orchestration patterns, prompt shortcuts, scripted workflows, worktree isolation, direct commands, prompt-template integration. |
| [Tool reference](docs/tool-reference.md) | Parameters and actions for `subagent`, `subagent_workflow`, `subagent_control`, and `bg_wait`, plus acceptance gates and external CLI runners. |
| [Observability](docs/observability.md) | FleetView, the fleet inspector, run artifacts, lifecycle events, child session files. |
| [Missions](docs/missions.md) | Durable mission records, goal missions, workflow state, run recovery. |
| [Configuration](docs/configuration.md) | Every `config.json` key and environment variable. |
| [Standalone background](docs/standalone-background.md) | Supported standalone Pi target, embedded SDK runner boundary, and validation gate. |
| [Extension API](docs/extension-api.md) | RPC, delegation API, preflight, capability ceilings, [trusted workflow resources](docs/extension-api.md#trusted-workflow-resources), background-work providers. |

## If something feels off

Run `/subagents-doctor`, or ask Pi: "Check whether subagents are set up correctly."

For help matching your installed version, run `/subagents-guide [topic]`. Available topics are `overview`, `workflows`, `agents`, `missions`, `observability`, `tool-reference`, `configuration`, `models`, and `extension-api`.
