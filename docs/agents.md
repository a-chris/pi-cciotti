# Agents

An agent is a markdown file: YAML frontmatter on top, a system prompt below. The frontmatter defines the specialist that runs as the child session.

```yaml
---
name: scout
description: Fast codebase recon
tools: read, grep, find, ls
---

Your system prompt goes here.
```

## Where agents live

Lowest to highest priority:

| Scope | Path |
|-------|------|
| Builtin | `~/.pi/agent/extensions/subagent/agents/` |
| Installed package | `package.json` `pi-cciotti.agents` or `pi.subagents.agents`, for packages declared in settings `packages` |
| User | `~/.pi/agent/agents/**/*.md` |
| Project | Project config `agents/**/*.md` (`.pi/agents/**/*.md` in standard Pi) |

Discovery notes:

- Project discovery also reads legacy `.agents/**/*.md` files. If both `.agents/` and the project config agents directory define the same parsed runtime agent name, the project config directory wins.
- Nested subdirectories are discovered recursively. `.chain.md` files do not define agents.
- User and project settings can add extra recursive scan roots with `subagents.agentScanDirs`; fixed user/project agent directories keep higher priority than same-name agents from scan roots.
- Use `subagents.agentExcludeDirs` to prune literal directory subtrees without disabling legacy agents. See [configuration.md](configuration.md#excluded-agent-directories-settings) for path resolution, scope, and exemptions.
- Installed Pi packages can expose agent directories from either `{"pi-cciotti":{"agents":["./agents"]}}` or `{"pi":{"subagents":{"agents":["./agents"]}}}` in their package manifest. Package agents load above builtins and below user/project agents.
- A package is **declared** when its source is listed in the `packages` array of the user or project settings file; `pi install npm:<name>` adds that entry. Only declared packages are read by default. An **undeclared** package that sits in `node_modules` without being listed is ignored unless `subagents.extraPackageAgentSources: ["nodeModules"]` is set, which also scans installed and global npm packages. See [configuration.md](configuration.md#extra-package-agent-sources-settings).
- Use `agentScope: "user" | "project" | "both"` to control discovery. `both` is the default, and project definitions win runtime-name collisions.

## Builtin agents

Builtins load at the lowest priority, so a user or project agent with the same name overrides them. They do not pin a provider model; they inherit your current Pi default model unless you set `subagents.defaultModel` or `subagents.agentOverrides.<name>.model` (see [models.md](models.md)).

| Agent | Use it when you want... |
|-------|--------------------------|
| `scout` | Fast codebase recon of one named area: relevant files, entry points, data flow, risks, and starting points. Optionally one per area when a change splits. |
| `researcher` | Web/docs research with sources: official docs, specs, benchmarks, recent changes, and a concise research brief. |
| `evidence-auditor` | Independent evidence review of important claims in an existing research brief. |
| `planner` | An executable `plan.md` for the brainstormed direction: scoped steps with verification commands. It plans, never implements. |
| `worker` | Implementation of one non-overlapping layer, including approved oracle handoffs. Edits only assigned files, validates, and escalates unapproved decisions. |
| `reviewer` | Code review and small fixes. It checks the implementation against the task/plan, tests, edge cases, and simplicity. |
| `oracle` | A second opinion before acting. It challenges assumptions, catches drift, and recommends the safest next move without editing. |
| `copywriter` | Clear, factual, well-structured prose for docs, READMEs, changelogs, wiki pages, notes, and PR descriptions. Read-only: it returns the text and the caller applies it to the file. |
| `delegate` | A lightweight general delegate when you want a child agent that behaves close to the parent session. |

Rule of thumb: `scout` before you understand the code (optionally one per area when a change splits), `planner` to settle the plan before implementing, `researcher` before you trust external facts, `evidence-auditor` before you rely on important research, `copywriter` before you write prose about the work, `worker` to implement one layer (optionally parallel in isolated worktrees), `reviewer` to check, and `oracle` when the decision itself feels risky.

`oracle` is an advisory reviewer that critiques direction and proposes an execution prompt without editing files. `advisor` is the same bundled role under the Claude Code-compatible name.

### Optional Surf integration

When `surf-cli` is installed and loaded, Surf can expose a `gpt-pro` package agent through the `surf-oracle` external-job provider. It starts through the same `subagent({ agent: "gpt-pro" })` mental model as any other agent, but Surf owns the package agent and provider. Surf maps `model: pro` to ChatGPT GPT-5.6 Sol Pro web mode. pi-cciotti does not own that model mapping.

If you disabled the old bundled `gpt-pro` workaround with `agentOverrides.gpt-pro.disabled`, remove that override before using Surf's package agent.

The Pi async run remains the source of truth for status, artifacts, wake/wait, mission attachment, retention, and diagnostics.

### Advisory runner data boundary

External CLI agents use their own runner contract. They are deliberate execution modes, not implicit recovery paths for a failed native `subagent` workflow. For other subagent-governed workflows, switching to an external, foreground, or CLI runner requires explicit owner approval after the exact failure/run/worktree state is recorded and the worktree is verified clean or its partial diff is captured. Do not pass native Pi child options such as model override, structured output, acceptance, tool budgets, fast mode, fork context, skills, or native Pi tools unless the adapter explicitly implements them.

The generic `external-cli` runner is the vendor-neutral way to delegate one shot to any command-line program installed on PATH. Define it in an agent file:

```yaml
---
name: my-cli
description: One-shot analysis through a local CLI
runner:
  type: external-cli
  command: my-cli
  args: ["--print"]
---

Your system prompt goes here.
```

The runner pipes the assembled prompt to the command's stdin and treats stdout as untrusted text, not native Pi tool events. It is one-shot and stop-only: it cannot steer or resume mid-run, and structured output, fork context, and extension bindings are unavailable. External-cli runs are local only; they cannot be placed on a remote machine. Generic commands run exactly as configured, so the operator owns the security boundary: pin an explicit `command`, keep `args` minimal, resolve the command to an absolute path when the launch host does not share this shell's PATH, and never pass secrets in the prompt unless the target CLI is approved to receive them.

The bundled vendor profiles (`claude-code`, `claude-code-writer`, `codex-exec`, `codex-exec-writer`, `cursor-agent`, `cursor-agent-writer`) are removed. To use a vendor CLI, write your own `external-cli` agent with the exact command and flags you want, or run that CLI yourself.

Native `oracle` runs inside Pi and can use its configured read tools. The generic `external-cli` runner sends the assembled prompt to the command's stdin. An external-job agent sends the assembled prompt to its registered provider. Provider options and a prompt digest are persisted in Pi run state. The prompt text is delivered through the local host bridge to the provider and is not stored in the public result payload. Do not place secrets in advisory prompts unless the target provider is approved to receive them.

### External-job state table

| Durable file | Owner | States | Release predicate | Rollback predicate | Stale-head behavior | Fail-closed cases |
|--------------|-------|--------|-------------------|--------------------|---------------------|-------------------|
| `status.json` step `runner` and `externalJob` | pi-cciotti async runner | `queued`, `running`, `completed`, `failed`, `stopped`, `blocked` | Provider `result` returns terminal data and the async result is written | Provider start/follow-up/status/result/reattach returns an error | If a status file already has a provider job id, recovery calls `reattach` and `result`; it refuses to start a new prompt when the provider, prompt digest, parent job id, request id, request digest, or options differ | Missing provider, unsupported follow-up provider, capacity conflict, malformed provider response, bridge timeout, prompt digest mismatch, parent conversation missing |
| `result.json` or session result payload | pi-cciotti async runner | `complete`, `failed`, `stopped` | All steps reach terminal state and result publication succeeds or is recoverably indexed | Result write fails and pending result repair records the terminal state | Stale status can repair from an existing result file | Unindexed sessionless stale failure |
| `external-job-requests/` and `external-job-responses/` | Host-mediated provider bridge | pending request, terminal response | Host process writes a matching response and removes the request | Bridge timeout or malformed request response | Requests are operation-scoped. Recovery sends `reattach`/`result`, not `start` or `follow-up`, when job metadata exists. `start` and `follow-up` use durable dispatch claims | Provider not registered, host bridge not loaded, malformed request, provider exception, ambiguous dispatch without a provider job id |
| Provider artifact path | External provider | provider-defined terminal artifact | Provider returns `artifactPath`, or Pi writes returned text to `external-job-<index>.result.md` | Provider reports failure or no result | Existing artifact path is retained in `status.json` | Missing artifact with no text output returns a terminal message instead of inventing content |

### Web research prerequisites

The `researcher` and `evidence-auditor` builtins use `web_search`, `fetch_content`, `get_search_content`, and selective `source_check` validation. Those require [pi-web-access](https://github.com/nicobailon/pi-web-access):

```bash
pi install npm:pi-web-access
```

The provider must be loaded in the child and register all four tools, including `source_check`, before launch; a missing required tool prevents a successful run. Foreground children do not load ambient parent extensions: configure `extensions` or `subagentOnlyExtensions` explicitly, or use background extension discovery as described in [Tool and extension selection](#tool-and-extension-selection). For `researcher`, fetched-source inspection is a fallback for a registered `source_check` call failing, not for missing registration.

## Overriding builtins and custom agents

You can override selected agent fields without copying the whole agent. Overrides live in settings:

- User: `~/.pi/agent/settings.json`
- Project: project config settings file (`.pi/settings.json` in standard Pi)

```json
{
  "subagents": {
    "agentOverrides": {
      "reviewer": {
        "description": "Independent review tier",
        "inheritProjectContext": false
      }
    }
  }
}
```

Supported override fields: `description`, `output`, `outputMode`, `defaultReads`, `model`, `fallbackModels`, `defaultProvider`, `thinking`, `systemPromptMode`, `inheritProjectContext`, `inheritGlobalContext`, `inheritSkills`, `defaultContext`, `contextBrief`, `acceptanceRole`, `disabled`, `skills`, `tools`, and `systemPrompt`.

- `description` replaces the discovered description for builtin and custom agents, which lets list output show deployment-specific routing or model metadata.
- Use `output: false`, `defaultReads: false`, `defaultContext: false`, or `acceptanceRole: false` to clear an inherited value.
- Use `tools: "inherit"` when that one role should omit its bundled or frontmatter tool allowlist and receive Pi's normal builtins (plus ambient extensions when it runs as a background child).
- Project overrides beat user overrides field by field: a project override replaces only the fields it sets, and fields set only in the user override still apply.
- Matching package, user, and project agents also receive override fields, which replace the same fields declared in their frontmatter. This lets a shared agent keep its persona while local settings choose the effective model, context, tools, or other supported options.

Disable and restore:

- `disabled: true` hides a builtin from runtime discovery and agent-facing `subagent_control({ action: "list" })` output.
- `subagents.disableBuiltins: true` disables all builtins at once.
- Edit the scope's settings file (`~/.pi/agent/settings.json`, or `.pi/settings.json`) to set that agent's `disabled: true`; remove the entry to re-enable it.
- Copy a bundled builtin or package agent verbatim into the user or project agent dir (default `user`) as an editable custom file that shadows the original.
- Delete the scope's custom agent file and/or its settings override entry to restore the bundled default.

These edits operate in one scope at a time (`~/.pi/agent/` or `.pi/`). Project overrides still win over user ones, so a project-scope disable survives a user-scope enable until you edit the project scope.

## Model setup and onboarding

Every launch of a native agent needs an explicit model in its effective definition; implicit parent-session inheritance no longer unlocks a launch. Run `/subagents-onboarding` in a TUI session or set `subagents.agentOverrides.<name>.model` in user or project settings; the literal `"inherit"` is a valid explicit choice that pins the parent session model. See [models.md](models.md#setup-readiness-and-onboarding) for the readiness rule, precedence, and the gate error.

In TUI sessions, onboarding opens automatically after session start whenever at least one runnable agent is still unconfigured. It runs on `startup`, `new`, `resume`, and `fork`; `reload` does not reopen it. Print, JSON, and RPC sessions never open the picker and their launches report the setup error instead. If another prompt is active when the deferred wizard fires, that attempt is dropped until the next session or a manual run. Cancelling stops automatic retries for the current session and preserves picks already saved; the next session prompts again for the remaining agents. Read-only definitions from extra scan directories cannot be edited by the wizard and are reported with their manual `agentOverrides.<name>.model` path each session until fixed. The wizard skips already-configured agents, and disabled agents, external runners, and runtime-registered agents need no model.

## Parent prompt discovery

`advertise` defaults to true: every file-defined agent is offered to the parent prompt unless its frontmatter sets `advertise: false`. When the `subagent` tool is active, pi-cciotti adds an agent-owned catalog of names and descriptions to the parent system prompt. Explicitly opted-out agents, disabled agents, runtime-registered agents, and agents excluded by the current capability ceiling are omitted. Advertisement is not supported through settings overrides.

Because the default is on, the catalog caps are what bound parent-turn cost: 16 entries and 12,288 rendered bytes, oldest-name-first overflow omitted with an explicit count. An agent directory large enough to hit them should opt the bulk of it out rather than rely on truncation. Setting `delegationLevel: "never"` withdraws the entries while keeping the guidance, so an operator who almost never delegates stops paying for a catalog on every turn (see [configuration.md](configuration.md#delegationlevel)).

Advertisement is discovery, not automatic routing. The catalog is sorted by name and limited to 16 agents and 12,288 total rendered UTF-8 bytes, including XML escaping, instructions, and omission counts. Descriptions are capped at 512 UTF-8 bytes before escaping. Entries that cannot fit are omitted; canonical agent names are never truncated. The parent still calls `subagent_control({ action: "list" })` before execution to confirm that the selected agent is discovered; external CLI runner availability and capability rows are reported to the operator through `/subagents`.

The file catalog snapshot refreshes at session start/reload and after extension-owned agent-management mutations. External file or settings edits require `/reload`; ordinary turns do not poll the filesystem. Tool availability and capability-ceiling filtering are checked in memory on every prompt. A failed management-triggered refresh withdraws the catalog until a successful refresh, without changing the persisted mutation's result.

## Prompt assembly

Subagents are narrow by default. Custom agents start with a clean system prompt and only the context you intentionally give them. They do not automatically inherit Pi's whole base prompt, project instruction files, or discovered skills catalog.

Use these fields when an agent should see more:

| Field | Effect |
|-------|--------|
| `systemPromptMode: append` | Append the agent prompt to Pi's normal base prompt. |
| `inheritProjectContext: true` | Keep inherited repository instructions from files like `AGENTS.md` and `CLAUDE.md`. |
| `inheritGlobalContext: true` | Also keep the operator's global context file from the Pi config agent directory (such as `~/.pi/agent/AGENTS.md`). Defaults to `false`. |
| `inheritSkills: true` | Let the child see Pi's discovered skills catalog. |
| `defaultContext: fork` | Prefer forked session context for this agent. The call cannot override it — mode is agent-owned (M2). If the parent has no persisted session file or current leaf yet, the implicit default falls back to `fresh` without a failed first attempt. Explicit launch `context` is internal/extension-only and `context: "fork"` remains strict when set. |
| `defaultContext: summary` | Prefer a role-directed context brief distilled from the parent session for this agent. The brief is prepended to the child task (alongside a launch `prequel` when one is supplied; the prequel is consumed only for `fork`/`summary` modes and stays absent for `fresh`). Generation failures (or a missing persisted parent session) fall back to `fresh` with a warning and never abort the run. |
| `contextBrief` | Optional role-directed instruction shaping the agent's `summary` context brief (for example a scout wants entry points and open questions, a reviewer wants decisions and diffs). Absent, the built-in distillation instruction applies and the agent's `description` still shapes the brief. The child has no access to the parent conversation, so the brief carries the requirements and critical state its job needs. Declaring it does not enable summary mode — the mode comes only from the agent's own `defaultContext`. |

Builtin agents opt into repository instruction inheritance by default so they follow repo-specific rules out of the box, but global context remains excluded unless `inheritGlobalContext: true` is set. This changes the behavior of existing agents that previously received global context as part of `inheritProjectContext: true`. `delegate` also uses append mode because its job is orchestration inside the parent workflow.

## Frontmatter reference

A full example:

```yaml
---
name: scout
# Optional: registers this as code-analysis.scout while preserving name: scout
package: code-analysis
description: Fast codebase recon
advertise: true
aliases: explorer, code-scout
tools: read, grep, find, ls, bash, mcp:chrome-devtools
excludeTools: bash
extensions:
subagentOnlyExtensions: ./tools/child-only-search.ts
model: claude-haiku-4-5
thinking: high
systemPromptMode: replace
inheritProjectContext: false
inheritGlobalContext: false
inheritSkills: false
skills: safe-bash, review-checklist
skillPath: ./skills, ../shared-skills
output: context.md
defaultReads: context.md
defaultProgress: true
async: true
timeoutMs: 900000
toolTimeoutMs: 600000
acceptance: {"level":"none","reason":"lightweight lookup"}
acceptanceRole: read-only
interactive: true
---

Your system prompt goes here.
```

Simple-scalar list fields accept either a comma-separated form or a newline block list with one `- item` per line. This applies to `tools`, `excludeTools`, `defaultReads`, `skill`/`skills`, `skillPath`, `extensions`, and `subagentOnlyExtensions`:

```yaml
tools:
  - read
  - mcp:github/search_repositories
```

Field notes:

| Field | Notes |
|-------|-------|
| `package` | Optional package identifier. A file with `name: scout` and `package: code-analysis` registers as `code-analysis.scout`; serialization keeps `name` and `package` separate. |
| `advertise` | Include this agent's name and description in the parent system prompt when the `subagent` tool is active. Defaults to `true`; set `advertise: false` to keep an agent out of the prompt while leaving it fully launchable by name or through `subagent_control({ action: "list" })`. |
| `aliases` | Optional comma-separated or block-list names that resolve to this agent for selection and explicit `agent` and task inputs. Runtime status, persistence, and config still use the canonical `name`. Exact canonical names take precedence over aliases, and alias collisions between distinct canonical agents fail as ambiguous. |
| `tools` | Strict child tool allowlist. Named extension tools must also have their provider loaded. `mcp:` entries select tools of a server configured in Pi's builtin `mcp` extension: `mcp:server` allows every tool of that server, `mcp:server/tool` one exact tool. Pi's wildcard allowlist entries such as `mcp__*` pass through unchanged as raw patterns; see [MCP tools](#mcp-tools). `subagent` is not a valid entry: children cannot launch subagents. |
| `excludeTools` | Optional child tool deny-list applied after normal tool resolution. Entries are exact names or `*` patterns, matched the way Pi matches them. With an explicit `tools` allowlist, matching names are removed; when `tools` is omitted, the names are excluded from the child session's default tool set. Unknown names are ignored by Pi without making the agent definition invalid. |
| `extensions` | Omitted means a background child loads the parent's ambient extensions; empty means no ambient extensions; list values load exactly those extensions. Foreground children never load ambient extensions, so for them only listed values apply. |
| `subagentOnlyExtensions` | Extension paths loaded only in this agent's child sessions. Tools registered there are unavailable to the main agent unless also installed through normal Pi extension configuration. |
| `model` | Default model. Bare ids prefer the current provider when possible, then unique registry matches. |
| `fallbackModels` | Optional ordered backup models. A provider-style failure before any tool use retries the next entry within the same launch; see [models.md](models.md#fallback-models). |
| `thinking` | Appended as a `:level` suffix at runtime unless a suffix is already present. |
| `systemPromptMode` | `replace` by default; `append` keeps Pi's base prompt. |
| `inheritProjectContext` | Keeps or strips inherited repository instruction blocks. |
| `inheritGlobalContext` | Keeps or strips the operator's global context file from the Pi config agent directory (e.g. `~/.pi/agent/AGENTS.md`). It has an effect only when `inheritProjectContext` is `true`; otherwise all context files are already disabled. Defaults to `false`. |
| `inheritSkills` | Keeps or strips Pi's discovered skills catalog. |
| `defaultContext` | Optional `fresh`, `fork`, or `summary` launch-context preference for this agent. A launch that omits `context` resolves from it (missing → `fresh`); the call cannot override the agent's mode. Implicit `fork`/`summary` fall back to `fresh` when the parent has no persisted session file or current leaf; explicit launch `context: "fork"`/`context: "summary"` (internal/extension-only) remains strict. |
| `contextBrief` | Optional role-directed instruction shaping a `summary` context brief for the agent. |
| `skills` | Selects specific skills for the child, regardless of `inheritSkills`. |
| `skillPath` | Invocation-private skill files or discovery directories. Relative paths resolve from the agent definition file. Local matches take precedence, while unresolved or unreadable matches fall back to normal skill discovery. This field discovers candidates only; `skills` still selects what the child receives. |
| `output` | Default single-agent output file. |
| `defaultReads` | Files to read before running the agent. |
| `defaultProgress` | Maintain `progress.md`. |
| `async` | Default a single-agent launch to background (`true`) or foreground (`false`) when the call omits `async`. Explicit call values and `forceTopLevelAsync` win. |
| `timeoutMs` | Positive integer default runtime deadline in milliseconds for single-agent launches. Foreground launches use 30 minutes when neither the call nor agent provides a timeout; explicit `timeoutMs`/`maxRuntimeMs` and agent defaults win. |
| `toolTimeoutMs` | Optional positive integer hard per-tool-call deadline in milliseconds. An explicit call value wins, then this agent default, global `toolTimeoutMs`, and `PI_SUBAGENT_TOOL_TIMEOUT_MS`. When omitted, known-fast built-in tools get a five-minute default; long-running tools get attention notices but no hard default. It does not extend the run-level deadline; `bg_wait` is exempt. |
| `acceptance` | Acceptance default for single-agent launches. Use a scalar level such as `checked` or an inline/block YAML map such as `{ level: "none", reason: "lightweight lookup" }`. Explicit call values win; parallel task and workflow-step acceptance remains per-item configuration. |
| `acceptanceRole` | Optional `read-only` or `writer` role for automatic acceptance inference. Explicit task mutation or no-edit intent wins; otherwise the declared role replaces agent-name guessing. This does not grant or revoke tools. With `output`, a `read-only` child is told to return the artifact in its final reply for the runtime to save, instead of writing the file itself. |
| `interactive` | Parsed for compatibility but not currently enforced. |
| `memory` | Opt-in role-specific persistent memory. See below. |

### Required host extensions

Hosts can import `registerRequiredChildExtensions` from `pi-cciotti/required-child-extensions` and register `{ sessionId, extensions: [{ id, path }] }`. Paths resolve to existing files and are canonicalized into an immutable launch snapshot; bounded safe IDs appear in evidence instead of paths. One registration is allowed per parent session until its idempotent `dispose()` runs, normally on `session_shutdown`.

Required paths follow ordinary extension resolution and survive agent defaults and `extensions: []` across native foreground, detached, nested, and recovery launches. A `capabilityCeiling.denyExtensions` conflict or required load/provider-registration failure rejects before model resolution. External runners are excluded, and status/watch paths do not query the registry.
## Per-agent persistent memory

A recurring custom agent can opt into a durable, role-specific memory scope with the `memory` frontmatter field:

```yaml
memory:
  scope: project
  path: security-reviewer
```

This is independent of Pi's own parent/session/project memory system and writes nothing to it. Memory lives under a dedicated `agent-memory/` namespace so the two never collide.

How it works:

- On each run, the first 200 lines of `MEMORY.md` in the resolved memory directory are injected into the child system prompt, so the agent can recall accumulated role notes such as threat-model entries, release gotchas, or verified commands.
- Agents with write tools (`edit`, `write`, or `bash`, or no `tools` allowlist at all) are told they may append concise dated entries to the file.
- Agents without write tools receive a read-only memory block and are not instructed to edit it. A read-only reviewer can recall prior notes without gaining write capability.
- The memory directory is never created eagerly. The agent's own `write` tool creates it (and `MEMORY.md`) on the first persist.
- Memory paths are validated against `.`/`..` traversal and symlink escape. An unsafe or unresolvable scope is silently skipped rather than breaking the run.

Scopes:

- Project: resolves under `<project>/.pi/agent-memory/<path>` and travels with the repo.
- User: resolves under `~/.pi/agent/agent-memory/<path>` and is shared across projects for that agent.

## Refinement overlays

A refinement overlay is bounded, project-local guidance layered on top of one agent's system prompt without editing the agent file. Use it when an agent repeatedly stumbles on the same project-specific issue and recent run evidence shows what to correct.

```text
/subagents-refine reviewer
```

How it works:

- `refine` collects bounded evidence from that agent's recent runs in the project (statuses, errors, review findings, residual risks, output tails), then launches a fresh read-only proposal child to draft small guidance edits from that evidence.
- Proposed guidance is validated before it is written. Edits that try to override safety, policy, tool, output, acceptance, developer, or system instructions are rejected, as are edits that target all agents or base agent files.
- The accepted overlay is stored at `.pi/subagents/refinements/<agent>.md` with revision metadata and snapshots. Each `refine` or `refine.rollback` adds a snapshot, and `refine.rollback` restores the previous revision.
- At launch, the current overlay is injected into that agent's child system prompt as a `<pi-cciotti-refinement>` block scoped to this project. The base agent definition is never modified.

`refine.show` prints the current overlay and revision history. Delete the overlay file to remove the refinement entirely.

## Tool and extension selection

How `tools` behaves:

- `tools` omitted: the child session gets Pi's normal builtin tools.
- `tools` present: regular tool names become an explicit allowlist.
- `tools:` empty: the child session gets no tools.

`excludeTools` is applied after this resolution as Pi matches it: each entry is an exact tool name or a `*` pattern. It can narrow an explicit `tools` allowlist or, when `tools` is omitted, remove names from Pi's default builtin tool set. Runtime-injected tools are excluded when an entry matches them the same way. An empty `excludeTools` list has no effect.

An allowlisted name does not load the extension that registers it. Load that provider through `extensions`, `subagentOnlyExtensions`, a path-like `tools` entry, or (background children only) normal Pi extension discovery.

Ambient extensions depend on where the child runs. Local foreground children are sessions inside the parent Pi process and never load the parent's ambient extensions; otherwise the parent would start a second copy of each ambient extension, including this one. Background children are sessions inside the detached runner process and load the ambient extensions unless the agent sets `extensions` or the capability ceiling denies extensions. Local foreground children do inherit the providers the parent's extensions registered (`pi.registerProvider`), so their models resolve without loading those extensions again. MCP builtins load in both modes (see MCP tools below).

More rules:

- `mcp:` entries are split out as Pi's builtin MCP tool names (see MCP tools below) without granting normal builtins unless those builtins are also listed.
- Raw Pi allowlist entries such as `mcp__*` pass through unchanged and load the builtin `mcp` extension (see MCP tools below).
- The discovery tools the selected MCP exposures need (`codemode`, `tool_search`) are added to the child allowlist, with the matching builtin loaded; naming one directly in `tools` does the same.
- Path-like `tools` entries, such as extension paths or `.ts`/`.js` files, are treated as tool-extension paths rather than tool names.
- Internal runtime tools such as `structured_output` are added to an explicit allowlist only when their contract is active.

Examples:

- `tools` omitted and `extensions` omitted: normal builtins; a background child also loads the ambient extensions.
- `tools: read, fixture_search` plus `subagentOnlyExtensions: ./tools/fixture-search.ts`: the provider loads only in this agent's child sessions, and the registered `fixture_search` name survives the strict allowlist.

`extensions` controls child extension loading:

```yaml
# Omitted: all normal extensions load

# Empty: no extensions
extensions:

# Allowlist
extensions: /abs/path/to/ext-a.ts, /abs/path/to/ext-b.ts
```

When `extensions` is present, normal discovered extensions are disabled. The listed extensions, path-like `tools` entries, required pi-cciotti runtime extensions, and `subagentOnlyExtensions` still load.

Use `subagentOnlyExtensions` when a custom extension tool should exist only inside child sessions. It is scoped by agent config: every run of that agent receives those extension paths, while other agents do not unless they declare the same field. The current model does not have a separate named-subagent audience inside one agent definition.

To apply the same `extensions` allowlist to every agent that does not declare its own, set `subagents.defaultExtensions` in user or project settings (see [configuration.md](configuration.md)).

Before the first model turn, the child runtime compares every explicit tool name with Pi's final filtered registry. A missing provider fails the run with the unavailable names and concrete `subagentOnlyExtensions`/`extensions` guidance, instead of letting a direct or nested child silently continue without its requested tools.

### MCP tools

MCP tools come from Pi's builtin `mcp` extension (Pi 1.10.0 or newer); [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter) is no longer integrated (hard cutover, no compatibility layer). A `mcp:` entry becomes the allowlist name `mcp__<server>__<tool>`, or the whole-server pattern `mcp__<server>__*`, sanitized as Pi names them: characters outside `[A-Za-z0-9_]` become `_`, and names over 64 characters take an 8-hex `sha256(server\0tool)` suffix. Pi's SDK sessions load no builtin extension on their own, so a child loads the ones its plan needs: `builtin:mcp` when its allowlist names an `mcp__` entry, plus `builtin:codemode` or `builtin:tool-search` for the discovery tool its selected exposure needs. Every other child loads no builtin and connects no MCP server, while an MCP-selector child connects every enabled server in the same `mcp.json`. Pi 1.10 does not export its config loader, naming or exposure helpers, or tool-name matcher, so this extension pins the ported rules with a drift test against the installed Pi package; loading only the selected servers in an MCP child waits on Pi exporting its config loader. An older Pi, or an extension replacing a requested builtin (a third-party `/mcp` command), fails the launch instead of running without MCP tools.

Examples:

- `tools: mcp:chrome-devtools`: the builtin MCP tools of the `chrome-devtools` server (`mcp__chrome_devtools__*`), plus `codemode` under Pi's default exposure.
- `tools: read, bash, mcp:chrome-devtools/navigate`: `read` and `bash` as builtins, the server's `navigate` tool, and the discovery tool its exposure needs.

Exposure decides reachability. A `direct` tool is declared to the model natively and is a hard requirement; a `codemode` or `deferred` tool is reachable only through `codemode` or `tool_search`, once that discovery builtin is loaded and allowlisted, under the allowlist's `mcp__` filter; a `hidden` tool is never reachable. Exact selectors follow `toolExposure`, whole-server selectors every configured exposure: `codemode` for `codemode` exposure (the default) and the `codemode-deferred` alias, `tool_search` for `deferred`, neither for `direct`, which Pi declares natively. Pi also demotes a configured `direct` tool whose input schema has properties the model cannot declare to `codemode`, which the launch plan cannot know offline: such a tool selected under `direct` stays unreachable unless `codemode` is also in `tools` (or another selection already needs it). A server `hidden` exposure, a `hidden` effective exposure on an exact selector, or excluding a needed discovery tool (exact name or `*` pattern, matching Pi's `excludeTools`), fails the launch. This cannot widen access: with any `mcp__` entry in the allowlist Pi registers no non-matching MCP tool, so `codemode` and `tool_search` reach only allowlisted tools.

The server is validated fail-closed before launch against Pi's own config: `~/.pi/agent/mcp.json` and, for a trusted project, `<cwd>/.pi/mcp.json` (the child's working directory, as core reads it). A project entry replaces the same-name global entry, may only set `enabled`, `exposure`, and `toolExposure` unless it carries `command`/`url`/`type`, and may not use `auth`; a namespace clash drops the later server. The check covers presence, `enabled`, transport shape (`command`, or an http(s) `url`, never `sse`), `exposure`/`toolExposure`, those project rules, and the namespace clash; other field validation stays with Pi and surfaces as missing tools at child start. A selector naming an undefined or `enabled: false` server, or a `hidden` exposure, fails with an error naming `pi mcp add`. Session-only trust decisions do not extend to child sessions: children resolve trust from the persisted `~/.pi/agent/trust.json` and global `defaultProjectTrust`, so a project trusted only for the current session has its `.pi` resources skipped in children (including a project-only `.pi/mcp.json`) until it is trusted in `~/.pi/agent/trust.json` or global settings set `defaultProjectTrust: "always"`. The child's `SettingsManager` gets the resolver's same trust decision, so its `mcp` extension ignores an untrusted `<cwd>/.pi/mcp.json`.

Tool names are matched only when the child starts: Pi waits for servers before the first prompt only for `direct` tools, so under `codemode` exposure an exact name can be reported missing while the server connects, while a whole-server pattern is satisfied while its server's namespace is pending. Under the strict allowlist a missing `mcp__<server>__<tool>` name fails the launch with a diagnostic naming the missing tool, the sanitized-name risk (another tool on that server sanitizes to the same name, so Pi hashes both, or the name is over-long), and the `mcp:server` alternative; a `mcp:server` pattern fails only when no registered tool matches it and no namespace is pending. `mcp:server` is the robust form. A hidden tool stays registered in Pi but is excluded from this check, so it cannot satisfy a required name.

Subagents receive MCP tools only when the `tools` allowlist names an `mcp__` entry: an `mcp:` selector or a raw pattern such as `mcp__*`. Restricted children do not get Pi's shared MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`): no selector can name them, and `mcp__*` does not match them. An explicit `tools` allowlist that names no `mcp__` entry excludes `mcp__*` and those three resource tools, because Pi leaves every MCP tool reachable through codemode and tool search whenever an allowlist carries no `mcp__` entry. A raw `mcp__*` counts as an `mcp__` entry, so the exclusions are not added.

There is no `mcp:*` selector for every configured server. To cover all servers, either list each one (`mcp:notion, mcp:github, ...`) or use the raw pattern. The raw pattern is the native allowlist entry `mcp__*`, which Pi matches against every tool of every enabled server. Pi's MCP filter turns on for any `mcp__` entry, so only matching MCP tools are registered. Discovery tools need to be listed beside it, because `codemode` (the default exposure) and `deferred` tools are reachable only through them:

```yaml
tools:
  - read
  - grep
  - find
  - ls
  - bash
  - codemode
  - tool_search
  - mcp__*
```

`codemode` and `tool_search` reach only the filtered set, so loading them does not widen access. Servers with `direct` exposure need neither; drop them when nothing needs them, since each is a model-facing tool the child carries. `tools` stays a strict allowlist: regular builtins such as `edit` and `write` are not in the example and must be listed to be available. With no `tools` field the child gets no MCP tools.

A raw pattern skips the launch-time config validation that `mcp:` selectors get. An undefined, disabled, or hidden server is not caught before launch. When nothing usable exists, or the pattern matches nothing and no namespace is pending, the child fails at start with the generic unavailable-tools diagnostic instead of the `pi mcp add` error.

Pi's shared MCP resource tools are not covered by `mcp__*`. Listing them explicitly is fragile: they register only after a server with resources connects, so the child-start required-tool check can fail.

An `excludeTools` entry that matches `mcp__*` removes all MCP access. For `mcp:` selections, excluding a discovery tool that the plan auto-added fails the launch, so keep those discovery tools permitted. With a raw `mcp__*` pattern, discovery tools are only the entries you list; excluding one drops it from the allowlist, and the tools of its exposure become unreachable, with no launch error. Capability ceilings accept literal names only and reject `*`, so a ceiling's `allowedTools` cannot list `mcp__*`.

## Skills

Skills are `SKILL.md` files made available to an agent. The prompt includes skill metadata and the file location; the agent reads the full skill file only when the task matches.

Discovery uses project-first precedence:

1. Project config `skills/{name}/SKILL.md` (`.pi/skills/{name}/SKILL.md` in standard Pi)
2. Project packages and project settings packages via `package.json -> pi.skills`
3. Current task cwd package via `package.json -> pi.skills`
4. Project config `settings.json -> skills`
5. `~/.pi/agent/skills/{name}/SKILL.md`
6. User packages and user settings packages via `package.json -> pi.skills`
7. `~/.pi/agent/settings.json -> skills`

Skill policy is configured on the agent definition; a workflow child cannot override it. `skill` is additive across an agent's configuration; `false` disables skills.

```ts
{ source: `return runs.run("main", { agent: "scout", task: "..." })` }
```

Available skills use this shape in the child prompt:

```xml
The following configured skills are available to this subagent.
Use the read tool to load a skill's file when the task matches its description.
When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.

<available_skills>
  <skill>
    <name>safe-bash</name>
    <description>Run shell commands safely.</description>
    <location>/absolute/path/to/safe-bash/SKILL.md</location>
  </skill>
</available_skills>
```

If an agent has an explicit `tools` allowlist and resolved skills, `read` is added for that child run so the listed skill files can be loaded on demand.

Missing skills do not fail execution. The result summary shows a warning.

Agent-local `skillPath` candidates never enter Pi's parent/global skills catalog. Pair `inheritSkills: false` with explicit `skills` and `skillPath` when a child should receive only its selected private skills.

## The bundled pi-cciotti skill

The package bundles a `pi-cciotti` skill that is automatically available to the parent agent when the extension is installed. Availability is not automatic routing or permission to delegate: the parent works directly unless the operator requests delegation in the current request or through applicable user/project instructions — including `delegationLevel` in subagent config, whose session guideline carries that standing authorization or restriction (see [configuration.md](configuration.md#delegationlevel)). Once authorized, use the smallest bounded child or workflow whose evidence, independent review, specialization, parallelism, or isolation benefit earns its overhead. It is for the orchestrating parent only: child subagents never receive it, and their context is explicitly filtered to strip parent-only orchestration instructions.

What it covers:

- **Delegation patterns**: how to select a bounded agent and single, parallel, scripted, or async shape after delegation is authorized, including fresh or forked context.
- **Prompt workflow recipes**: how to apply the packaged techniques directly with `subagent(...)` when the user describes the workflow in natural language instead of invoking a slash command. This includes parallel review, review-loop, parallel research, parallel context-build, parallel handoff-plan, gather-context-and-clarify, and parallel cleanup.
- **Role-agent prompting guidance**: compact contract prompts instead of long scripts, what to include in role-specific meta prompts, and retrieval budgets for researchers.
- **Safety boundaries**: child agents must not run subagents unless their resolved builtin tools explicitly include `subagent`, and must escalate unapproved decisions as a terminal `BLOCKED: <reason>` status.
- **One-shot completion**: children run one-shot and report back; there is no parent↔child messaging channel, so a child that cannot safely complete returns `BLOCKED: <reason>` and the parent decides the follow-up.
- **Control and diagnostics**: attention signals, soft interrupts, status, and the `doctor` action.

If you are writing an agent that has been asked to orchestrate subagents, the bundled skill helps it behave correctly without guessing the patterns. If you are a human user, you do not need to read it; the README and prompt shortcuts encode the same workflows in user-facing form.
