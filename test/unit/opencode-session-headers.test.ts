import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { opencodeSessionHeaders, withOpencodeSessionHeaders } from "../../src/shared/opencode-session-headers.ts";

function model(provider: string, baseUrl: string): Model<any> {
	return { provider, baseUrl } as Model<any>;
}

describe("opencodeSessionHeaders", () => {
	it("emits pi's OpenCode session-routing headers for OpenCode models", () => {
		assert.deepEqual(
			opencodeSessionHeaders(model("opencode", "https://opencode.ai/zen/v1"), "session-1"),
			{ "x-opencode-session": "session-1", "x-opencode-client": "pi" },
		);
		assert.deepEqual(
			opencodeSessionHeaders(model("opencode-go", "https://opencode.ai/go/v1"), "session-1"),
			{ "x-opencode-session": "session-1", "x-opencode-client": "pi" },
		);
		assert.deepEqual(
			opencodeSessionHeaders(model("custom-gateway", "https://opencode.ai/zen/v1"), "session-1"),
			{ "x-opencode-session": "session-1", "x-opencode-client": "pi" },
		);
	});

	it("returns undefined for every other provider or without a session id", () => {
		assert.equal(opencodeSessionHeaders(model("opencode", "https://opencode.ai/zen/v1"), undefined), undefined);
		assert.equal(opencodeSessionHeaders(model("anthropic", "https://api.anthropic.com"), "session-1"), undefined);
		assert.equal(opencodeSessionHeaders(model("openai-compat", "https://proxy.example/v1"), "session-1"), undefined);
		assert.equal(opencodeSessionHeaders(model("openai-compat", "https://opencode.ai.evil.example/v1"), "session-1"), undefined);
	});
});

describe("withOpencodeSessionHeaders", () => {
	it("layers caller headers over the routing headers", () => {
		assert.deepEqual(
			withOpencodeSessionHeaders(model("opencode-go", "https://opencode.ai/zen/go/v1"), "session-1", { authorization: "Bearer token" }),
			{ "x-opencode-session": "session-1", "x-opencode-client": "pi", authorization: "Bearer token" },
		);
	});

	it("stays undefined when there is nothing to send, so plain providers are unchanged", () => {
		assert.equal(withOpencodeSessionHeaders(model("anthropic", "https://api.anthropic.com"), "session-1", undefined), undefined);
		assert.equal(withOpencodeSessionHeaders(model("opencode", "https://opencode.ai/zen/v1"), undefined, undefined), undefined);
		assert.deepEqual(
			withOpencodeSessionHeaders(model("anthropic", "https://api.anthropic.com"), undefined, { authorization: "Bearer token" }),
			{ authorization: "Bearer token" },
		);
	});
});

describe("detached model requests", () => {
	// A detached request never rides pi's session path, so it has to attach
	// routing headers itself; missing them is a 400 MissingSessionID on
	// OpenCode, not a degraded run. Resolving provider auth straight from the
	// registry is what makes a call detached, so that call is the marker pinned
	// here: a new detached call site cannot land without the merge.
	const DETACHED_REQUEST = /getApiKeyAndHeaders\(/;
	const ROUTING_HELPER = /withOpencodeSessionHeaders\(|opencodeSessionHeaders\(/;

	function sourceFiles(dir: string): string[] {
		return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) return sourceFiles(full);
			return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
		});
	}

	it("every one of them attaches OpenCode session routing", () => {
		const root = fileURLToPath(new URL("../../src/", import.meta.url));
		const detached = sourceFiles(root).filter((file) => {
			const text = fs.readFileSync(file, "utf8");
			return DETACHED_REQUEST.test(text) && !ROUTING_HELPER.test(text);
		});
		assert.deepEqual(
			detached.map((file) => path.relative(root, file)),
			[],
			"a detached model request must merge OpenCode routing headers itself",
		);
	});
});
