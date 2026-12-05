import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { generateContextBrief } from "../../src/shared/context-brief.ts";
import { createPrunedForkSessionWriter } from "../../src/shared/pruned-fork.ts";

interface FakeModel {
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
}

const OPENCODE_GO: FakeModel = {
	provider: "opencode-go",
	id: "gpt-5",
	api: "openai-completions",
	baseUrl: "https://opencode.ai/zen/go/v1",
	contextWindow: 200_000,
	maxTokens: 32_000,
};

const ANTHROPIC: FakeModel = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	contextWindow: 200_000,
	maxTokens: 32_000,
};

function fakeContext(model: FakeModel, sessionId: string) {
	return {
		model: { provider: model.provider, id: model.id },
		modelRegistry: {
			getAvailable: () => [model],
			find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key", headers: undefined, env: undefined }),
		},
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => "/tmp/parent-session.jsonl" },
	} as unknown as ExtensionContext;
}

interface CapturedRequest {
	headers: Record<string, string> | undefined;
}

function captureCompletion(text: string): { complete: any; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const complete = async (_model: unknown, _context: unknown, options: { headers?: Record<string, string> }) => {
		requests.push({ headers: options.headers });
		return { stopReason: "stop" as const, content: [{ type: "text" as const, text }] };
	};
	return { complete, requests };
}

function writeJsonl(filePath: string, entries: unknown[]): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
}

function writeParentSession(tempDir: string): string {
	const sessionFile = path.join(tempDir, "parent.jsonl");
	writeJsonl(sessionFile, [
		{ type: "session", version: 1, id: "parent", cwd: "/tmp" },
		{ type: "message", id: "user-1", parentId: null, message: { role: "user", content: "Distill this session for the planner." } },
	]);
	return sessionFile;
}

function writeOverflowForkSession(tempDir: string): string {
	const sessionFile = path.join(tempDir, "fork.jsonl");
	writeJsonl(sessionFile, [
		{ type: "session", version: 1, id: "child", cwd: "/tmp", parentSession: path.join(tempDir, "parent.jsonl") },
		{ type: "message", id: "user-1", parentId: null, message: { role: "user", content: "Keep this recent user decision exact." } },
		{
			type: "message",
			id: "tool-result",
			parentId: "user-1",
			message: {
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "read",
				content: [{ type: "text", text: "raw-parent-output-".repeat(6_000) }],
				isError: false,
			},
		},
	]);
	return sessionFile;
}

function summaryJson(payload: string): string {
	const request = JSON.parse(payload) as { items: Array<{ itemId: string }> };
	return JSON.stringify({ summaries: request.items.map((item) => ({ itemId: item.itemId, summary: "Summarized overflow." })) });
}

describe("detached model requests carry OpenCode session routing", () => {
	it("context brief generation sends x-opencode-session for OpenCode models", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-brief-headers-"));
		try {
			const { complete, requests } = captureCompletion('{"brief":"Planner brief."}');
			const brief = await generateContextBrief({
				sessionFile: writeParentSession(tempDir),
				agentName: "planner",
				ctx: fakeContext(OPENCODE_GO, "session-uuid"),
				complete,
			});
			assert.equal(brief, "Planner brief.");
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.headers?.["x-opencode-session"], "session-uuid");
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("context brief generation leaves non-OpenCode headers untouched", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-brief-plain-"));
		try {
			const { complete, requests } = captureCompletion('{"brief":"Planner brief."}');
			await generateContextBrief({
				sessionFile: writeParentSession(tempDir),
				agentName: "planner",
				ctx: fakeContext(ANTHROPIC, "session-uuid"),
				complete,
			});
			assert.equal(requests[0]?.headers, undefined);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("pruned-fork summarization sends x-opencode-session for OpenCode models", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-pruned-headers-"));
		try {
			const requests: CapturedRequest[] = [];
			const complete = async (_model: unknown, _context: unknown, options: { headers?: Record<string, string> }) => {
				requests.push({ headers: options.headers });
				const prompt = JSON.stringify((_context as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]?.content[0]?.text);
				return { stopReason: "stop" as const, content: [{ type: "text" as const, text: summaryJson(JSON.parse(prompt)) }] };
			};
			const writeFork = await createPrunedForkSessionWriter(
				fakeContext(OPENCODE_GO, "session-uuid"),
				{ mode: "pruned", model: "opencode-go/gpt-5" },
				undefined,
				complete as never,
			);
			await writeFork(writeOverflowForkSession(tempDir));
			assert.ok(requests.length >= 1);
			assert.equal(requests[0]?.headers?.["x-opencode-session"], "session-uuid");
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
