import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const readProjectFile = (file: string): string => readFileSync(join(process.cwd(), file), "utf-8");

describe("pi-cciotti delegation policy guidance", () => {
	it("keeps delegation operator-authorized and cost-bounded", () => {
		const skill = readProjectFile("skills/pi-cciotti/SKILL.md");
		const prompting = readProjectFile("skills/pi-cciotti/references/prompting-and-roles.md");
		const recipes = readProjectFile("skills/pi-cciotti/references/constraints-and-recipes.md");
		const guidance = [skill, prompting, recipes].join("\n");

		// The skill intro must not restate a harder gate than the session guideline:
		// it names the parent as orchestrator/brain and defers the threshold to the
		// delegationLevel guideline, which is the single level-owned authority.
		assert.match(skill, /parent is the orchestrator.*brain of the session/is);
		assert.match(skill, /delegates bounded execution to subagents as the session's\s+`delegationLevel` guideline directs/is);
		assert.match(skill, /do not re-derive a stricter gate from task size,\s+complexity, risk, tool-call count, recipe fit/is);
		assert.doesNotMatch(skill, /parent works directly by default/i);
		assert.doesNotMatch(skill, /invoke subagents only when the operator\s+requested delegation/i);
		assert.match(skill, /smallest bounded shape.*earns its token and\s+elapsed-time overhead/is);
		assert.match(prompting, /all launch guidance.*assumes delegation was requested by the operator/is);
		assert.match(recipes, /recipes select a shape; they do not authorize delegation/i);

		assert.doesNotMatch(guidance, /not the routine primary doer/i);
		assert.doesNotMatch(guidance, /delegate[^\n]*(?:most|all) non-trivial requests/i);
		assert.doesNotMatch(guidance, /use this at the start of non-trivial work/i);
	});
});
