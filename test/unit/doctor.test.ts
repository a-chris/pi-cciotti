import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildDoctorReport } from "../../src/extension/doctor.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";
import type { SubagentState } from "../../src/shared/types.ts";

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

function makeState(cwd: string): SubagentState {
	return {
		baseCwd: cwd,
		currentSessionId: "session-current",
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

describe("buildDoctorReport", () => {

	it("reports the effective source when the run fan-out environment value is invalid", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-fanout-source-"));
		const previous = process.env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN;
		try {
			process.env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN = "invalid";
			const report = buildDoctorReport({
				cwd: root,
				config: { maxSubagentSpawnsPerRun: 12 },
				state: makeState(root),
				deps: {
					isAsyncAvailable: () => true,
					discoverAgentsAll: () => ({ builtin: [], package: [], user: [], project: [], userDir: root, projectDir: root, userSettingsPath: path.join(root, "user.json"), projectSettingsPath: path.join(root, "project.json") }),
					discoverAvailableSkills: () => [],
				},
			});
			assert.match(report, /Run fan-out budget\n- configured limit: 12 \(config\)/);
		} finally {
			if (previous === undefined) delete process.env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN;
			else process.env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps reporting when a directory or discovery check fails", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-failure-"));
		try {
			const asyncPath = path.join(root, "async-file");
			fs.writeFileSync(asyncPath, "not a directory");
			const report = buildDoctorReport({
				cwd: root,
				config: {},
				state: makeState(root),
				paths: {
					tempRootDir: root,
					asyncDir: asyncPath,
					resultsDir: path.join(root, "missing-results"),
					chainRunsDir: path.join(root, "missing-chains"),
				},
				deps: {
					isAsyncAvailable: () => false,
					discoverAgentsAll: () => {
						throw new Error("discovery exploded");
					},
					discoverAvailableSkills: () => [],
				},
			});

			assert.match(report, /- async support: unavailable/);
			assert.match(report, /- async runs: failed .*Error: not a directory:/);
			assert.match(report, /- results: missing /);
			assert.match(report, /- agents: failed — Error: discovery exploded/);
			assert.match(report, /- skills: total 0 \(none\)/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports configured and missing runnable agents in the model setup section", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-model-setup-"));
		try {
			const report = buildDoctorReport({
				cwd: root,
				config: {},
				state: makeState(root),
				deps: {
					isAsyncAvailable: () => true,
					discoverAvailableSkills: () => [],
					discoverAgentsAll: () => ({
						builtin: [agentFixture("worker"), agentFixture("scout", { model: "inherit" }), agentFixture("cli", { runner: { type: "external-cli", command: "pi" } })],
						package: [],
						user: [agentFixture("reviewer", { source: "user" }), agentFixture("disabled-agent", { source: "user", disabled: true })],
						project: [agentFixture("worker", { source: "project", model: "openai/gpt-5-mini" })],
						userDir: root,
						projectDir: root,
						userSettingsPath: path.join(root, "user.json"),
						projectSettingsPath: path.join(root, "project.json"),
					}),
				},
			});

			assert.match(report, /Model setup\n- models configured: 2 of 3 runnable agents\n- reviewer \(user\): no model configured — run \/subagents-onboarding or set agentOverrides\.reviewer\.model \("inherit" pins the parent session model\)/);
			assert.doesNotMatch(report, /disabled-agent|cli \(builtin\)/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("passes the preferred model provider to the shared discovery call", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-model-provider-"));
		try {
			let calls = 0;
			let seenProvider: string | undefined;
			const report = buildDoctorReport({
				cwd: root,
				config: {},
				state: makeState(root),
				preferredModelProvider: "prov1",
				deps: {
					isAsyncAvailable: () => true,
					discoverAvailableSkills: () => [],
					discoverAgentsAll: (_cwd, preferredModelProvider) => {
						calls += 1;
						seenProvider = preferredModelProvider;
						return {
							builtin: [agentFixture("scout", { model: "inherit" })],
							package: [],
							user: [],
							project: [],
							userDir: root,
							projectDir: root,
							userSettingsPath: path.join(root, "user.json"),
							projectSettingsPath: path.join(root, "project.json"),
						};
					},
				},
			});

			assert.equal(calls, 1);
			assert.equal(seenProvider, "prov1");
			assert.match(report, /Model setup\n- models configured: 1 of 1 runnable agents/);
			assert.doesNotMatch(report, /no model configured — run/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
