/**
 * A reply the provider cut at the model's output limit must fail the run.
 *
 * The mock child session emits a `length`-stopped assistant message, which is
 * exactly what pi-ai produces for `finish_reason: "length"`, so this exercises
 * the real settlement code without a provider.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	tempDir, available, mockPi, runSync, getFinalOutput, mockAssistantMessage, installSingleExecutionHooks,
} from "../support/single-execution-fixture.ts";
import { makeAgentConfigs } from "../support/helpers.ts";
import { TRUNCATED_REPLY_ERROR } from "../../src/shared/truncated-reply.ts";

describe("truncated reply settlement", { skip: !available ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("fails a foreground run whose final reply hit the output limit", async () => {
		mockPi.onCall({ jsonl: [mockAssistantMessage("Half a report, then the limit.", "length")] });
		const result = await runSync(tempDir, makeAgentConfigs(["echo"]), "echo", "Write the report", {});

		assert.equal(result.exitCode, 1);
		assert.equal(result.error, TRUNCATED_REPLY_ERROR);
		assert.match(getFinalOutput(result.messages), /Half a report/, "the partial reply stays inspectable");
	});

	it("still succeeds when the same child stops normally", async () => {
		mockPi.onCall({ jsonl: [mockAssistantMessage("A complete report.")] });
		const result = await runSync(tempDir, makeAgentConfigs(["echo"]), "echo", "Write the report", {});

		assert.equal(result.exitCode, 0, result.error);
		assert.equal(result.error, undefined);
	});
});
