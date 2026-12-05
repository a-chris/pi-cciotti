/**
 * The detached runner must apply the same truncation rule as the foreground
 * settlement: a reply its provider cut at the model's output limit is a
 * fragment, not a result. The mock child emits a `length`-stopped assistant
 * message, which is what pi-ai produces for `finish_reason: "length"`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	available, isAsyncAvailable, executeAsyncSingle, mockAssistantMessage, mockPi, tempDir,
	readAsyncPayload, installAsyncExecutionHooks,
} from "../support/async-execution-fixture.ts";
import { makeAgent } from "../support/helpers.ts";
import { TRUNCATED_REPLY_ERROR } from "../../src/shared/truncated-reply.ts";

describe("truncated reply settlement (detached runner)", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("fails a background run whose final reply hit the output limit", { skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		mockPi.onCall({ jsonl: [mockAssistantMessage("Half a report, then the limit.", "length")] });
		const id = `async-truncated-reply-${Date.now().toString(36)}`;
		const launch = executeAsyncSingle(id, {
			agent: "worker",
			task: "Write the report",
			agentConfig: makeAgent("worker", { completionGuard: false }),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-truncated-reply" },
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
			acceptance: false,
		});
		assert.equal(launch.isError, undefined, launch.content[0]?.text ?? "launch failed");

		const payload = await readAsyncPayload(id);
		assert.equal(payload.success, false);
		assert.equal(payload.results[0]?.error, TRUNCATED_REPLY_ERROR);
		assert.match(payload.results[0]?.output ?? "", /Half a report/, "the partial reply stays inspectable");
	});
});
