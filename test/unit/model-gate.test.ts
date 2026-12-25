import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentConfig } from "../../src/agents/agents.ts";
import { createSubagentExecutor, missingWorkflowChildModels, prepareWorkflowLaunchParams } from "../../src/runs/foreground/subagent-executor.ts";
import { createRunFanoutBudget, getRunFanoutBudgetSnapshot } from "../../src/runs/shared/run-fanout-budget.ts";
import { DIRS, type Details, type SubagentState } from "../../src/shared/types.ts";

const gatePrefix = "Subagents are not set up yet";
const singleGate = `${gatePrefix}: no model configured for 'reviewer'. Run /subagents-onboarding or set agentOverrides.reviewer.model (use "inherit" to pin the parent session model).`;

const createdDirs: string[] = [];

afterEach(() => {
	for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeCwd(label: string): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `pi-model-gate-${label}-`));
	createdDirs.push(cwd);
	return cwd;
}

function agentFixture(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name,
		description: `Test agent: ${name}`,
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritGlobalContext: false,
		inheritProjectContext: false,
		inheritSkills: false,
		source: "builtin",
		filePath: `/tmp/agents/${name}.md`,
		...overrides,
	};
}

function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: "session-model-gate",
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
		workflowControllers: new Map(),
	};
}

const gateAgents = [
	agentFixture("reviewer"),
	agentFixture("copywriter"),
	agentFixture("worker", { model: "openai/gpt-5-mini" }),
	agentFixture("inherit-reviewer", { model: "inherit" }),
];

function createExecutor(agents: AgentConfig[], state: SubagentState = createState()) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; }, sendMessage() {} } as never,
		state,
		config: { control: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: os.tmpdir(),
		getSubagentSessionRoot: () => os.tmpdir(),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents }),
	});
}

function createContext(cwd: string) {
	return {
		cwd,
		hasUI: false,
		ui: {},
		sessionManager: {
			getSessionId() { return "session-model-gate"; },
			getSessionFile() { return null; },
		},
		modelRegistry: { getAvailable() { return []; } },
		model: { provider: "anthropic", id: "claude-sonnet-4" },
	} as never;
}

function textOf(result: AgentToolResult<Details>): string {
	const first = result.content[0];
	return first && first.type === "text" ? first.text : "";
}

function traceErrors(result: AgentToolResult<Details>): string[] {
	return (result.details.workflow?.trace ?? [])
		.filter((entry) => entry.state === "failed")
		.map((entry) => entry.error ?? "");
}

function missionChildKeys(result: AgentToolResult<Details>): string[] {
	return (result.details.mission?.workflowChildren ?? []).map((child) => child.key);
}

describe("subagent model gate", () => {
	it("rejects a single launch of an agent without a model", async () => {
		const cwd = makeCwd("single");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-single",
			{ agent: "reviewer", task: "review the change", async: false },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.equal(result.isError, true);
		assert.equal(textOf(result), singleGate);
		assert.equal(result.details.mode, "single");
		assert.deepEqual(result.details.results, []);
	});

	it("lets an explicit per-run model satisfy the gate for that launch", async () => {
		const cwd = makeCwd("single-model");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-single-model",
			{ agent: "reviewer", task: "review the change", async: false, model: "openai/gpt-5-mini" },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.doesNotMatch(textOf(result), new RegExp(gatePrefix));
	});

	it("lets a literal inherit agent satisfy the gate", async () => {
		const cwd = makeCwd("inherit-agent");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-inherit-agent",
			{ agent: "inherit-reviewer", task: "review the change", async: false },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.doesNotMatch(textOf(result), new RegExp(gatePrefix));
	});

	it("rejects a tasks launch naming every unconfigured agent", async () => {
		const cwd = makeCwd("tasks");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-tasks",
			{ tasks: [{ agent: "reviewer", task: "one" }, { agent: "copywriter", task: "two" }], async: false },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /no model configured for 'copywriter', 'reviewer'\./);
		assert.equal(result.details.mode, "single");
		assert.deepEqual(result.details.results, []);
	});

	it("does not let the top-level model unlock tasks", async () => {
		const cwd = makeCwd("tasks-top-level-model");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-tasks-top-level-model",
			{ tasks: [{ agent: "reviewer", task: "one" }], async: false, model: "openai/gpt-5-mini" },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.equal(result.isError, true);
		assert.equal(textOf(result), singleGate);
	});

	it("lets a task model satisfy the gate for that task", async () => {
		const cwd = makeCwd("tasks-task-model");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-tasks-task-model",
			{ tasks: [{ agent: "reviewer", task: "one", model: "openai/gpt-5-mini" }], async: false },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.doesNotMatch(textOf(result), new RegExp(gatePrefix));
	});

	it("fails a workflow child at admission before any claim, mission record, or worktree preflight", async () => {
		const cwd = makeCwd("workflow-child");
		const executor = createExecutor(gateAgents);
		const budget = createRunFanoutBudget("gate-workflow-child", 3);
		createdDirs.push(budget.directory);
		const result = await executor.execute(
			"gate-workflow-child",
			{
				workflowScript: `return await runs.run("gated", { agent: "reviewer", task: "review", worktree: true });`,
				async: false,
				runFanoutBudget: budget,
			},
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		assert.deepEqual(traceErrors(result), [singleGate]);
		assert.deepEqual(missionChildKeys(result), []);
		assert.deepEqual(getRunFanoutBudgetSnapshot(budget), { used: 0, limit: 3, remaining: 3 });
	});

	it("fails a runs.all batch wholesale when one child lacks a model", async () => {
		const cwd = makeCwd("workflow-batch");
		const executor = createExecutor(gateAgents);
		const budget = createRunFanoutBudget("gate-workflow-batch", 4);
		createdDirs.push(budget.directory);
		const result = await executor.execute(
			"gate-workflow-batch",
			{
				workflowScript: `return await runs.all([{ key: "configured", agent: "worker", task: "one" }, { key: "reviewer-child", agent: "reviewer", task: "two" }, { key: "copywriter-child", agent: "copywriter", task: "three" }]);`,
				async: false,
				runFanoutBudget: budget,
			},
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		const errors = traceErrors(result);
		assert.equal(errors.length, 3);
		for (const error of errors) {
			assert.match(error, /no model configured for 'copywriter', 'reviewer'\./);
			assert.doesNotMatch(error, /'worker'/);
		}
		assert.deepEqual(missionChildKeys(result), []);
		assert.deepEqual(getRunFanoutBudgetSnapshot(budget), { used: 0, limit: 4, remaining: 4 });
	});

	it("fails an async workflow child at admission without claiming budget", async () => {
		const cwd = makeCwd("async-workflow-child");
		const state = createState();
		const executor = createExecutor(gateAgents, state);
		const budget = createRunFanoutBudget("gate-async-workflow-child", 2);
		createdDirs.push(budget.directory);
		const result = await executor.execute(
			"gate-async-workflow-child",
			{ workflowScript: `return await runs.run("gated", { agent: "reviewer", task: "review" });`, runFanoutBudget: budget },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		const asyncId = result.details.asyncId;
		assert.ok(asyncId, textOf(result));
		const asyncDir = path.join(DIRS.async, asyncId);
		createdDirs.push(asyncDir);
		const statusFile = path.join(asyncDir, "status.json");
		let status: { state?: string; steps?: Array<{ workflowKey?: string; status?: string; error?: string }>; runFanoutBudget?: { used: number; limit: number; remaining: number } } | undefined;
		for (let attempt = 0; attempt < 300; attempt++) {
			if (fs.existsSync(statusFile)) {
				const parsed = JSON.parse(fs.readFileSync(statusFile, "utf-8")) as typeof status;
				if (parsed?.state === "failed" || parsed?.state === "complete") {
					status = parsed;
					break;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.ok(status, "expected the async workflow to settle");
		const step = status.steps?.find((candidate) => candidate.workflowKey === "gated");
		assert.equal(step?.status, "failed");
		assert.equal(step?.error, singleGate);
		assert.deepEqual(status.runFanoutBudget, { used: 0, limit: 2, remaining: 2 });
	});

	it("lets an explicit per-run model satisfy the gate for workflow children", async () => {
		const cwd = makeCwd("workflow-model");
		const executor = createExecutor(gateAgents);
		const budget = createRunFanoutBudget("gate-workflow-model", 2);
		createdDirs.push(budget.directory);
		const result = await executor.execute(
			"gate-workflow-model",
			{
				workflowScript: `return await runs.run("allowed", { agent: "reviewer", task: "review" });`,
				async: false,
				model: "openai/gpt-5-mini",
				runFanoutBudget: budget,
			},
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		for (const error of traceErrors(result)) assert.doesNotMatch(error, new RegExp(gatePrefix));
		// The child was admitted, so its fan-out slot was claimed before the launch failed downstream.
		assert.equal(getRunFanoutBudgetSnapshot(budget).used, 1);
	});

	it("exempts a resume child from the gate", async () => {
		const cwd = makeCwd("workflow-resume");
		const executor = createExecutor(gateAgents);
		const result = await executor.execute(
			"gate-workflow-resume",
			{ workflowScript: `return await runs.run("resumed", { resume: "retained-run-id", task: "follow up" });`, async: false },
			new AbortController().signal,
			undefined,
			createContext(cwd),
		);
		for (const error of traceErrors(result)) assert.doesNotMatch(error, new RegExp(gatePrefix));
	});

	it("leaves management and inspection paths untouched", async () => {
		const cwd = makeCwd("management");
		const executor = createExecutor(gateAgents);
		const context = createContext(cwd);
		for (const [id, params] of [
			["gate-status", { action: "status" }],
			["gate-list", { action: "list" }],
			["gate-doctor", { action: "doctor" }],
		] as const) {
			const result = await executor.execute(id, params, new AbortController().signal, undefined, context);
			assert.doesNotMatch(textOf(result), new RegExp(gatePrefix), `${params.action} must stay open`);
		}
	});
});

describe("workflow child effective model admission", () => {
	function missingFor(cwd: string, workflowDefaults: Record<string, unknown>, params: Record<string, unknown>): string[] {
		return missingWorkflowChildModels({
			workflowCwd: cwd,
			discoverAgents: () => ({ agents: gateAgents }),
			agents: gateAgents,
			workflowDefaults: workflowDefaults as never,
			calls: [{ key: "child", params }],
		}).map((agent) => agent.name);
	}

	it("lets a workflow child's own model satisfy the gate without a workflow default", () => {
		const cwd = makeCwd("child-model");
		assert.deepEqual(missingFor(cwd, {}, { agent: "reviewer", task: "review", model: "openai/gpt-5-mini" }), []);
		assert.equal(
			prepareWorkflowLaunchParams({}, { agent: "reviewer", task: "review", model: "openai/gpt-5-mini" }, "workflow-run", "child").model,
			"openai/gpt-5-mini",
		);
	});

	it("rejects an empty or undefined child model key even when the workflow default is set", () => {
		const cwd = makeCwd("child-empty-model");
		for (const model of [undefined, "", "   "]) {
			assert.deepEqual(missingFor(cwd, { model: "openai/gpt-5-mini" }, { agent: "reviewer", task: "review", model }), ["reviewer"]);
			// The prepared launch mirrors `{ ...workflowDefaults, ...childParams }`: the child key wins.
			assert.equal(prepareWorkflowLaunchParams({ model: "openai/gpt-5-mini" }, { agent: "reviewer", task: "review", model }, "workflow-run", "child").model, model);
		}
	});

	it("lets the workflow default satisfy a child that sets no model key", () => {
		const cwd = makeCwd("child-default-model");
		assert.deepEqual(missingFor(cwd, { model: "openai/gpt-5-mini" }, { agent: "reviewer", task: "review" }), []);
		assert.equal(
			prepareWorkflowLaunchParams({ model: "openai/gpt-5-mini" }, { agent: "reviewer", task: "review" }, "workflow-run", "child").model,
			"openai/gpt-5-mini",
		);
	});
});
