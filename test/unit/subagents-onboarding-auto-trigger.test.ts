import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const childScript = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const scenario = process.env.SCENARIO;
const project = process.env.SCENARIO_CWD;
const { default: registerSubagentExtension } = await import("./src/extension/index.ts");

const handlers = new Map();
const pi = new Proxy({
	events: { on() { return () => {}; }, emit() {} },
	on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
	registerTool() {},
	registerCommand() {},
	registerShortcut() {},
	registerMessageRenderer() {},
	sendMessage() {},
	getSessionName() {},
}, { get(target, property) { return property in target ? target[property] : () => undefined; } });

function makeContext({ mode = "tui", hasUI = true, provider = "prov1", custom } = {}) {
	const notifications = [];
	const calls = [];
	const ctx = {
		cwd: project,
		mode,
		hasUI,
		model: { provider, id: "parent-model" },
		ui: {
			notify(message, level) { notifications.push({ message, level }); },
			setWidget() {},
			theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } },
			async custom(...args) { calls.push(args); return custom ? await custom(...args) : undefined; },
		},
		modelRegistry: {
			async refresh() { return { errors: new Map(), aborted: false }; },
			getAvailable() { return [{ provider: "anthropic", id: "claude-sonnet-4" }]; },
			getAll() { return []; },
		},
		sessionManager: {
			getSessionId() { return "auto-trigger-session"; },
			getSessionFile() { return null; },
			getEntries() { return []; },
			getBranch() { return []; },
		},
	};
	return { ctx, calls, notifications };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fireStart = async (reason, ctx) => {
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason }, ctx);
};
const fireLastStart = async (reason, ctx) => await handlers.get("session_start").at(-1)({ reason }, ctx);
const fireShutdown = async (ctx) => {
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
};

registerSubagentExtension(pi);

if (scenario === "tui-startup") {
	const { ctx, calls, notifications } = makeContext({ mode: "tui" });
	await fireStart("startup", ctx);
	await sleep(100);
	await fireShutdown(ctx);
	process.stdout.write(JSON.stringify({ calls: calls.length, notifications }));
} else if (scenario === "reload-skipped") {
	const { ctx, calls, notifications } = makeContext({ mode: "tui" });
	await fireStart("reload", ctx);
	await sleep(100);
	await fireShutdown(ctx);
	process.stdout.write(JSON.stringify({ calls: calls.length, notifications }));
} else if (scenario === "non-tui") {
	const printed = makeContext({ mode: "print", hasUI: false });
	const rpc = makeContext({ mode: "rpc", hasUI: true });
	await fireStart("startup", printed.ctx);
	await fireStart("new", rpc.ctx);
	await sleep(100);
	await fireShutdown(rpc.ctx);
	process.stdout.write(JSON.stringify({ printCalls: printed.calls.length, rpcCalls: rpc.calls.length }));
} else if (scenario === "cancel-session-scope") {
	const first = makeContext({ mode: "tui" });
	await fireStart("startup", first.ctx);
	await sleep(100);
	await fireLastStart("new", first.ctx);
	await sleep(60);
	const firstCallsAfterRetry = first.calls.length;
	const next = makeContext({ mode: "tui" });
	await fireStart("startup", next.ctx);
	await sleep(100);
	await fireShutdown(next.ctx);
	process.stdout.write(JSON.stringify({ firstCallsAfterRetry, nextCalls: next.calls.length }));
} else if (scenario === "provider-configured") {
	const { discoverAgents } = await import("./src/agents/agents.ts");
	const names = discoverAgents(project, "both").agents.map((agent) => agent.name);
	assert.ok(names.length > 0, "fixture project must discover bundled agents");
	const overrides = Object.fromEntries(names.map((name) => [name, { model: "inherit" }]));
	fs.writeFileSync(
		path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"),
		JSON.stringify({ subagents: { agentOverridesByProvider: { prov1: overrides } } }),
	);
	const { ctx, calls, notifications } = makeContext({ mode: "tui", provider: "prov1" });
	await fireStart("startup", ctx);
	await sleep(100);
	await fireShutdown(ctx);
	process.stdout.write(JSON.stringify({ calls: calls.length, notifications }));
} else if (scenario === "stale-session") {
	const stale = makeContext({ mode: "tui" });
	const replacement = makeContext({ mode: "print", hasUI: false });
	await fireStart("startup", stale.ctx);
	await fireStart("new", replacement.ctx);
	await sleep(100);
	await fireShutdown(replacement.ctx);
	process.stdout.write(JSON.stringify({ staleCalls: stale.calls.length, replacementCalls: replacement.calls.length }));
} else if (scenario === "no-duplicate") {
	let release = () => {};
	const gate = new Promise((resolve) => { release = resolve; });
	const first = makeContext({ mode: "tui", custom: async () => { await gate; return undefined; } });
	await fireStart("startup", first.ctx);
	await sleep(30);
	await fireLastStart("startup", first.ctx);
	await sleep(30);
	const whileOpen = first.calls.length;
	release();
	await sleep(50);
	await fireShutdown(first.ctx);
	process.stdout.write(JSON.stringify({ whileOpen, afterRelease: first.calls.length }));
} else if (scenario === "stale-error") {
	const stale = makeContext({ mode: "tui", custom: async () => { throw new Error("extension ctx is stale after session replacement or reload"); } });
	await fireStart("startup", stale.ctx);
	await sleep(100);
	await fireShutdown(stale.ctx);
	process.stdout.write(JSON.stringify({ calls: stale.calls.length, notifications: stale.notifications.length }));
} else {
	throw new Error("unknown scenario: " + scenario);
}
`;

const createdDirs: string[] = [];

function runScenario(scenario: string): Record<string, unknown> {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), `pi-onboarding-auto-${scenario}-`));
	createdDirs.push(base);
	const agentHome = path.join(base, "agent-home");
	const cwd = path.join(base, "project");
	fs.mkdirSync(agentHome, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_CODING_AGENT_DIR: agentHome,
		SCENARIO: scenario,
		SCENARIO_CWD: cwd,
	};
	delete env.PI_SUBAGENT_CHILD;
	const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", childScript], {
		cwd: root,
		env,
		encoding: "utf-8",
		timeout: 60_000,
	});
	assert.equal(result.status, 0, `scenario ${scenario} failed: ${result.stderr}\n${result.stdout}`);
	return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
}

describe("session-start subagent onboarding auto-trigger", () => {
	beforeEach(() => {
		createdDirs.length = 0;
	});

	afterEach(() => {
		for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it("opens the onboarding picker after a TUI startup event and schedules it after the handler returns", () => {
		const result = runScenario("tui-startup");
		assert.equal(result.calls, 1);
		const notifications = result.notifications as Array<{ message: string }>;
		assert.equal(notifications.length, 1);
		assert.match(notifications[0]!.message, /^Configured 0 of \d+\. \d+ agents still need a model\.$/);
	});

	it("does not open the picker on a reload session_start", () => {
		const result = runScenario("reload-skipped");
		assert.equal(result.calls, 0);
		assert.deepEqual(result.notifications, []);
	});

	it("never auto-opens the picker in print or RPC sessions", () => {
		const result = runScenario("non-tui");
		assert.equal(result.printCalls, 0);
		assert.equal(result.rpcCalls, 0);
	});

	it("stops retrying for the rest of the session after cancel and prompts again in the next session", () => {
		const result = runScenario("cancel-session-scope");
		assert.equal(result.firstCallsAfterRetry, 1);
		assert.equal(result.nextCalls, 1);
	});

	it("passes the parent session provider to readiness discovery so provider-scoped overrides count", () => {
		const result = runScenario("provider-configured");
		assert.equal(result.calls, 0);
		assert.deepEqual(result.notifications, []);
	});

	it("drops the scheduled callback when the session is replaced before it fires", () => {
		const result = runScenario("stale-session");
		assert.equal(result.staleCalls, 0);
		assert.equal(result.replacementCalls, 0);
	});

	it("never opens a second wizard while onboarding is already active", () => {
		const result = runScenario("no-duplicate");
		assert.equal(result.whileOpen, 1);
		assert.equal(result.afterRelease, 1);
	});

	it("swallows stale-context errors from the deferred onboarding picker", () => {
		const result = runScenario("stale-error");
		assert.equal(result.calls, 1);
		assert.equal(result.notifications, 0);
	});
});
