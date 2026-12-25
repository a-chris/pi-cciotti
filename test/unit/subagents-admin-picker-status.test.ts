import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { clearSkillCache } from "../../src/agents/skills.ts";
import { openSubagentsAdmin } from "../../src/slash/subagents-admin.ts";

initTheme("dark");

const AGENT_NAME = "picker-status-worker";
const AGENT_LABEL = `${AGENT_NAME} [project] — Picker status test agent`;

let tempDir = "";
let oldAgentDir: string | undefined;

function userSettingsPath(): string {
	return path.join(tempDir, "agent-home", "settings.json");
}

function writeSettings(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function readSettings(filePath: string): Record<string, any> {
	return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

/** Render the real selector from the `ctx.ui.custom` factory so item rows (and ✓ current markers) can be asserted. */
function renderPicker(factory: unknown): string[] {
	const component = (factory as (tui: unknown, theme: unknown, kb: unknown, done: unknown) => { render(width: number): string[] })(
		{ requestRender() {} },
		{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
		{ matches: (key: string, binding: string) => key === binding },
		() => {},
	);
	return component.render(120);
}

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

	it("writes the literal inherit model for a builtin agent instead of clearing the override", async () => {
		const notified: string[] = [];
		const sent: string[] = [];
		const scopePrompts: string[] = [];
		await openSubagentsAdmin({ sendMessage: (message: { content?: string }) => sent.push(message.content ?? "") } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-old" }] },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async (title: string) => {
					scopePrompts.push(title);
					return "user";
				},
				notify: (message: string) => notified.push(message),
			},
		} as never, "reviewer model");

		assert.deepEqual(scopePrompts, ["Save subagent override for reviewer"]);
		assert.equal(readSettings(userSettingsPath()).subagents.agentOverrides.reviewer.model, "inherit");
		assert.match(notified.at(-1) ?? "", /Saved user settings override for 'reviewer' with model 'inherit'/);
		assert.match(sent.at(-1) ?? "", /model 'inherit'/);
		assert.equal(fs.existsSync(path.join(tempDir, ".pi", "settings.json")), false);
	});

	it("marks inherit as current and never renders a duplicate inherit row", async () => {
		writeSettings(userSettingsPath(), { subagents: { agentOverrides: { reviewer: { model: "inherit" } } } });
		let rendered = "";
		await openSubagentsAdmin({ sendMessage: () => assert.fail("cancel must not save") } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-old" }] },
			ui: {
				custom: async (factory: unknown) => {
					rendered = renderPicker(factory).join("\n");
					return { confirmed: false };
				},
				select: async () => assert.fail("an established override scope must not prompt"),
				notify: () => {},
			},
		} as never, "reviewer model");

		const checkmarked = rendered.split("\n").filter((line) => line.includes("✓")).map((line) => line.trim());
		assert.deepEqual(checkmarked, ["→ Inherit parent session model ✓"]);
		assert.match(rendered, /Clear model setting/);
	});

	it("removes the settings override only when Clear model setting is picked", async () => {
		writeSettings(userSettingsPath(), { subagents: { agentOverrides: { reviewer: { model: "anthropic/claude-old" } } } });
		const notified: string[] = [];
		await openSubagentsAdmin({ sendMessage: () => {} } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-old" }] },
			ui: {
				custom: async () => ({ confirmed: true, value: "Clear model setting" }),
				select: async () => assert.fail("an established override scope must not prompt"),
				notify: (message: string) => notified.push(message),
			},
		} as never, "reviewer model");

		assert.match(notified.at(-1) ?? "", /Cleared model settings override for 'reviewer'/);
		assert.equal(readSettings(userSettingsPath()).subagents?.agentOverrides?.reviewer, undefined);
	});

	it("reports a base-inherit no-op instead of claiming a clear", async () => {
		const settingsPath = userSettingsPath();
		writeSettings(settingsPath, { subagents: { defaultModel: "inherit" } });
		const before = fs.readFileSync(settingsPath, "utf-8");
		const notified: string[] = [];
		await openSubagentsAdmin({ sendMessage: () => {} } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [] },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async () => "user",
				notify: (message: string) => notified.push(message),
			},
		} as never, "reviewer model");

		assert.match(notified.at(-1) ?? "", /^Model for 'reviewer' is already 'inherit' in its own definition; no settings override needed\.$/);
		assert.equal(fs.readFileSync(settingsPath, "utf-8"), before);
	});

	it("writes the literal inherit model into a frontmatter agent file", async () => {
		const notified: string[] = [];
		const agentPath = path.join(tempDir, ".pi", "agents", `${AGENT_NAME}.md`);
		await openSubagentsAdmin({ sendMessage: () => {} } as never, {
			cwd: tempDir,
			hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-old" }] },
			ui: {
				custom: async () => ({ confirmed: true, value: "inherit" }),
				select: async () => assert.fail("a frontmatter agent must not prompt for an override scope"),
				notify: (message: string) => notified.push(message),
			},
		} as never, `${AGENT_NAME} model`);

		assert.match(notified.at(-1) ?? "", /Updated 'picker-status-worker' model to 'inherit'/);
		assert.match(fs.readFileSync(agentPath, "utf-8"), /^model: inherit$/m);
		assert.equal(fs.existsSync(userSettingsPath()), false);
	});
});
