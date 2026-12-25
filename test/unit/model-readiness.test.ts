import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	assertWorkflowChildModelConfigured,
	collectEffectiveAgents,
	findAgentsMissingModel,
	formatModelGateError,
	hasExplicitLaunchModel,
	isModelConfigured,
	isModelGateEligible,
	resolveWorkflowChildModel,
	SubagentModelGateError,
} from "../../src/agents/model-readiness.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

const single = "Subagents are not set up yet: no model configured for 'reviewer'. Run /subagents-onboarding or set agentOverrides.reviewer.model (use \"inherit\" to pin the parent session model).";
const multiple = "Subagents are not set up yet: no model configured for 'reviewer', 'worker'. Run /subagents-onboarding or set agentOverrides.<name>.model for each (use \"inherit\" to pin the parent session model).";

const createdDirs: string[] = [];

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

function userSettingsPath(): string {
	return path.join(process.env.HOME ?? os.homedir(), ".pi", "agent", "settings.json");
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function writeAgentFile(cwd: string, scope: "user" | "project", name: string, model: string | undefined): void {
	const filePath = scope === "user"
		? path.join(process.env.HOME ?? os.homedir(), ".pi", "agent", "agents", `${name}.md`)
		: path.join(cwd, ".pi", "agents", `${name}.md`);
	const frontmatter = ["---", `name: ${name}`, `description: ${name} description`, ...(model === undefined ? [] : [`model: ${model}`]), "---", ""].join("\n");
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${frontmatter}Body for ${name}.\n`, "utf-8");
}

function makeProjectDir(label: string): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `pi-model-readiness-${label}-`));
	createdDirs.push(cwd);
	// A `.pi` directory makes this cwd its own project root, so project settings and agents stay local.
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	return cwd;
}

describe("model readiness predicate", () => {
	beforeEach(() => {
		fs.rmSync(path.dirname(userSettingsPath()), { recursive: true, force: true });
	});

	afterEach(() => {
		fs.rmSync(path.dirname(userSettingsPath()), { recursive: true, force: true });
		for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it("treats only an explicit model as configured", () => {
		assert.equal(isModelConfigured(agentFixture("reviewer")), false);
		assert.equal(isModelConfigured(agentFixture("reviewer", { model: "openai/gpt-5-mini" })), true);
		assert.equal(isModelConfigured(agentFixture("reviewer", { model: "inherit" })), true);
	});

	it("excludes disabled, external-runner, and runtime agents from the gate", () => {
		assert.equal(isModelGateEligible(agentFixture("reviewer")), true);
		assert.equal(isModelGateEligible(agentFixture("reviewer", { source: "project" })), true);
		assert.equal(isModelGateEligible(agentFixture("reviewer", { disabled: true })), false);
		assert.equal(isModelGateEligible(agentFixture("external", { source: "user", runner: { type: "external-cli", command: "pi" } })), false);
		assert.equal(isModelGateEligible(agentFixture("external", { source: "user", runner: { type: "external-job", provider: "acme" } })), false);
		assert.equal(isModelGateEligible(agentFixture("runtime-worker", { source: "runtime" })), false);
	});

	it("lists gate-eligible unconfigured agents sorted by name", () => {
		const missing = findAgentsMissingModel([
			agentFixture("worker"),
			agentFixture("reviewer"),
			agentFixture("scout", { model: "inherit" }),
			agentFixture("disabled-agent", { disabled: true }),
			agentFixture("external", { source: "user", runner: { type: "external-cli", command: "pi" } }),
			agentFixture("runtime-agent", { source: "runtime" }),
		]);
		assert.deepEqual(missing.map((agent) => agent.name), ["reviewer", "worker"]);
	});

	it("counts a non-empty launch model only", () => {
		assert.equal(hasExplicitLaunchModel("openai/gpt-5-mini"), true);
		assert.equal(hasExplicitLaunchModel("inherit"), true);
		assert.equal(hasExplicitLaunchModel(undefined), false);
		assert.equal(hasExplicitLaunchModel(""), false);
		assert.equal(hasExplicitLaunchModel("   "), false);
		assert.equal(hasExplicitLaunchModel(false), false);
	});

	it("formats the gate message for one and for many missing agents", () => {
		assert.equal(formatModelGateError([{ name: "reviewer" }]), single);
		assert.equal(formatModelGateError([{ name: "reviewer" }, { name: "worker" }]), multiple);
	});
});

describe("model readiness from effective discovery", () => {
	beforeEach(() => {
		fs.rmSync(path.dirname(userSettingsPath()), { recursive: true, force: true });
	});

	afterEach(() => {
		fs.rmSync(path.dirname(userSettingsPath()), { recursive: true, force: true });
		for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function reviewerModel(agents: ReturnType<typeof collectEffectiveAgents>): string | undefined {
		return agents.find((agent) => agent.name === "reviewer")?.model;
	}

	it("reports bundled agents without a model as missing", () => {
		const cwd = makeProjectDir("defaults");
		const agents = collectEffectiveAgents({} as never, cwd);
		assert.equal(reviewerModel(agents), undefined);
		const missing = findAgentsMissingModel(agents).map((agent) => agent.name);
		assert.ok(missing.includes("reviewer"));
		assert.ok(missing.includes("worker"));
	});

	it("counts agentOverrides.<name>.model as configured", () => {
		const cwd = makeProjectDir("overrides");
		writeJson(userSettingsPath(), { subagents: { agentOverrides: { reviewer: { model: "anthropic/claude-sonnet-4" } } } });
		assert.equal(reviewerModel(collectEffectiveAgents({} as never, cwd)), "anthropic/claude-sonnet-4");
	});

	it("counts the literal inherit override as configured", () => {
		const cwd = makeProjectDir("inherit-override");
		writeJson(userSettingsPath(), { subagents: { agentOverrides: { reviewer: { model: "inherit" }, worker: { model: "inherit" } } } });
		const agents = collectEffectiveAgents({} as never, cwd);
		assert.equal(reviewerModel(agents), "inherit");
		assert.equal(agents.find((agent) => agent.name === "worker")?.model, "inherit");
		const missing = findAgentsMissingModel(agents).map((agent) => agent.name);
		assert.equal(missing.includes("reviewer"), false);
		assert.equal(missing.includes("worker"), false);
	});

	it("counts an applied subagents.defaultModel as configured", () => {
		const cwd = makeProjectDir("default-model");
		writeJson(userSettingsPath(), { subagents: { defaultModel: "deepseek-v4-flash" } });
		const agents = collectEffectiveAgents({} as never, cwd);
		assert.equal(reviewerModel(agents), "deepseek-v4-flash");
		assert.deepEqual(findAgentsMissingModel(agents), []);
	});

	it("counts a frontmatter model as configured", () => {
		const cwd = makeProjectDir("frontmatter");
		writeAgentFile(cwd, "project", "custom-reviewer", "openai/gpt-5-mini");
		const agents = collectEffectiveAgents({} as never, cwd);
		assert.equal(agents.find((agent) => agent.name === "custom-reviewer")?.model, "openai/gpt-5-mini");
		assert.equal(findAgentsMissingModel(agents).some((agent) => agent.name === "custom-reviewer"), false);
	});

	it("materializes agentOverridesByProvider only for the parent session provider", () => {
		const cwd = makeProjectDir("provider-scope");
		writeJson(userSettingsPath(), {
			subagents: {
				agentOverridesByProvider: {
					anthropic: { reviewer: { model: "anthropic/claude-sonnet-4" } },
				},
			},
		});
		const pi = {} as never;

		const matching = collectEffectiveAgents(pi, cwd, "anthropic");
		assert.equal(reviewerModel(matching), "anthropic/claude-sonnet-4");
		assert.equal(findAgentsMissingModel(matching).some((agent) => agent.name === "reviewer"), false);

		const otherProvider = collectEffectiveAgents(pi, cwd, "openai");
		assert.equal(reviewerModel(otherProvider), undefined);
		assert.equal(findAgentsMissingModel(otherProvider).some((agent) => agent.name === "reviewer"), true);

		const providerless = collectEffectiveAgents(pi, cwd);
		assert.equal(reviewerModel(providerless), undefined);
		assert.equal(findAgentsMissingModel(providerless).some((agent) => agent.name === "reviewer"), true);
	});

	it("walks a name defined in two scopes once, with the project definition winning", () => {
		const cwd = makeProjectDir("dedupe");
		writeAgentFile(cwd, "user", "duplicate-reviewer", "user/model");
		writeAgentFile(cwd, "project", "duplicate-reviewer", "project/model");

		const agents = collectEffectiveAgents({} as never, cwd);
		const matches = agents.filter((agent) => agent.name === "duplicate-reviewer");
		assert.equal(matches.length, 1);
		assert.equal(matches[0]?.model, "project/model");
		assert.equal(matches[0]?.source, "project");
	});
});

describe("workflow child model assertion", () => {
	it("throws for an unconfigured agent with no launch model", () => {
		assert.throws(
			() => assertWorkflowChildModelConfigured(agentFixture("reviewer"), { agent: "reviewer", task: "Run" }, {}),
			(error: unknown) => error instanceof SubagentModelGateError && error.message === single,
		);
	});

	it("passes for a child model, a workflow default model, or a configured agent", () => {
		const unconfigured = agentFixture("reviewer");
		assert.doesNotThrow(() => assertWorkflowChildModelConfigured(unconfigured, { agent: "reviewer", task: "Run", model: "openai/gpt-5-mini" }, {}));
		assert.doesNotThrow(() => assertWorkflowChildModelConfigured(unconfigured, { agent: "reviewer", task: "Run" }, { model: "openai/gpt-5-mini" }));
		assert.doesNotThrow(() => assertWorkflowChildModelConfigured(agentFixture("reviewer", { model: "inherit" }), { agent: "reviewer", task: "Run" }, {}));
		assert.doesNotThrow(() => assertWorkflowChildModelConfigured(undefined, { agent: "reviewer", task: "Run" }, {}));
		assert.doesNotThrow(() => assertWorkflowChildModelConfigured(agentFixture("external", { source: "user", runner: { type: "external-cli", command: "pi" } }), { agent: "external", task: "Run" }, {}));
	});

	it("rejects an own empty or undefined child model that overwrites the workflow default", () => {
		const unconfigured = agentFixture("reviewer");
		for (const model of [undefined, "", "   "]) {
			assert.equal(resolveWorkflowChildModel({ agent: "reviewer", task: "Run", model }, { model: "openai/gpt-5-mini" }), model);
			assert.throws(
				() => assertWorkflowChildModelConfigured(unconfigured, { agent: "reviewer", task: "Run", model }, { model: "openai/gpt-5-mini" }),
				(error: unknown) => error instanceof SubagentModelGateError && error.message === single,
			);
		}
		assert.equal(resolveWorkflowChildModel({ agent: "reviewer", task: "Run" }, { model: "openai/gpt-5-mini" }), "openai/gpt-5-mini");
	});
});
