import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { clearSkillCache } from "../../src/agents/skills.ts";
import { openSubagentsAdmin } from "../../src/slash/subagents-admin.ts";

const AGENT_NAME = "picker-status-worker";
const AGENT_LABEL = `${AGENT_NAME} [project] — Picker status test agent`;

let tempDir = "";
let oldAgentDir: string | undefined;

function writeProjectAgent(): void {
	const agentsDir = path.join(tempDir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, `${AGENT_NAME}.md`),
		`---\nname: ${AGENT_NAME}\ndescription: Picker status test agent\n---\n\nPicker status test agent.\n`,
	);
}

describe("subagents admin picker program status", () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-picker-status-"));
		fs.mkdirSync(path.join(tempDir, ".pi"), { recursive: true });
		oldAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(tempDir, "agent-home");
		clearSkillCache();
		writeProjectAgent();
	});

	afterEach(() => {
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		clearSkillCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("reports the inline agent picker as blocked on a question", async () => {
		const options: unknown[] = [];
		await openSubagentsAdmin({ sendMessage: () => {} } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [] },
			ui: {
				custom: async (_factory: unknown, pickerOptions: unknown) => {
					options.push(pickerOptions);
					return { confirmed: false };
				},
				select: async () => assert.fail("select fallback must not run when custom is available"),
				notify: () => {},
			},
		} as never, "");

		assert.equal(options.length, 1);
		assert.deepEqual(options[0], { overlay: false, blocked: { kind: "question", message: "Select subagent" } });
	});

	it("derives the blocked message from the model picker title", async () => {
		const options: unknown[] = [];
		let customCall = 0;
		await openSubagentsAdmin({ sendMessage: () => assert.fail("a cancelled model picker must not save") } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-old" }] },
			ui: {
				custom: async (_factory: unknown, pickerOptions: unknown) => {
					options.push(pickerOptions);
					customCall += 1;
					return customCall === 1 ? { confirmed: true, value: AGENT_LABEL } : { confirmed: false };
				},
				select: async () => "Change model",
				notify: () => {},
			},
		} as never, "");

		assert.equal(options.length, 2);
		assert.deepEqual(options[0], { overlay: false, blocked: { kind: "question", message: "Select subagent" } });
		assert.deepEqual(options[1], { overlay: false, blocked: { kind: "question", message: `Select model for ${AGENT_NAME}` } });
	});
});
