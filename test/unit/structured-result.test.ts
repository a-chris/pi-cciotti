/**
 * The caller contract for facade tool results.
 *
 * Two invariants, both about what a programmatic caller (a codemode script, the
 * RPC, another extension) receives:
 *
 *   1. A result that reaches the tool boundary carries `structuredContent` that
 *      validates against the declared `outputSchema`.
 *   2. A logical failure stays an `isError` result, so `details` and
 *      `structuredContent` survive instead of being replaced by a thrown
 *      message.
 *
 * The projection must agree with the rest of the extension: `status` and
 * `success` are the same `ExecutionProjection` the parent's own evidence reads,
 * including `blocked`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { finalizeToolResult } from "../../src/extension/tool-result.ts";
import { structuredContentFromDetails, SUBAGENT_STRUCTURED_RESULT_SCHEMA } from "../../src/extension/structured-result.ts";
import { buildExecutionProjection } from "../../src/runs/shared/agent-contract.ts";
import type { Details, SingleResult } from "../../src/shared/types.ts";

type JsonSchemaNode = Record<string, unknown>;

function missingPackageName(error: unknown): string | undefined {
	const message = error instanceof Error ? error.message : String(error);
	return message.match(/Cannot find package ['"]([^'"]+)['"]/i)?.[1];
}

let CompileSchema: ((schema: unknown) => { Check(value: unknown): boolean; Errors(value: unknown): Iterable<{ message: string }> }) | undefined;
try {
	const compileModule = await import("typebox/compile") as { Compile: typeof CompileSchema };
	CompileSchema = compileModule.Compile;
} catch (error) {
	if (missingPackageName(error) !== "typebox") throw error;
}

function child(overrides: Partial<SingleResult> & { index: number; agent: string }): SingleResult {
	const result = {
		task: `task for ${overrides.agent}`,
		exitCode: 0,
		usage: {},
		...overrides,
	} as SingleResult;
	result.execution = buildExecutionProjection(result);
	return result;
}

function details(overrides: Partial<Details> = {}): Details {
	return {
		mode: "single",
		results: [],
		...overrides,
	} as Details;
}

function assertSchemaValid(value: unknown, label: string): void {
	if (!CompileSchema) return;
	const validator = CompileSchema(SUBAGENT_STRUCTURED_RESULT_SCHEMA);
	assert.ok(validator.Check(value), `${label}: ${[...validator.Errors(value)].map((error) => error.message).join("; ")}`);
}

function project(detailsValue: Details): JsonSchemaNode {
	const projected = structuredContentFromDetails(detailsValue);
	assert.ok(projected !== undefined, "facade details must project");
	return projected as JsonSchemaNode;
}

describe("structured tool results", () => {
	it("projects a completed single-child run", () => {
		const projected = project(details({
			mode: "single",
			runId: "run-1",
			results: [child({
				index: 0,
				agent: "scout",
				sessionFile: "/tmp/session.jsonl",
				savedOutputPath: "/tmp/out.md",
				artifactPaths: { inputPath: "i", outputPath: "o", jsonlPath: "j", transcriptPath: "t", metadataPath: "m" },
			})],
		}));

		assert.equal(projected.mode, "single");
		assert.equal(projected.runId, "run-1");
		const results = projected.results as JsonSchemaNode[];
		assert.equal(results.length, 1);
		assert.deepEqual(results[0], {
			index: 0,
			agent: "scout",
			status: "completed",
			success: true,
			exitCode: 0,
			sessionFile: "/tmp/session.jsonl",
			savedOutputPath: "/tmp/out.md",
			artifactOutputPath: "o",
		});
		assertSchemaValid(projected, "completed run");
	});

	it("reports every terminal status the parent's evidence reports", () => {
		const cases: Array<{ label: string; result: SingleResult; status: string }> = [
			{ label: "completed", result: child({ index: 0, agent: "a", exitCode: 0 }), status: "completed" },
			{ label: "failed", result: child({ index: 1, agent: "b", exitCode: 1 }), status: "failed" },
			{ label: "stopped", result: child({ index: 2, agent: "c", stopped: true }), status: "stopped" },
			{ label: "paused", result: child({ index: 3, agent: "d", interrupted: true }), status: "paused" },
			{ label: "detached", result: child({ index: 4, agent: "e", detached: true }), status: "detached" },
			{ label: "blocked", result: child({ index: 5, agent: "f", finalOutput: "BLOCKED: missing credentials" }), status: "blocked" },
		];
		const projected = project(details({ results: cases.map((entry) => entry.result) }));
		const results = projected.results as JsonSchemaNode[];
		for (const [position, entry] of cases.entries()) {
			assert.equal(results[position]?.status, entry.status, `${entry.label} status`);
		}
		assertSchemaValid(projected, "all terminal statuses");
	});

	it("keeps the blocked reason as its own field", () => {
		const projected = project(details({
			results: [child({ index: 0, agent: "worker", finalOutput: "BLOCKED: needs a decision", blocked: "needs a decision" })],
		}));
		const [result] = projected.results as JsonSchemaNode[];
		assert.equal(result?.status, "blocked");
		assert.equal(result?.success, false);
		assert.equal(result?.blocked, "needs a decision");
		assert.equal(result?.error, "Blocked: needs a decision");
		assertSchemaValid(projected, "blocked reason");
	});

	it("projects a background launch and an elapsed wait", () => {
		const launched = project(details({ mode: "single", runId: "run-2", asyncId: "async-2", background: true }));
		assert.equal(launched.background, true);
		assert.equal(launched.asyncId, "async-2");
		assertSchemaValid(launched, "background launch");

		const waited = project(details({
			mode: "management",
			completions: [{ runId: "run-3", agent: "reviewer", state: "completed", success: true, archivePath: "/tmp/archive" }],
			wait: { reason: "window_elapsed", timedOut: true, activeRunIds: ["run-4"], activeProviderItems: [{ provider: "p", id: "i" }] },
		}));
		assert.deepEqual(waited.wait, { timedOut: true, activeRunIds: ["run-4"] });
		assert.deepEqual(waited.completions, [{ runId: "run-3", agent: "reviewer", state: "completed", success: true, archivePath: "/tmp/archive" }]);
		assert.equal(waited.timedOut, undefined);
		assertSchemaValid(waited, "elapsed wait");
	});

	it("projects a workflow run with per-child keys", () => {
		const projected = project(details({
			mode: "workflow",
			workflowReceiptPath: "/tmp/receipt.json",
			results: [child({ index: 0, agent: "worker", workflowKey: "phase-a" })],
		}));
		assert.equal(projected.mode, "workflow");
		assert.equal((projected.results as JsonSchemaNode[])[0]?.workflowKey, "phase-a");
		assert.equal(projected.workflowReceiptPath, undefined, "details-only fields stay in details");
		assertSchemaValid(projected, "workflow run");
	});

	it("survives a JSON round trip unchanged", () => {
		const projected = project(details({
			mode: "single",
			runId: "run-5",
			results: [child({ index: 0, agent: "scout" }), child({ index: 1, agent: "worker", exitCode: 2, error: "boom" })],
		}));
		assert.deepEqual(JSON.parse(JSON.stringify(projected)), projected);
	});

	it("does not project details that are not a facade result", () => {
		assert.equal(structuredContentFromDetails(undefined), undefined);
		assert.equal(structuredContentFromDetails({}), undefined);
		assert.equal(structuredContentFromDetails({ mode: "single" }), undefined, "a mode without a results array is not ours");
		assert.equal(structuredContentFromDetails({ mode: "internal", results: [] }), undefined);
	});

	it("keeps details and structured content on a failed result instead of throwing", () => {
		const failure = details({
			mode: "management",
			results: [child({ index: 0, agent: "worker", exitCode: 1, error: "child crashed" })],
		});
		const result = finalizeToolResult({
			content: [{ type: "text" as const, text: "child crashed" }],
			details: failure,
			isError: true,
		});

		assert.equal(result.isError, true, "the failure must stay an error result");
		assert.equal(result.details, failure, "details must survive for the renderers");
		assert.ok(result.structuredContent, "a failure must still carry data");
		const [projected] = (result.structuredContent as JsonSchemaNode).results as JsonSchemaNode[];
		assert.equal(projected?.status, "failed");
		assert.equal(projected?.error, "child crashed");
		assertSchemaValid(result.structuredContent, "failed result");
	});

	it("attaches structured content to a successful result and leaves foreign results alone", () => {
		const success = finalizeToolResult({
			content: [{ type: "text" as const, text: "done" }],
			details: details({ runId: "run-6", results: [child({ index: 0, agent: "worker" })] }),
		});
		assert.equal(success.isError, undefined);
		assert.equal((success.structuredContent as JsonSchemaNode).runId, "run-6");

		const foreign = finalizeToolResult({
			content: [{ type: "text" as const, text: "internal" }],
			details: { something: "else" },
			isError: true,
		});
		assert.equal(foreign.structuredContent, undefined);
		assert.equal(foreign.isError, true, "a foreign failure still returns as an error result");
		assert.deepEqual(foreign.details, { something: "else" });
	});

	it("keeps an already attached structured content untouched", () => {
		const attached = { mode: "single" as const, results: [] };
		const result = finalizeToolResult({
			content: [],
			details: details({ results: [child({ index: 0, agent: "worker" })] }),
			structuredContent: attached,
		});
		assert.equal(result.structuredContent, attached);
	});
});
