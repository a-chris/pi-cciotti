import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { TRUNCATED_REPLY_ERROR, truncatedReplyError } from "../../src/shared/truncated-reply.ts";

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };

function messages(...entries: unknown[]): Message[] {
	return entries as Message[];
}

function assistant(stopReason: string, text = "Partial answer"): Message {
	return { role: "assistant", content: [{ type: "text", text }], stopReason, usage } as unknown as Message;
}

describe("truncatedReplyError", () => {
	it("fails a run whose last assistant turn stopped at the output limit", () => {
		assert.equal(truncatedReplyError(messages(assistant("length"))), TRUNCATED_REPLY_ERROR);
	});

	it("leaves ordinary stops, other stop reasons, and empty transcripts alone", () => {
		assert.equal(truncatedReplyError(messages(assistant("stop"))), undefined);
		assert.equal(truncatedReplyError(messages(assistant("toolUse"))), undefined);
		assert.equal(truncatedReplyError(messages(assistant("aborted"))), undefined);
		assert.equal(truncatedReplyError(messages({ role: "user", content: "do the work" })), undefined);
		assert.equal(truncatedReplyError([]), undefined);
		assert.equal(truncatedReplyError(undefined), undefined);
	});

	it("judges the last assistant turn, not an earlier truncated one", () => {
		assert.equal(truncatedReplyError(messages(assistant("length"), { role: "user", content: "continue" }, assistant("stop"))), undefined);
		assert.equal(truncatedReplyError(messages(assistant("stop"), assistant("length"))), TRUNCATED_REPLY_ERROR);
	});

	it("keeps a run that already captured validated structured output", () => {
		assert.equal(truncatedReplyError(messages(assistant("length")), { structuredOutputCaptured: true }), undefined);
	});

	it("leaves a truncated turn that carried no text to the existing diagnostics", () => {
		assert.equal(truncatedReplyError(messages(assistant("length", ""))), undefined);
		assert.equal(truncatedReplyError(messages(assistant("length", "   "))), undefined);
	});
});

describe("truncated reply settlement parity", () => {
	// Two settlement paths decide success from a transcript. If only one learns
	// the rule, the same child passes in the foreground and fails detached (or
	// the reverse), so pin both consumers rather than trusting review.
	for (const [label, source] of [
		["foreground execution", "../../src/runs/foreground/execution.ts"],
		["detached runner", "../../src/runs/background/subagent-runner.ts"],
	] as const) {
		it(`applies the rule in ${label}`, () => {
			const text = readFileSync(new URL(source, import.meta.url), "utf8");
			assert.match(text, /truncatedReplyError\(/, `${label} must call truncatedReplyError so both settlement paths agree`);
		});
	}
});
