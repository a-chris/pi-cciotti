import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { andCostFromProvider, andTotalCostFromProvider, normalizeAdoptedUsage, sumResultsCost, sumResultsUsage } from "../../src/shared/utils.ts";
import type { SingleResult, Usage } from "../../src/shared/types.ts";

function resultWithUsage(usage: Usage): SingleResult {
	return {
		agent: "agent",
		task: "task",
		index: 0,
		exitCode: 0,
		messages: [],
		usage,
	};
}

describe("andCostFromProvider", () => {
	it("is true only when both sides are true", () => {
		assert.equal(andCostFromProvider(true, true), true);
	});

	it("makes one estimated source sticky across later sources", () => {
		assert.equal(andCostFromProvider(true, false), false);
		assert.equal(andCostFromProvider(false, true), false);
		assert.equal(andCostFromProvider(false, false), false);
		assert.equal(andCostFromProvider(false, undefined), false);
		assert.equal(andCostFromProvider(undefined, false), false);
	});

	it("treats an unobserved source as neutral", () => {
		assert.equal(andCostFromProvider(undefined, true), true);
		assert.equal(andCostFromProvider(true, undefined), true);
		assert.equal(andCostFromProvider(undefined, undefined), undefined);
	});
});

describe("andTotalCostFromProvider", () => {
	it("treats a projected summary without the field as an estimate", () => {
		assert.equal(andTotalCostFromProvider(undefined, {}), false);
		assert.equal(andTotalCostFromProvider(true, {}), false);
		assert.equal(andTotalCostFromProvider(undefined, { costFromProvider: true }), true);
	});

	it("keeps a prior estimate sticky and treats a missing summary as unobserved", () => {
		assert.equal(andTotalCostFromProvider(false, { costFromProvider: true }), false);
		assert.equal(andTotalCostFromProvider(true, undefined), true);
		assert.equal(andTotalCostFromProvider(undefined, undefined), undefined);
	});
});

describe("normalizeAdoptedUsage", () => {
	it("treats a non-empty persisted usage record without the flag as an estimate", () => {
		const legacy: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 };

		assert.deepEqual(normalizeAdoptedUsage(legacy), { ...legacy, costFromProvider: false });
		assert.equal(normalizeAdoptedUsage({ ...legacy, costFromProvider: true })?.costFromProvider, true);
		assert.equal(Object.prototype.hasOwnProperty.call(
			normalizeAdoptedUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 }) ?? {},
			"costFromProvider",
		), false);
	});

	it("keeps an adopted legacy estimate from being upgraded by a billed sibling", () => {
		const legacy = normalizeAdoptedUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 });
		assert.ok(legacy);
		const results = [
			resultWithUsage(legacy),
			resultWithUsage({ input: 20, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.03, turns: 2, costFromProvider: true }),
		];

		assert.deepEqual(sumResultsCost(results), { inputTokens: 30, outputTokens: 12, costUsd: 0.04 });
		assert.equal(sumResultsUsage(results).costFromProvider, false);
	});
});

describe("sumResultsUsage", () => {
	it("aggregates full child usage", () => {
		const total = sumResultsUsage([
			resultWithUsage({ input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: 0.01, turns: 1 }),
			resultWithUsage({ input: 20, output: 7, cacheRead: 3, cacheWrite: 4, cost: 0.03, turns: 2 }),
		]);

		assert.deepEqual(total, { input: 30, output: 12, cacheRead: 4, cacheWrite: 6, cost: 0.04, turns: 3 });
	});

	it("keeps the provider-billed bit when every result is billed", () => {
		const total = sumResultsUsage([
			resultWithUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1, costFromProvider: true }),
			resultWithUsage({ input: 20, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.03, turns: 2, costFromProvider: true }),
		]);

		assert.equal(total.costFromProvider, true);
	});

	it("marks the total estimated when one result was an estimate", () => {
		const total = sumResultsUsage([
			resultWithUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1, costFromProvider: true }),
			resultWithUsage({ input: 20, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.03, turns: 2, costFromProvider: false }),
		]);

		assert.equal(total.costFromProvider, false);
	});
});

describe("sumResultsCost", () => {
	it("aggregates input tokens, output tokens, and cost", () => {
		const total = sumResultsCost([
			resultWithUsage({ input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: 0.01, turns: 1 }),
			resultWithUsage({ input: 20, output: 7, cacheRead: 3, cacheWrite: 4, cost: 0.03, turns: 2 }),
		]);

		assert.deepEqual(total, { inputTokens: 30, outputTokens: 12, costUsd: 0.04 });
	});

	it("returns zero totals when all aggregated fields are zero", () => {
		assert.deepEqual(
			sumResultsCost([
				resultWithUsage({ input: 0, output: 0, cacheRead: 10, cacheWrite: 5, cost: 0, turns: 2 }),
			]),
			{ inputTokens: 0, outputTokens: 0, costUsd: 0 },
		);
	});

	it("includes attached nested subagent costs", () => {
		const parent = resultWithUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 });
		parent.children = [{
			id: "nested-run",
			parentRunId: "parent-run",
			parentStepIndex: 0,
			depth: 1,
			path: [{ runId: "parent-run", stepIndex: 0 }],
			state: "complete",
			totalCost: { inputTokens: 20, outputTokens: 7, costUsd: 0.03 },
		}];

		assert.deepEqual(sumResultsCost([parent]), { inputTokens: 30, outputTokens: 12, costUsd: 0.04 });
	});

	it("reports the total as provider-billed when the run and its nested child are", () => {
		const parent = resultWithUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1, costFromProvider: true });
		parent.children = [{
			id: "nested-run",
			parentRunId: "parent-run",
			parentStepIndex: 0,
			depth: 1,
			path: [{ runId: "parent-run", stepIndex: 0 }],
			state: "complete",
			totalCost: { inputTokens: 20, outputTokens: 7, costUsd: 0.03, costFromProvider: true },
		}];

		assert.deepEqual(sumResultsCost([parent]), { inputTokens: 30, outputTokens: 12, costUsd: 0.04, costFromProvider: true });
	});

	it("leaves the provider-billed field absent when a nested child was an estimate", () => {
		const parent = resultWithUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1, costFromProvider: true });
		parent.children = [{
			id: "nested-run",
			parentRunId: "parent-run",
			parentStepIndex: 0,
			depth: 1,
			path: [{ runId: "parent-run", stepIndex: 0 }],
			state: "complete",
			// Projected summaries emit only `true`, so an estimate omits the field.
			totalCost: { inputTokens: 20, outputTokens: 7, costUsd: 0.03 },
		}];

		assert.deepEqual(sumResultsCost([parent]), { inputTokens: 30, outputTokens: 12, costUsd: 0.04 });
	});
});
