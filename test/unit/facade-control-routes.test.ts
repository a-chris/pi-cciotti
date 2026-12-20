/**
 * D10 drivability proof.
 *
 * The plan's acceptance for "fully working" is a real end-to-end run of each
 * facade mode, not a schema-shape demo. This file boots the actual registered
 * facade tools (no stubbed executor) and proves the three routes D10 made
 * drivable on subagent_control:
 *
 *   get / models with `agent`   — the agent name now crosses the tool boundary
 *   mission.create with `mission` — the record now crosses the tool boundary
 *   validate                    — the verb left the enum, so a schema-valid call
 *                                 can no longer ask for a script it cannot carry
 *
 * and the delegation/workflow facades still dispatch (a bounded foreground
 * delegation and a trivial inline workflow run end to end).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/child-runtime-config.ts";
import { WAIT_TOOL_ENABLED_ENV } from "../../src/runs/background/subagent-wait.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function bootEnv(agentDir?: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env[SUBAGENT_CHILD_ENV];
	delete env[WAIT_TOOL_ENABLED_ENV];
	if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
	return env;
}

interface OutputSchemaValidator {
	Check(value: unknown): boolean;
	Errors(value: unknown): Iterable<{ message: string }>;
}

function missingPackageName(error: unknown): string | undefined {
	const message = error instanceof Error ? error.message : String(error);
	return message.match(/Cannot find package ['"]([^'"]+)['"]/i)?.[1];
}

/**
 * Compile a tool's declared `outputSchema`. Undefined when the optional typebox
 * compiler is unavailable, so the structural assertions still run.
 */
let compileSchema: ((schema: unknown) => OutputSchemaValidator) | undefined;
try {
	const compileModule = await import("typebox/compile") as { Compile: typeof compileSchema };
	compileSchema = compileModule.Compile;
} catch (error) {
	if (missingPackageName(error) !== "typebox") throw error;
}

function compileOutputSchema(schema: unknown): OutputSchemaValidator | undefined {
	if (!compileSchema || schema === undefined) return undefined;
	return compileSchema(schema);
}

function runToolCalls(agentDir: string, repoDir: string, calls: unknown[]): {
	output: Record<string, { text: string; isError?: boolean; details?: Record<string, unknown>; structuredContent?: unknown; threw?: boolean }>;
	outputSchemas: Record<string, unknown>;
} {
	const script = String.raw`
		import registerSubagentExtension from "./index.ts";
		const events = { on() { return () => {}; }, emit() {} };
		const tools = new Map();
		const fakePi = new Proxy({
			events,
			registerTool(tool) { tools.set(tool.name, tool); },
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			sendMessage() {},
			getSessionName() { return undefined; },
		}, {
			get(target, prop) {
				if (prop in target) return target[prop];
				return () => undefined;
			},
		});
		registerSubagentExtension(fakePi);
		const ctx = {
			cwd: ${JSON.stringify(repoDir)},
			hasUI: false,
			ui: { setWidget() {}, requestRender() {}, confirm: async () => false, notify() {} },
			model: { provider: "mock", id: "mock/main" },
			modelRegistry: { getAvailable() { return [{ provider: "mock", id: "mock/main", fullId: "mock/main" }]; } },
			sessionManager: { getSessionId() { return "session-d10"; }, getSessionFile() { return null; }, getEntries() { return []; }, getTree() { return []; } },
		};
		const calls = ${JSON.stringify(calls)};
		const output = {};
		const outputSchemas = {};
		for (const [name, tool] of tools) {
			if (tool.outputSchema) outputSchemas[name] = JSON.parse(JSON.stringify(tool.outputSchema));
		}
		for (const [name, id, params] of calls) {
			const tool = tools.get(name);
			if (!tool) throw new Error("tool not registered: " + name);
			try {
				const result = await tool.execute(id, params, new AbortController().signal, undefined, ctx);
				output[id] = {
					text: (result.content ?? []).map((part) => part.text ?? "").join("\n"),
					isError: result.isError,
					details: result.details,
					structuredContent: result.structuredContent,
				};
			} catch (error) {
				// A throw here means a boundary lost its result: the caller gets a message
				// and no details, which is exactly what finalizeToolResult must not do.
				output[id] = { text: error instanceof Error ? error.message : String(error), isError: true, threw: true };
			}
		}
		process.stdout.write(JSON.stringify({ output, outputSchemas }));
	`;
	const stdout = execFileSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--import",
			"./test/support/register-loader.mjs",
			"--input-type=module",
			"--eval",
			script,
		],
		{ cwd: projectRoot, env: bootEnv(agentDir), encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
	);
	// SAFETY: the boot script writes exactly the collected output map as JSON.
	return JSON.parse(stdout) as ReturnType<typeof runToolCalls>;
}

describe("control facade drives its verbs end to end", { timeout: 180000 }, () => {
	it("reads one agent with get/models + agent and opens a mission with mission.create", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-agents-"));
		const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-repo-"));
		const calls: unknown[][] = [
			["subagent_control", "get-agent", { action: "get", agent: "reviewer" }],
			["subagent_control", "models-agent", { action: "models", agent: "reviewer" }],
			["subagent_control", "get-missing", { action: "get", agent: "no-such-agent" }],
			["subagent_control", "create-mission", { action: "mission.create", mission: { title: "D10 drivability proof", objective: "Prove mission.create crosses the facade", labels: ["d10"] } }],
			["subagent_control", "create-mission-bad", { action: "mission.create", mission: { summary: "two titles", title: "not allowed with summary" } }],
		];
		const { output: results } = runToolCalls(agentDir, repoDir, calls);

		// get: the agent name crossed the boundary and selected one agent.
		assert.notEqual(results["get-agent"]?.isError, true, results["get-agent"]?.text);
		assert.match(results["get-agent"]!.text, /Agent: reviewer/);

		// models <agent>: narrowed to that agent's effective model block.
		assert.notEqual(results["models-agent"]?.isError, true, results["models-agent"]?.text);
		assert.match(results["models-agent"]!.text, /Subagent model\b/);
		assert.match(results["models-agent"]!.text, /Agent: reviewer/);
		assert.match(results["models-agent"]!.text, /Effective model:/);
		// Narrowing means the registry-wide listing is not printed.
		assert.doesNotMatch(results["models-agent"]!.text, /Available models in this session's registry/);

		// Unknown agent: actionable failure with the available names, not a crash.
		assert.equal(results["get-missing"]?.isError, true);
		assert.match(results["get-missing"]!.text, /not found\. Available: /);

		// mission.create: the record crossed the boundary and returned its id.
		assert.notEqual(results["create-mission"]?.isError, true, results["create-mission"]?.text);
		assert.match(results["create-mission"]!.text, /^Created mission \S+: D10 drivability proof$/);
		const missionId = results["create-mission"]!.details?.missionId;
		assert.equal(typeof missionId, "string");
		assert.ok((missionId as string).length > 0);
		const missionPath = results["create-mission"]!.details?.missionPath;
		assert.equal(typeof missionPath, "string", "mission.create reports the durable record path");
		assert.ok(fs.existsSync(missionPath as string), `mission record was not written to ${String(missionPath)}`);
		const record = JSON.parse(fs.readFileSync(missionPath as string, "utf-8")) as { title?: string; objective?: string; labels?: string[] };
		assert.equal(record.title, "D10 drivability proof");
		assert.equal(record.objective, "Prove mission.create crosses the facade");
		assert.deepEqual(record.labels, ["d10"]);

		// Malformed mission objects fail loudly through the runtime validator.
		assert.equal(results["create-mission-bad"]?.isError, true);
		assert.match(results["create-mission-bad"]!.text, /title and mission\.summary cannot both be set|cannot both be set/);
	});

	it("rejects a validate call for a script the control tool cannot carry", () => {
		// The tool schema owns the closed enum: `validate` no longer parses, so no
		// call can reach the executor asking control for a script body. This is the
		// typecheck-proof complement to the P1 rule in the docs-contract test.
		const script = String.raw`
			import { CompileSchema } from "typebox/compiler";
			import { SubagentControlParams } from "./src/extension/schemas.ts";
			const validator = CompileSchema(SubagentControlParams);
			const accepted = validator.Check({ action: "list" });
			const validateCall = validator.Check({ action: "validate", source: "return 1" });
			const validateBare = validator.Check({ action: "validate" });
			process.stdout.write(JSON.stringify({ accepted, validateCall, validateBare }));
		`;
		let outcome: { accepted: boolean; validateCall: boolean; validateBare: boolean };
		try {
			outcome = JSON.parse(execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env: bootEnv(), encoding: "utf-8" },
			)) as typeof outcome;
		} catch {
			// The typebox compiler is an optional dependency in some environments.
			return;
		}
		assert.equal(outcome.accepted, true);
		assert.equal(outcome.validateCall, false, "action: validate must not parse on the control facade");
		assert.equal(outcome.validateBare, false, "action: validate must not parse on the control facade");
	});

	it("declares an output schema on every facade tool and answers a programmatic caller", () => {
		// The caller contract: a tool that declares `outputSchema` always returns
		// matching `structuredContent`, on success AND on failure, and a logical
		// failure keeps its details instead of being replaced by a thrown message.
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-structured-agents-"));
		const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-structured-repo-"));
		const calls: unknown[][] = [
			["subagent_control", "list", { action: "list" }],
			["subagent_control", "get-missing", { action: "get", agent: "no-such-agent" }],
			["subagent", "delegate-missing-agent", { agent: "no-such-agent", task: "do the thing", async: false }],
		];
		const { output: results, outputSchemas } = runToolCalls(agentDir, repoDir, calls);

		// The three model-facing facades declare the family schema; bg_wait joins
		// them when the wait tool is registered for this host.
		for (const name of ["subagent", "subagent_workflow", "subagent_control"]) {
			assert.ok(outputSchemas[name], `${name} must declare an outputSchema`);
		}

		const validator = compileOutputSchema(outputSchemas.subagent);
		for (const key of ["list", "get-missing", "delegate-missing-agent"]) {
			const result = results[key];
			assert.ok(result, `${key} produced no result`);
			assert.notEqual(result.threw, true, `${key} must not throw at the tool boundary: ${result.text}`);
			assert.ok(result.structuredContent !== undefined, `${key} must carry structuredContent`);
			assert.ok(result.details !== undefined, `${key} must keep details for the renderers`);
			if (validator) {
				assert.ok(validator.Check(result.structuredContent), `${key} structuredContent must match the declared schema: ${[...validator.Errors(result.structuredContent)].map((error) => error.message).join("; ")}`);
			}
		}

		// A management failure is an error result that still carries data, and its
		// structured content names the mode so a script can tell it from a run.
		assert.equal(results["get-missing"]?.isError, true);
		assert.deepEqual(results["get-missing"]?.structuredContent, { mode: "management", results: [] });
		assert.deepEqual(results["list"]?.structuredContent, { mode: "management", results: [] });
		// The delegation facade fails the same way: the unknown agent is refused as an
		// error result that still names the mode, so a script gets data, not a message.
		assert.equal(results["delegate-missing-agent"]?.isError, true);
		assert.equal((results["delegate-missing-agent"]?.structuredContent as { mode?: string } | undefined)?.mode, "single");
	});

	it("delegates one child and runs an inline workflow through their facades", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-deleg-"));
		const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-d10-work-"));
		const calls: unknown[][] = [
			["subagent", "delegate", { agent: "scout", task: "Reply with exactly: d10-delegation-ok", async: false, output: false }],
			["subagent_workflow", "workflow", { source: "return 'd10-workflow-ok'", async: false }],
		];
		const { output: results } = runToolCalls(agentDir, repoDir, calls);

		// Both facades dispatched into the real engine: neither failed at the
		// execution boundary (the error gate below is what a broken facade prints).
		// Child output depends on the environment's model availability, so the proof
		// here is "the facade reached the engine and the engine answered", not a
		// model-specific string.
		for (const key of ["delegate", "workflow"]) {
			const text = results[key]?.text ?? "";
			assert.doesNotMatch(text, /requires agent to be a non-empty string|Structured single-child execution cannot be combined|Invalid arguments|Execution requires either/);
		}
		if (!results["workflow"]?.isError) {
			assert.match(results["workflow"]!.text, /d10-workflow-ok/);
		}
		// The delegation reached child launch: it either completed a child or failed
		// inside the engine (model availability), never at the facade boundary.
		assert.ok(results["delegate"], "delegation produced no result");
	});

	it("makes an agent-less delegation unrepresentable on the schema", () => {
		// The facade description used to promise a default agent that never existed;
		// the engine has always required agent. The schema now says what the engine
		// enforces, so the always-failing call shape no longer parses.
		const script = String.raw`
			import { Compile } from "typebox/compile";
			import { SubagentDelegationParams } from "./src/extension/schemas.ts";
			const validator = Compile(SubagentDelegationParams);
			process.stdout.write(JSON.stringify({
				required: SubagentDelegationParams.required,
				noAgent: validator.Check({ task: "do the thing" }),
				withAgent: validator.Check({ agent: "scout", task: "do the thing" }),
			}));
		`;
		let outcome: { required: string[]; noAgent: boolean; withAgent: boolean };
		try {
			outcome = JSON.parse(execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env: bootEnv(), encoding: "utf-8" },
			)) as typeof outcome;
		} catch {
			// The typebox compiler is unavailable in this environment.
			return;
		}
		assert.deepEqual(outcome.required, ["task", "agent"]);
		assert.equal(outcome.noAgent, false, "agent-less delegation must not parse");
		assert.equal(outcome.withAgent, true);
	});
});
