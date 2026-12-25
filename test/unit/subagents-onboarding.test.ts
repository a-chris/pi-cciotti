import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { clearSkillCache } from "../../src/agents/skills.ts";
import { EXTRA_AGENT_DIRS_ENV } from "../../src/agents/agents.ts";
import { registerSlashCommands } from "../../src/slash/slash-commands.ts";
import { runSubagentsOnboarding } from "../../src/slash/subagents-onboarding.ts";

initTheme("dark");

const BUILTIN_AGENT_NAMES = ["copywriter", "delegate", "evidence-auditor", "oracle", "planner", "researcher", "reviewer", "scout", "worker"];

let tempDir = "";
let extraAgentDir = "";
let oldAgentDir: string | undefined;
let oldExtraAgentDirs: string | undefined;

function projectAgentsDir(): string {
	return path.join(tempDir, ".pi", "agents");
}

function userSettingsPath(): string {
	return path.join(tempDir, "agent-home", "settings.json");
}

function projectSettingsPath(): string {
	return path.join(tempDir, ".pi", "settings.json");
}

function writeSettings(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function readSettings(filePath: string): Record<string, any> {
	return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

/** Disable the bundled agents so each test controls the exact missing set. */
function disableBuiltins(): void {
	writeSettings(projectSettingsPath(), { subagents: { disableBuiltins: true } });
}

/** Pin every bundled agent except the named ones to `inherit` so only those stay unconfigured. */
function pinBuiltinsExcept(...unpinned: string[]): void {
	const agentOverrides = Object.fromEntries(
		BUILTIN_AGENT_NAMES.filter((name) => !unpinned.includes(name)).map((name) => [name, { model: "inherit" }]),
	);
	writeSettings(userSettingsPath(), { subagents: { agentOverrides } });
}

function writeProjectAgent(name: string, description: string, model?: string): void {
	fs.mkdirSync(projectAgentsDir(), { recursive: true });
	fs.writeFileSync(
		path.join(projectAgentsDir(), `${name}.md`),
		["---", `name: ${name}`, `description: ${description}`, ...(model === undefined ? [] : [`model: ${model}`]), "---", "", `${description}.`, ""].join("\n"),
	);
}

function writeExtraAgent(name: string, description: string): void {
	fs.mkdirSync(extraAgentDir, { recursive: true });
	fs.writeFileSync(
		path.join(extraAgentDir, `${name}.md`),
		["---", `name: ${name}`, `description: ${description}`, "---", "", `${description}.`, ""].join("\n"),
	);
	process.env[EXTRA_AGENT_DIRS_ENV] = extraAgentDir;
}

function projectAgentFrontmatter(name: string): string {
	return fs.readFileSync(path.join(projectAgentsDir(), `${name}.md`), "utf-8");
}

/** Render the real selector from the `ctx.ui.custom` factory so title, subtitle and rows can be asserted. */
function renderPicker(factory: unknown): string[] {
	const component = (factory as (tui: unknown, theme: unknown, kb: unknown, done: unknown) => { render(width: number): string[] })(
		{ requestRender() {} },
		{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
		{ matches: (key: string, binding: string) => key === binding },
		() => {},
	);
	return component.render(200).map((line) => line.trimEnd());
}

function piStub(sent: Array<{ customType?: string; content?: string; display?: boolean }> = []) {
	return { sendMessage: (message: { customType?: string; content?: string; display?: boolean }) => sent.push(message) } as never;
}

const REGISTRY_MODELS = [
	{ provider: "anthropic", id: "claude-sonnet-4" },
	{ provider: "openai", id: "gpt-5-mini" },
];

describe("subagents onboarding command", () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-onboarding-"));
		extraAgentDir = path.join(tempDir, "extra-agents");
		// Anchor project discovery here so fixture agents stay inside the temp tree.
		fs.mkdirSync(path.join(tempDir, ".pi"), { recursive: true });
		oldAgentDir = process.env.PI_CODING_AGENT_DIR;
		oldExtraAgentDirs = process.env[EXTRA_AGENT_DIRS_ENV];
		process.env.PI_CODING_AGENT_DIR = path.join(tempDir, "agent-home");
		delete process.env[EXTRA_AGENT_DIRS_ENV];
		clearSkillCache();
	});

	afterEach(() => {
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		if (oldExtraAgentDirs === undefined) delete process.env[EXTRA_AGENT_DIRS_ENV];
		else process.env[EXTRA_AGENT_DIRS_ENV] = oldExtraAgentDirs;
		clearSkillCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("walks only unconfigured agents in order, shows progress, and persists each pick immediately", async () => {
		disableBuiltins();
		writeProjectAgent("ready-agent", "Ready agent", "openai/gpt-5-mini");
		writeProjectAgent("beta-worker", "Beta worker agent");
		writeProjectAgent("alpha-reviewer", "Alpha reviewer agent");

		const titles: string[] = [];
		const renderedPickers: string[] = [];
		const notified: string[] = [];
		let refreshes = 0;
		let persistedBeforeSecondPicker = "";
		const ctx = {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: {
				refresh: async () => {
					refreshes += 1;
					return { aborted: false, errors: new Map() };
				},
				getAvailable: () => REGISTRY_MODELS,
			},
			ui: {
				custom: async (factory: unknown, options: { blocked?: { message?: string } }) => {
					titles.push(options.blocked?.message ?? "");
					const lines = renderPicker(factory);
					renderedPickers.push(lines.join("\n"));
					if (titles.length === 1) return { confirmed: true, value: "anthropic/claude-sonnet-4" };
					persistedBeforeSecondPicker = projectAgentFrontmatter("alpha-reviewer");
					return { confirmed: true, value: "inherit" };
				},
				select: async () => assert.fail("frontmatter agents must not prompt for an override scope"),
				notify: (message: string) => notified.push(message),
			},
		};

		const outcome = await runSubagentsOnboarding(piStub(), ctx as never);

		assert.equal(outcome, "completed");
		assert.deepEqual(titles, ["Configure subagent models (1/2)", "Configure subagent models (2/2)"]);
		assert.equal(refreshes, 1, "the model registry must be refreshed once for the whole walk");
		assert.match(renderedPickers[0] ?? "", /project — Alpha reviewer agent/);
		assert.match(renderedPickers[0] ?? "", /Inherit parent session model/);
		assert.match(renderedPickers[0] ?? "", /claude-sonnet-4 \[anthropic\]/);
		assert.match(renderedPickers[1] ?? "", /project — Beta worker agent/);
		assert.match(persistedBeforeSecondPicker, /^model: anthropic\/claude-sonnet-4$/m);
		assert.match(projectAgentFrontmatter("beta-worker"), /^model: inherit$/m);
		assert.match(projectAgentFrontmatter("ready-agent"), /^model: openai\/gpt-5-mini$/m);
		assert.equal(notified.at(-1), "Configured 2 of 2.");
	});

	it("prompts the override scope once per wizard and reuses it for later saves", async () => {
		pinBuiltinsExcept("reviewer", "worker");
		const scopePrompts: string[] = [];
		const notified: string[] = [];
		const ctx = {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async (title: string) => {
					scopePrompts.push(title);
					return "project";
				},
				notify: (message: string) => notified.push(message),
			},
		};

		const outcome = await runSubagentsOnboarding(piStub(), ctx as never);

		assert.equal(outcome, "completed");
		assert.deepEqual(scopePrompts, ["Save subagent override for reviewer"]);
		const project = readSettings(projectSettingsPath());
		assert.equal(project.subagents.agentOverrides.reviewer.model, "inherit");
		assert.equal(project.subagents.agentOverrides.worker.model, "inherit");
		const user = readSettings(userSettingsPath());
		assert.equal(user.subagents.agentOverrides.reviewer, undefined);
		assert.equal(user.subagents.agentOverrides.worker, undefined);
		assert.equal(notified.at(-1), "Configured 2 of 2.");
	});

	it("preserves completed picks on cancel, reports the remainder, and resumes on rerun", async () => {
		disableBuiltins();
		writeProjectAgent("alpha", "Alpha agent");
		writeProjectAgent("beta", "Beta agent");
		writeProjectAgent("gamma", "Gamma agent");
		writeExtraAgent("zeta-readonly", "Read-only extra agent");

		let dismissed = 0;
		let pickers = 0;
		const notified: string[] = [];
		const ctx = {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => {
					pickers += 1;
					return pickers === 1 ? { confirmed: true, value: "inherit" } : { confirmed: false };
				},
				select: async () => assert.fail("frontmatter agents must not prompt for an override scope"),
				notify: (message: string) => notified.push(message),
			},
		};

		const outcome = await runSubagentsOnboarding(piStub(), ctx as never, { onDismiss: () => { dismissed += 1; } });

		assert.equal(outcome, "cancelled");
		assert.equal(dismissed, 1);
		assert.match(projectAgentFrontmatter("alpha"), /^model: inherit$/m);
		assert.doesNotMatch(projectAgentFrontmatter("beta"), /^model:/m);
		assert.doesNotMatch(projectAgentFrontmatter("gamma"), /^model:/m);
		assert.equal(
			notified.at(-1),
			"Configured 1 of 3. 2 agents still need a model. 1 read-only definitions cannot be edited here: 'zeta-readonly' — set agentOverrides.<name>.model or edit their files.",
		);

		const resumedTitles: string[] = [];
		const resumedNotified: string[] = [];
		const resumed = await runSubagentsOnboarding(piStub(), {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async (_factory: unknown, options: { blocked?: { message?: string } }) => {
					resumedTitles.push(options.blocked?.message ?? "");
					return { confirmed: true, value: "inherit" };
				},
				select: async () => assert.fail("frontmatter agents must not prompt for an override scope"),
				notify: (message: string) => resumedNotified.push(message),
			},
		} as never);

		assert.equal(resumed, "completed");
		assert.deepEqual(resumedTitles, ["Configure subagent models (1/2)", "Configure subagent models (2/2)"]);
		assert.match(projectAgentFrontmatter("beta"), /^model: inherit$/m);
		assert.match(projectAgentFrontmatter("gamma"), /^model: inherit$/m);
		assert.equal(
			resumedNotified.at(-1),
			"Configured 2 of 2. 1 read-only definitions cannot be edited here: 'zeta-readonly' — set agentOverrides.<name>.model or edit their files.",
		);
	});

	it("reports nothing to do when every agent already has a model", async () => {
		disableBuiltins();
		writeProjectAgent("configured-agent", "Configured agent", "inherit");
		const notified: string[] = [];
		const outcome = await runSubagentsOnboarding(piStub(), {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => assert.fail("a fully configured profile must not open a picker"),
				select: async () => assert.fail("a fully configured profile must not open a picker"),
				notify: (message: string) => notified.push(message),
			},
		} as never);

		assert.equal(outcome, "nothing-missing");
		assert.deepEqual(notified, ["All subagents have a model configured."]);
	});

	it("lists every missing agent with the manual settings path when there is no UI", async () => {
		disableBuiltins();
		writeProjectAgent("alpha", "Alpha agent");
		writeExtraAgent("zeta-readonly", "Read-only extra agent");
		const sent: Array<{ customType?: string; content?: string; display?: boolean }> = [];

		const outcome = await runSubagentsOnboarding(piStub(sent), {
			cwd: tempDir,
			hasUI: false,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => assert.fail("headless mode must not open a picker"),
				select: async () => assert.fail("headless mode must not open a picker"),
				notify: () => {},
			},
		} as never);

		assert.equal(outcome, "no-ui");
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.customType, "subagents-admin");
		assert.equal(sent[0]?.display, true);
		const content = sent[0]?.content ?? "";
		assert.match(content, /- alpha \(project\): set subagents\.agentOverrides\.alpha\.model/);
		assert.match(content, /- zeta-readonly \(user\): set subagents\.agentOverrides\.zeta-readonly\.model/);
		assert.match(content, /"inherit" to pin the parent session model/);
		assert.doesNotMatch(projectAgentFrontmatter("alpha"), /^model:/m);
	});

	it("offers inherit only with an explanatory note when the registry has no models", async () => {
		disableBuiltins();
		writeProjectAgent("solo", "Solo agent");
		const selectCalls: Array<{ title: string; items: string[] }> = [];
		const notified: string[] = [];
		// No `custom` function: selectFromList falls back to ctx.ui.select, which exposes the flat option values.
		const outcome = await runSubagentsOnboarding(piStub(), {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [] },
			ui: {
				select: async (title: string, items: string[]) => {
					selectCalls.push({ title, items });
					return "inherit";
				},
				notify: (message: string) => notified.push(message),
			},
		} as never);

		assert.equal(outcome, "completed");
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0]!.title, /^Configure subagent models \(1\/1\)\nCurrent: project — Solo agent\nNo concrete models are available in the registry; inherit is the only choice\.$/);
		assert.deepEqual(selectCalls[0]!.items, ["inherit"]);
		assert.match(projectAgentFrontmatter("solo"), /^model: inherit$/m);
		assert.equal(notified.at(-1), "Configured 1 of 1.");
	});

	it("returns already-open while another wizard is active instead of starting a second one", async () => {
		disableBuiltins();
		writeProjectAgent("solo", "Solo agent");
		let releasePicker: (() => void) | undefined;
		const pickerGate = new Promise<void>((resolve) => { releasePicker = resolve; });
		let pickers = 0;
		let dismissed = 0;
		const ctx = {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => {
					pickers += 1;
					await pickerGate;
					return { confirmed: false };
				},
				select: async () => undefined,
				notify: () => {},
			},
		};

		const first = runSubagentsOnboarding(piStub(), ctx as never, { onDismiss: () => { dismissed += 1; } });
		await new Promise((resolve) => setImmediate(resolve));
		const second = await runSubagentsOnboarding(piStub(), ctx as never);

		assert.equal(second, "already-open");
		assert.equal(pickers, 1);
		releasePicker?.();
		assert.equal(await first, "cancelled");
		assert.equal(dismissed, 1);
	});

	it("reports read-only definitions without a picker when nothing is savable", async () => {
		disableBuiltins();
		writeExtraAgent("zeta-readonly", "Read-only extra agent");
		const sent: Array<{ content?: string }> = [];
		let dismissed = 0;

		const outcome = await runSubagentsOnboarding(piStub(sent), {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => assert.fail("a read-only-only profile must not open a picker"),
				select: async () => assert.fail("a read-only-only profile must not open a picker"),
				notify: () => {},
			},
		} as never, { onDismiss: () => { dismissed += 1; } });

		assert.equal(outcome, "unsavable-only");
		assert.equal(dismissed, 0);
		const content = sent.at(-1)?.content ?? "";
		assert.match(content, /1 read-only subagent definition still needs a model/);
		assert.match(content, /PI_SUBAGENT_EXTRA_AGENT_DIRS is read-only/);
		assert.match(content, /Set subagents\.agentOverrides\.zeta-readonly\.model/);
	});

	it("reuses a project-established override scope without prompting and saves to project settings", async () => {
		pinBuiltinsExcept("reviewer");
		writeSettings(projectSettingsPath(), { subagents: { agentOverrides: { reviewer: { thinking: "high" } } } });
		const scopePrompts: string[] = [];
		const notified: string[] = [];
		const ctx = {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async (title: string) => {
					scopePrompts.push(title);
					return undefined;
				},
				notify: (message: string) => notified.push(message),
			},
		};

		const outcome = await runSubagentsOnboarding(piStub(), ctx as never);

		assert.equal(outcome, "completed");
		assert.deepEqual(scopePrompts, [], "an established project override scope must not prompt");
		const project = readSettings(projectSettingsPath());
		assert.equal(project.subagents.agentOverrides.reviewer.model, "inherit");
		assert.equal(project.subagents.agentOverrides.reviewer.thinking, "high");
		const user = readSettings(userSettingsPath());
		assert.equal(user.subagents.agentOverrides.reviewer, undefined);
		assert.equal(notified.at(-1), "Configured 1 of 1.");
	});

	it("reports onboarding errors through the command handler instead of rejecting", async () => {
		disableBuiltins();
		writeProjectAgent("solo", "Solo agent");
		const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			on: () => () => {},
			registerCommand(name: string, spec: { handler(args: string, ctx: unknown): Promise<void> }) { commands.set(name, spec); },
			registerShortcut() {},
			sendMessage() {},
		};
		registerSlashCommands(pi as never, {
			baseCwd: tempDir,
			currentSessionId: null,
			asyncJobs: new Map(),
			foregroundRuns: new Map(),
			foregroundControls: new Map(),
			lastForegroundControlId: null,
			cleanupTimers: new Map(),
			lastUiContext: null,
			poller: null,
			completionSeen: new Map(),
			watcher: null,
			watcherRestartTimer: null,
			resultFileCoalescer: { schedule: () => false, clear: () => {} },
		} as never);
		const notified: Array<{ message: string; level: string | undefined }> = [];
		await commands.get("subagents-onboarding")!.handler("", {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => { throw new Error("picker exploded"); },
				select: async () => undefined,
				notify: (message: string, level?: string) => notified.push({ message, level }),
			},
		});

		assert.deepEqual(notified, [{ message: "picker exploded", level: "error" }]);
		assert.doesNotMatch(projectAgentFrontmatter("solo"), /^model:/m);
	});

	it("passes the parent session provider through to readiness collection", async () => {
		pinBuiltinsExcept("reviewer");
		const settings = readSettings(userSettingsPath());
		settings.subagents.agentOverridesByProvider = { anthropic: { reviewer: { model: "anthropic/claude-sonnet-4" } } };
		writeSettings(userSettingsPath(), settings);

		const anthropicNotified: string[] = [];
		const configured = await runSubagentsOnboarding(piStub(), {
			cwd: tempDir,
			hasUI: true,
			model: { provider: "anthropic", id: "claude-sonnet-4" },
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => assert.fail("the provider-scoped override satisfies readiness"),
				select: async () => assert.fail("the provider-scoped override satisfies readiness"),
				notify: (message: string) => anthropicNotified.push(message),
			},
		} as never);
		assert.equal(configured, "nothing-missing");
		assert.deepEqual(anthropicNotified, ["All subagents have a model configured."]);

		const openaiNotified: string[] = [];
		const walked = await runSubagentsOnboarding(piStub(), {
			cwd: tempDir,
			hasUI: true,
			model: { provider: "openai", id: "gpt-5-mini" },
			modelRegistry: { getAvailable: () => REGISTRY_MODELS },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async () => "user",
				notify: (message: string) => openaiNotified.push(message),
			},
		} as never);
		assert.equal(walked, "completed");
		assert.equal(openaiNotified.at(-1), "Configured 1 of 1.");
		const updated = readSettings(userSettingsPath());
		assert.equal(updated.subagents.agentOverrides.reviewer.model, "inherit");
	});
});
