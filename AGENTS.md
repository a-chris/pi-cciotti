# AGENTS.md

Agents working in this repository must read [VISION.md](VISION.md) before making product, architecture, scope, or backlog-disposition decisions.
VISION.md is the acceptance policy for this project: use it to judge whether a proposed change, issue, or PR fits.
This file intentionally does not duplicate user-global or tool-level instructions.

## Where work and PRs go

This checkout is a fork with two remotes:

- `origin` = `a-chris/pi-cciotti` — the owner's fork. **All work and all pull requests go here.**
- `upstream` = `nicobailon/pi-subagents` — the original project. Read-only: never push branches or open PRs against it.

Before creating a PR, verify which repo `gh` resolved to:

```
gh repo view --json nameWithOwner -q .nameWithOwner   # must print a-chris/pi-cciotti
```

If it prints `nicobailon/pi-subagents`, do not continue: run `gh repo set-default a-chris/pi-cciotti` and re-check. This is not hypothetical — when a remote named `upstream` exists, `gh` prefers it over `origin` for PR creation, and that silently targets the original repo.

When creating a PR: branch from `origin/main`, push to `origin`, and let `gh pr create` target the fork (or pass `--repo a-chris/pi-cciotti` explicitly).

## Skills

`skills/` holds the skills this package ships, declared by `pi.skills` and published through `package.json` `files`. They load for anyone running Pi with the extension installed:

- `pi-cciotti` — delegation guidance for the tools this extension provides.
- `council-mode` — the bounded advisor-council workflow (`/council`).

`.pi/skills/` holds maintainer-only skills for this checkout. Pi discovers them when opened in this folder, and the package build does not copy or declare them, so they never reach extension users:

- `backport-upstream-commit-to-fork` — port a commit or a batch from `upstream` by behaviour: VISION.md gate first, fetch both remotes, triage against this fork's real tree, per-commit verification, delivery through `origin`.

Read one before doing that kind of work, or ask Pi for `/skill:<name>`.

## Running tests

Dependencies are installed with Bun (`bun install --frozen-lockfile --ignore-scripts`); the pinned version is in `.bun-version`.
Run the minimum number of test files needed to cover your changes. Do not run the full suite during development.

Single test file commands:

- Unit: `node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/<file>.test.ts`
- Integration: `node --experimental-strip-types --import ./test/support/register-loader.mjs --test test/integration/<file>.test.ts` (the register-loader import is required; plain `npm test` flags do not apply to a single file)

Pick the test files that cover the behavior you changed; if no existing test file covers it, add one. Only run the whole suite (`bun run test:all`) once, at the end of the work, together with `bun run typecheck`, as the final proof that everything is working.

## Final proof against the real pi runtime

Unit fixtures build contexts as plain object literals, which hides receiver-loss bugs in
the session-manager readers that pi defines on its prototype (`buildContextEntries`).
After `bun run test:all` and `bun run typecheck`, run the shape test once so it loads the
installed pi package rather than skipping:

```
node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/declaration-pinning-session-manager-shape.test.ts
```

Point `PI_CCIOTTI_NATIVE_SDK` at an isolated SDK root to pin which install is used; without
it the test picks up the global `@earendil-works/pi-coding-agent`. The test skips itself when
no install is present, so a run with `skipped 1` means the real-runtime check did not happen.
