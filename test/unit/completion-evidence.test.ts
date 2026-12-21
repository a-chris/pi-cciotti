import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import {
	hasTranscriptMutationEvidence,
	planCompletionEvidence,
	projectSettlementDiagnostic,
} from "../../src/runs/shared/completion-evidence.ts";

const evidence = {
	source: "tracked-files" as const,
	trackedOnly: true as const,
	changedFiles: ["input.md"],
	attemptedMutation: true,
};

describe("planCompletionEvidence", () => {
	it("reports observed mutation with tracked evidence, and no failure outcome", () => {
		const plan = planCompletionEvidence({
			mutationCapable: true,
			mutationAttemptObserved: true,
			mutationEvidence: evidence,
		});

		assert.equal(plan.mutationExpected, true);
		assert.equal(plan.mutationAttempted, true);
		assert.deepEqual(plan.fileMutation, {
			status: "observed",
			expected: true,
			attempted: true,
			evidence,
		});
	});

	it("reports not-applicable when no mutation attempt was observed, even for a mutation-capable agent", () => {
		const plan = planCompletionEvidence({
			mutationCapable: true,
			mutationAttemptObserved: false,
			mutationEvidence: {
				source: "tracked-files",
				trackedOnly: true,
				changedFiles: [],
				attemptedMutation: false,
			},
		});

		assert.equal(plan.mutationExpected, true);
		assert.equal(plan.mutationAttempted, false);
		assert.deepEqual(plan.fileMutation, {
			status: "not-applicable",
			expected: true,
			attempted: false,
			evidence: {
				source: "tracked-files",
				trackedOnly: true,
				changedFiles: [],
				attemptedMutation: false,
			},
		});
	});

	it("carries the tool-availability message on the effect without changing its status", () => {
		const plan = planCompletionEvidence({
			mutationCapable: true,
			mutationAttemptObserved: false,
			message: "tool unavailable",
		});
		assert.deepEqual(plan.fileMutation, {
			status: "not-applicable",
			expected: true,
			attempted: false,
			message: "tool unavailable",
		});
	});

	it("reports expected from mutation-capability without carrying evidence when none was collected", () => {
		const readOnly = planCompletionEvidence({
			mutationCapable: false,
			mutationAttemptObserved: false,
		});
		assert.equal(readOnly.mutationExpected, false);
		assert.deepEqual(readOnly.fileMutation, {
			status: "not-applicable",
			expected: false,
			attempted: false,
		});

		const capable = planCompletionEvidence({
			mutationCapable: true,
			mutationAttemptObserved: true,
		});
		assert.deepEqual(capable.fileMutation, {
			status: "observed",
			expected: true,
			attempted: true,
		});
	});
});

describe("hasTranscriptMutationEvidence", () => {
	function assistant(content: unknown[]): Message {
		return { role: "assistant", content } as unknown as Message;
	}

	it("detects a pi-checkpoint commit pair as a mutation", () => {
		const changed = { role: "custom", customType: "pi-checkpoint", data: { beforeCommit: "a1", afterCommit: "b2" } } as unknown as Message;
		const unchanged = { role: "custom", customType: "pi-checkpoint", data: { beforeCommit: "a1", afterCommit: "a1" } } as unknown as Message;
		assert.equal(hasTranscriptMutationEvidence([changed]), true);
		assert.equal(hasTranscriptMutationEvidence([unchanged]), false);
	});

	it("detects Cursor thinking-trace edits and mutating tool calls, but not read-only calls", () => {
		assert.equal(hasTranscriptMutationEvidence([assistant([{ type: "thinking", thinking: "Cursor edit: src/a.ts" }])]), true);
		assert.equal(hasTranscriptMutationEvidence([assistant([{ type: "toolCall", name: "edit", arguments: { path: "a.ts" } }])]), true);
		assert.equal(hasTranscriptMutationEvidence([assistant([{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }])]), false);
		assert.equal(hasTranscriptMutationEvidence([assistant([{ type: "text", text: "Implemented." }])]), false);
	});
});

describe("projectSettlementDiagnostic", () => {
	it("emits explicit missing-output and mutation evidence on terminal failure", () => {
		const plan = planCompletionEvidence({
			mutationCapable: true,
			mutationAttemptObserved: false,
		});
		assert.deepEqual(projectSettlementDiagnostic(plan, {
			terminalFailed: true,
			finalTextPresent: false,
			mutationObserved: false,
			requiredOutput: { kind: "file-only", path: "/tmp/report.md", missing: true },
			afterCompactionSettlement: false,
		}), {
			finalTextPresent: false,
			mutation: { expected: true, attempted: false, observed: false },
			requiredOutput: { kind: "file-only", path: "/tmp/report.md", missing: true },
			afterCompactionSettlement: false,
		});
	});

	it("omits diagnostics for accepted completion", () => {
		const plan = planCompletionEvidence({
			mutationCapable: false,
			mutationAttemptObserved: false,
		});
		assert.equal(projectSettlementDiagnostic(plan, {
			terminalFailed: false,
			finalTextPresent: true,
			mutationObserved: false,
		}), undefined);
	});
});
