import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AgentConfig } from "../../src/agents/agents.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { planChildLaunch, resolveStepBehavior } from "../../src/runs/shared/child-launch-plan.ts";
import { PI_SUBAGENT_EXTENSION_BINDINGS_ENV } from "../../src/runs/shared/extension-bindings.ts";

const agent = {
	name: "worker",
	output: "report.md",
	outputMode: "file-only",
	defaultReads: ["brief.md"],
	defaultProgress: true,
	skills: ["typescript"],
	model: "openai-codex/gpt-5.6-luna",
	fast: true,
} as AgentConfig;

describe("child launch planning", () => {
	it("inherits, overrides, and explicitly disables an agent output schema", () => {
		const inherited = { type: "object", required: ["ok"] };
		const override = { type: "object", required: ["value"] };
		const schemaAgent = { ...agent, outputSchema: inherited };

		assert.equal(resolveStepBehavior(schemaAgent, {}).outputSchema, inherited);
		assert.equal(resolveStepBehavior(schemaAgent, { outputSchema: override }).outputSchema, override);
		assert.equal(resolveStepBehavior(schemaAgent, { outputSchema: false }).outputSchema, undefined);
		assert.deepEqual(resolveStepBehavior({ ...agent, outputSchema: {} }, {}).outputSchema, {});
	});

	it("resolves cwd, behavior, skills, model, and output path without side effects", () => {
		const runnerCwd = path.join("/tmp", "repo");
		const resolvedRunnerCwd = path.resolve(runnerCwd);
		const plan = planChildLaunch({
			agentConfig: agent,
			stepOverrides: { skills: ["review"], outputMode: "inline" },
			task: "Implement the change",
			runnerCwd,
			runtimeCwd: runnerCwd,
			stepCwdInput: "packages/cli",
			chainSkills: ["shared"],
		});

		assert.equal(plan.stepCwd, path.join(resolvedRunnerCwd, "packages/cli"));
		assert.equal(plan.instructionCwd, plan.stepCwd);
		assert.equal(plan.readExistenceCwd, plan.stepCwd);
		assert.equal(plan.outputPath, path.join(resolvedRunnerCwd, "packages/cli", "report.md"));
		assert.deepEqual(plan.skillNames, ["review", "shared"]);
		assert.deepEqual(plan.behavior, {
			output: "report.md",
			outputMode: "inline",
			reads: ["brief.md"],
			progress: true,
			skills: ["review", "shared"],
			model: "openai-codex/gpt-5.6-luna",
			fast: true,
		});
	});

	it("keeps dynamic namespace output unresolved until fanout items materialize", () => {
		const runnerCwd = path.join("/tmp", "repo");
		const resolvedRunnerCwd = path.resolve(runnerCwd);
		const plan = planChildLaunch({
			agentConfig: agent,
			stepOverrides: {},
			runnerCwd,
			runtimeCwd: runnerCwd,
			parallelOutputNamespace: { stepIndex: 2 },
		});

		assert.equal(plan.namespaceOutputPath, true);
		assert.equal(plan.behavior.output, "report.md");
		assert.equal(plan.outputPath, path.join(resolvedRunnerCwd, "report.md"));
	});

	it("namespaces inherited relative parallel output for concrete items", () => {
		const runnerCwd = path.join("/tmp", "repo");
		const resolvedRunnerCwd = path.resolve(runnerCwd);
		const plan = planChildLaunch({
			agentConfig: agent,
			stepOverrides: {},
			runnerCwd,
			runtimeCwd: runnerCwd,
			parallelOutputNamespace: { stepIndex: 2, taskIndex: 4 },
		});

		assert.equal(plan.namespaceOutputPath, false);
		assert.equal(plan.behavior.output, path.join("parallel-2", "4-worker", "report.md"));
		assert.equal(plan.outputPath, path.join(resolvedRunnerCwd, "parallel-2", "4-worker", "report.md"));
	});

	it("suppresses progress for read-only templated tasks", () => {
		const behavior = resolveStepBehavior(agent, {});
		const plan = planChildLaunch({
			agentConfig: agent,
			stepOverrides: {},
			resolvedBehavior: behavior,
			task: "{task}",
			originalTask: "Review-only. Do not edit files.",
			runnerCwd: "/tmp/repo",
			runtimeCwd: "/tmp/repo",
		});

		assert.equal(plan.behavior.progress, false);
	});
});

describe("child launch MCP session emission", () => {
	const closure = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

	it("emits MCP exclusions alongside an explicit allowlist that names no MCP selector", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-launch-mcp-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
		try {
			const launch = buildInProcessChildLaunch({
				host: "runner",
				cwd: root,
				childAgentName: "worker",
				childIndex: 0,
				sessionEnabled: false,
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				tools: ["read"],
			});
			assert.deepEqual(launch.session.tools, ["read"]);
			assert.deepEqual(launch.session.excludeTools, closure);
			assert.equal(launch.session.tools?.includes("codemode"), false);
			assert.equal(launch.session.tools?.includes("tool_search"), false);
			assert.deepEqual(Object.keys(launch.session.processEnv ?? {}), [PI_SUBAGENT_EXTENSION_BINDINGS_ENV]);
			assert.equal("MCP_DIRECT_TOOLS" in (launch.session.processEnv ?? {}), false);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("emits a raw mcp__* allowlist without MCP exclusions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-launch-mcp-raw-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
		try {
			const launch = buildInProcessChildLaunch({
				host: "runner",
				cwd: root,
				childAgentName: "worker",
				childIndex: 0,
				sessionEnabled: false,
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				tools: ["read", "codemode", "tool_search", "mcp__*"],
			});
			assert.deepEqual(launch.session.tools, ["read", "codemode", "tool_search", "mcp__*"]);
			assert.equal(launch.session.excludeTools, undefined);
			assert.deepEqual(launch.config.requiredTools, ["read", "codemode", "tool_search", "mcp__*"]);
			assert.equal("mcpDirectTools" in launch.config, false);
			assert.equal("MCP_DIRECT_TOOLS" in (launch.session.processEnv ?? {}), false);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("emits the translated MCP entry without exclusions when a selector is declared", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-launch-mcp-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = path.join(root, "agent");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { notion: { command: "notion-mcp" } } }), "utf-8");
			const launch = buildInProcessChildLaunch({
				host: "runner",
				cwd: root,
				childAgentName: "worker",
				childIndex: 0,
				sessionEnabled: false,
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				tools: ["read"],
				mcpDirectTools: ["notion"],
			});
			// Under Pi's default codemode exposure the selected server also needs the codemode
			// tool in the child allowlist, or its tools stay unreachable to the model.
			assert.deepEqual(launch.session.tools, ["read", "mcp__notion__*", "codemode"]);
			assert.equal(launch.session.excludeTools, undefined);
			assert.deepEqual(launch.config.mcpDirectTools, ["mcp__notion__*"]);
			assert.deepEqual(launch.config.requiredTools, ["read", "mcp__notion__*"]);
			assert.equal("MCP_DIRECT_TOOLS" in (launch.session.processEnv ?? {}), false);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
