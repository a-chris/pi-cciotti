# Models

How subagents pick models, and how to change that.

Builtin agents inherit your current Pi default model. This keeps new installs from depending on a provider you may not have configured. From there you can layer defaults and overrides:

- `subagents.defaultModel` — a default for every subagent that does not set its own model.
- `subagents.defaultProvider` — a provider preference for bare model ids, such as `llama-3`, when multiple providers expose the same id.
- `subagents.agentOverrides.<name>.model` — pin one role.
- `subagents.agentOverrides.<name>.defaultProvider` — choose or clear the provider preference for one role.
- `subagents.agentOverridesByProvider.<provider>.<name>` — layer role fields for the active parent provider.
- Per-run overrides — for one launch only.

Precedence, strongest first: per-run override → provider-scoped role override → `agentOverrides.<name>.model` → agent frontmatter `model` → `subagents.defaultModel` → the parent session model. A provider preference does not replace this order; it only resolves bare model ids when the active registry has more than one match. Fully qualified `provider/model` strings still win exactly.

Each launch resolves an ordered candidate chain: the primary model above, followed by the agent's declared [`fallbackModels`](#fallback-models) (usually none). Provider-style failures — authentication, quota/credits, rate limits, HTTP 5xx, timeouts, unavailable models, empty responses — advance to the next candidate in the chain, but only before the child has called any tool; after tool use the failure is returned instead of redoing side effects on another model. Context overflow never rotates. Separately, a verified compaction abort after useful progress may continue the retained child session once on the same model; this lifecycle recovery preserves work and is not model fallback.

Use `model: "inherit"` in agent frontmatter or `agentOverrides.<name>.model` to select the current parent session model explicitly.

## Setup readiness and onboarding

Every native launch requires an explicit model for the selected agent. An effective agent is configured only when it carries a `model` from one of: agent frontmatter, `subagents.agentOverrides.<name>.model`, `subagents.agentOverridesByProvider.<provider>.<name>.model` for the active parent provider, or an applied `subagents.defaultModel`. The literal `"inherit"` is an explicit choice to pin the parent session model and counts as configured; an agent that only falls back to the parent session model implicitly (`model` unset) does not. Disabled agents, external runners (`external-cli`, `external-job`), and runtime-registered agents are exempt. Removing `subagents.defaultModel` later re-blocks any agent it was filling.

Launching an agent without a configured model is rejected before fork, worktree, claim, or spawn preparation:

```text
Subagents are not set up yet: no model configured for 'reviewer'. Run /subagents-onboarding or set agentOverrides.reviewer.model (use "inherit" to pin the parent session model).
```

Parallel `tasks` launches resolve every task agent first, reject the whole batch, and list every missing agent before any child spawns. Workflow children are checked when each child agent is resolved and before that child claims worktree preflight, output claims, fan-out budget, or the `running` status record. Explicit per-run models satisfy that launch only: `/run reviewer[model=...]`, an API launch `model` for a single agent, `task.model` for a task, and a workflow child or workflow default model. A top-level launch `model` does not unlock `tasks`. Management and inspection paths (`subagent_control` status/list/steer/stop, `/subagents*` admin, doctor, models, fleet, and guide) are never gated.

Run `/subagents-onboarding` in a TUI session to walk only runnable agents that lack a model. It shows progress (`2/9`), each agent's source and description, concrete `provider/id` models, and `Inherit parent session model`, which saves the literal `"inherit"`. Each pick is saved immediately: builtin, package, and overridden agents write `subagents.agentOverrides.<name>.model` at the owning scope (user unless project scope wins), while custom agents update their own frontmatter. Cancelling keeps completed picks and reports how many agents still need a model; rerunning continues with the remainder. Read-only extra-directory definitions are reported with their manual `agentOverrides.<name>.model` path instead of being edited. Without a UI the command reports the missing agents and setting path without opening a picker.

The `/subagents` model picker aligns with this contract: `Inherit parent session model` writes the literal `"inherit"` instead of clearing the override, and `Clear model setting` remains the separate choice that removes the model setting.

In TUI sessions, if at least one runnable agent lacks a model, onboarding opens automatically after session start on `startup`, `new`, `resume`, and `fork`; `reload` never reopens it, and print, JSON, and RPC sessions never open the picker. If another prompt is already active when the deferred attempt fires, that attempt is dropped until the next session or a manual `/subagents-onboarding`. Cancelling stops automatic retries for the current session only; the next session prompts again for whatever remains. There is no persistent dismissed flag or `config.json` marker, and the launch gate keeps blocking in every mode in the meantime.

## Setting defaults and overrides

In `~/.pi/agent/settings.json` (user) or the project config settings file (`.pi/settings.json` in standard Pi; project wins):

```json
{
  "defaultModel": "deepseek-v4-pro",
  "subagents": {
    "defaultModel": "deepseek-v4-flash",
    "defaultProvider": "gpu-a",
    "agentOverrides": {
      "oracle": {
        "model": "deepseek-v4-pro"
      },
      "worker": {
        "defaultProvider": "gpu-b"
      }
    }
  }
}
```

To keep one role definition but configure it differently for work and personal providers, add the unambiguous provider map beside `agentOverrides`:

```json
{
  "subagents": {
    "agentOverrides": {
      "worker": { "thinking": "medium" }
    },
    "agentOverridesByProvider": {
      "github-copilot": {
        "worker": { "model": "github-copilot/gpt-5-mini" }
      },
      "openrouter": {
        "worker": { "model": "openrouter/openai/gpt-5-mini" }
      }
    }
  }
}
```

The provider key comes from the active parent session model (or an explicit host `preferredProvider`). Provider-scoped fields layer over the ordinary override in the same settings file; project settings still win over user settings.

For one run, put the override in the command:

```text
/run reviewer[model=anthropic/claude-sonnet-4:high] "Review this diff"
```

For a persistent role override:

```json
{
  "subagents": {
    "agentOverrides": {
      "reviewer": {
        "model": "anthropic/claude-sonnet-4",
        "thinking": "high"
      }
    }
  }
}
```

`subagents.defaultModel` and `subagents.defaultProvider` apply to builtin, package, user, and project agents. `defaultModel` fills only agents that do not set `model` in frontmatter. `defaultProvider` is also applied to frontmatter and override models so bare ids resolve against the intended provider. Per-run model overrides and `agentOverrides.<name>.model` win over frontmatter and the global default. The same `agentOverrides` block can change `tools`, `skills`, inherited context, prompt text, or disable an agent (see [agents.md](agents.md)); matching custom-agent frontmatter is replaced for any field set by the override.

## Fallback models

An agent can declare an ordered chain of backup models. When its primary model fails with a provider-style error before any tool use, the extension transparently retries the next declared model within the same launch. The orchestrating model is not involved: no call parameter selects or manages fallbacks, and delegation stays `subagent({ agent, task })`.

Declare the chain in agent frontmatter:

```yaml
model: openai/gpt-5.6-luna
fallbackModels:
  - anthropic/claude-sonnet-4
  - openrouter/deepseek/deepseek-chat
```

or for one role through settings:

```json
{
  "subagents": {
    "agentOverrides": {
      "worker": { "fallbackModels": ["anthropic/claude-sonnet-4"] }
    }
  }
}
```

Each entry is resolved with the same fuzzy matching as `model` (bare ids, separator and case variants, date stamps). Entries missing from the active registry are skipped with a warning; if the primary does not resolve, the launch fails as before. Under `modelScope`, fallbacks warn by default and fail only under `strict: true`.

Which failures advance the chain: quota/credit and usage-limit errors, auth failures, HTTP 401/429/5xx, connection and stream errors, timeouts, unavailable or unknown models, and empty/no-output attempts — all only before the child has called a tool. Which never do: context overflow, tool-call failures, runs stopped or timed out, and workflow-permit runs (fallback is rejected for those with an explicit error). One compaction-abort resume per run stays pinned to the same model.

One outage costs one failed attempt, not one per launch: when a model fails retryably and the chain moves on, that model is marked unhealthy for 30 minutes in a small state file shared with detached background runners. While the mark lives, later launches go straight to the first healthy candidate — with a console warning naming the skip — instead of re-trying the dead primary first. The mark expires automatically, so a recovered provider is picked back up without a restart, and agents without a fallback are never affected.

Bounding and observability: a fallback retry starts only while the run deadline has not passed and no stop/abort signal is raised, and usage is aggregated across attempts. When a fallback happens, the run output carries a note like `[fallback] openai/gpt-5.6-luna failed: … Retrying with anthropic/claude-sonnet-4.` and the result reports the model that finally served. Persistent model exclusions and read-only HTTP 429 session continuation are not part of this mechanism.

## Fast mode

Set `fast: true` on a run, in agent frontmatter, or in `subagents.agentOverrides.<name>.fast` to request the OpenAI priority service tier for supported native OpenAI-Codex children. This can use a higher quota tier or cost more. It is off by default.

Fast mode fails before launch unless the resolved model is on the allowlist. The current allowlist is `openai-codex/gpt-5.6-luna` and `openai-codex/gpt-5.6-sol`. External runners, Anthropic models, and other providers do not use fast mode.

## Recommended model tiering (optional)

A setup that works well in practice: route agents by task shape instead of running everything on one model. Four tiers:

1. **Fast workhorse** — the cheapest capable model at low thinking, for recon, lookups, and mechanical edits. Example: `openai-codex/gpt-5.6-luna:low` on `scout`.
2. **Standard well-scoped** — a mid-tier model at medium thinking, for most delegations: routine multi-file edits, focused reviews, straightforward implementation. Example: `openai-codex/gpt-5.6-luna:max` on `worker`, `reviewer`, and a lightweight `delegate` agent.
3. **Deep but bounded** — a top reasoning model at high thinking, only for hard tasks that arrive with explicit goals and completion criteria. These models tend to loop on vague goals, so keep them off open-ended work. Example: `openai-codex/gpt-5.6-sol:high` on oracle-style agents.
4. **Taste and intent** — a model that reads human intent well and makes judgment calls without looping, for ambiguous work: UX and design decisions, product tradeoffs, planning from vague requirements, writing quality. Example: `anthropic/claude-fable-5` at `low` for lighter passes and `medium` for harder ones.

The routing rule: use the capability tiers (1–3) when the task is well-scoped, and the intent tier (4) when scoping or judging is the task itself.

Each launch resolves one candidate chain and starts the child once per candidate. Provider, authentication, quota, rate-limit, stream, empty-response, and provisioning failures advance the chain (see [Fallback models](#fallback-models)); context overflow is terminal for the attempt. When every candidate fails, the run reports the last failure.

## Thinking level defaults

Set `subagents.defaultThinking` to give builtin, package, user, and project agents without a `thinking` value a shared thinking level, independent of the parent session's default. Project settings win over user settings. Matching `agentOverrides.<name>.thinking` and per-run thinking overrides replace frontmatter; otherwise explicit frontmatter remains in effect. `thinking: false` remains an explicit opt-out:

```json
{
  "subagents": {
    "defaultThinking": "medium",
    "agentOverrides": {
      "reviewer": { "thinking": "high" }
    }
  }
}
```

If your provider rejects model IDs with thinking suffixes, set `subagents.disableThinking: true` in user or project settings. That clears bundled builtin thinking defaults in one place. An explicit higher-precedence `agentOverrides.<name>.thinking` value can opt a role back in or replace custom-agent frontmatter thinking.

### Thinking ceiling

Set `subagents.maxThinking` to enforce a hard maximum for every native Pi child. The supported levels, from least to most thinking, are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`:

```json
{
  "subagents": {
    "defaultThinking": "medium",
    "maxThinking": "xhigh"
  }
}
```

Requests above the ceiling fail before child startup; the setting covers frontmatter, `agentOverrides`, per-run overrides, parallel and workflow children, nested launches, and resumed children. Project settings take precedence over user settings. External runners retain their existing behavior.

## Extension defaults

Set `subagents.defaultExtensions` to give builtin, package, user, and project agents without an `extensions` field a shared extension allowlist:

- Absent: preserves Pi's normal ambient extension discovery.
- Empty array: sets `extensions: []` for agents that do not explicitly define it, disabling ambient extension loading.
- Non-empty array: supplies that allowlist to agents that do not explicitly define one.

Project settings win over user settings. Use `agentOverrides.<name>.extensions` for per-agent settings; a matching override replaces custom-agent frontmatter for that field.

```json
{
  "subagents": {
    "defaultExtensions": [],
    "agentOverrides": {
      "researcher": {
        "extensions": ["./tools/research.ts"]
      }
    }
  }
}
```

A non-array value, an array containing a non-string entry, or an empty/whitespace-only string raises a settings error naming `defaultExtensions` and the offending settings file, matching the validation pattern used by `defaultModel` and `defaultThinking`.

## Inspecting the live mapping

To see what `pi-cciotti` has actually loaded right now:

```text
/subagents-models
/subagents-models reviewer
```

That reports the live runtime mapping, which can differ from settings on disk until you reload Pi.

## Fuzzy model matching

You do not have to spell a model exactly. Model ids are matched fuzzily against the registry, so these all resolve to the same model:

- Provider separator variations: `anthropic/claude-sonnet-4`, `anthropic:claude-sonnet-4`, `anthropic.claude-sonnet-4`
- Id separator variations: `claude-haiku-4.5` vs `claude-haiku-4-5`
- Case differences: `Claude-Sonnet-4` vs `claude-sonnet-4`
- Optional trailing date stamps: `claude-haiku-4-5-20251001` or `claude-haiku-4-5-2025-10-01` vs `claude-haiku-4-5`

Exact `provider/id` matches still win, and a qualified provider query never silently switches providers — it only matches within the named provider. Ambiguous bare ids that exist under multiple providers still require a provider prefix or the current session's provider to disambiguate.

Registry ids that themselves contain `/` (Hugging Face `owner/name`) resolve the same way as Pi's main agent: `thinkingmachines/Inkling` becomes `huggingface/thinkingmachines/Inkling` when that id is unique or offered by the current session provider. A first path segment that matches a registered provider still means `provider/id`.

## Model scope enforcement

To keep subagents inside a budget or compliance profile, enforce a model scope. Put `subagents.modelScope` in user or project settings (project overrides user):

```json
{
  "subagents": {
    "modelScope": {
      "enforce": true,
      "strict": true,
      "allow": ["inherit", "openai/gpt-5-*", "openai-codex/gpt-5.6-*"],
      "agents": {
        "worker": { "allow": ["openai-codex/gpt-5.6-luna"] },
        "reviewer": { "allow": ["inherit"] }
      }
    }
  }
}
```

- `allow` is a list of glob patterns matched against the resolved `provider/id` (only `*` is special, case-insensitive). The literal `inherit` means the current parent session model.
- `agents.<name>` adds a second allow-list for that agent. The model must pass both the global list and the matching agent list, so an agent rule cannot weaken the global rule. Agent rules inherit `enforce` and `strict` when those fields are absent.
- A top-level `enforce: true` with only agent allow-lists restricts only those named agents. Unknown names are allowed so settings can be shared across projects and machines.
- Models you pass explicitly — the tool-call `model`, `--model`, or a clarify pick — error and abort the run.
- By default, models from agent frontmatter, `subagents.defaultModel`, or the inherited parent session model only warn and remain available, so existing configurations keep working while you tighten the scope.
- Set `strict: true` with `enforce: true` to reject every resolved out-of-scope model, including inherited models.
- `enforce: true` requires at least one non-empty global or agent `allow` list; otherwise the config is rejected at load time.

Model scope is policy only. It rejects or warns; it does not select a cheaper model. Set `agentOverrides.worker.model` to choose a worker model and use `modelScope.agents.worker` to prevent a per-run override from escaping that restriction.

`inherit` expands in the parent process at each launch. It is never sent to the child as a model id. A nested child therefore inherits its immediate parent's current model, not the original top-level model. If no parent model is available, an enforced `inherit` entry does not match and fails closed.

Project `modelScope` settings replace the complete user `modelScope`, as with the existing project-over-user settings precedence. Project settings are trusted and can therefore replace user restrictions.
