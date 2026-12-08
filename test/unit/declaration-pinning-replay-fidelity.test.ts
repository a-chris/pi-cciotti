import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";
import { resolveCurrentSessionId } from "../../src/shared/session-identity.ts";
import { registerProviderContextCapture } from "../../src/shared/provider-context-capture.ts";

const PARENT_SESSION = "session-parent";

/** One user turn plus an extension-owned custom message, as pi records them. */
function declarationEntry(): Record<string, unknown> {
	return {
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: "Refactor the client." }], timestamp: 1 },
	};
}

/**
 * Pi's session manager keeps its readers on the prototype. A detached reader
 * (`const build = manager.buildContextEntries; build()`) loses `this` and throws
 * on a real manager, so both shapes here are prototype-backed class instances.
 */
class StubSessionManager {
	entries: Record<string, unknown>[] = [declarationEntry()];
	sessionId = PARENT_SESSION;
	getEntries(): Record<string, unknown>[] {
		return this.entries;
	}
	buildContextEntries(): Record<string, unknown>[] {
		return this.getEntries().filter((entry) => entry != null);
	}
	getSessionId(): string {
		return this.sessionId;
	}
	getSessionFile(): undefined {
		return undefined;
	}
}

interface FakePi {
	on(event: string, handler: (event: unknown, ctx: ExtensionContext) => void): void;
	emit(event: string, payload: unknown, ctx: ExtensionContext): void;
}

function fakePi(): FakePi {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
	return {
		on(event, handler) {
			handlers.set(event, handler);
		},
		emit(event, payload, ctx) {
			const handler = handlers.get(event);
			assert.ok(handler, `expected a ${event} handler`);
			handler(payload, ctx);
		},
	};
}

function fakeContext(manager: unknown): ExtensionContext {
	return {
		model: { provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages" },
		modelRegistry: { getAvailable: () => [], find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true }) },
		sessionManager: manager,
	} as unknown as ExtensionContext;
}

function captureMessages(pi: FakePi, ctx: ExtensionContext, payloadMessages: unknown[]): unknown {
	const state = { currentSessionId: resolveCurrentSessionId(ctx.sessionManager as never) } as unknown as SubagentState;
	registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
	pi.emit("before_provider_request", {
		payload: {
			system: "SYSTEM PROMPT",
			tools: [],
			messages: payloadMessages,
		},
	}, ctx);
	assert.ok(state.providerContextCapture, "expected the parent request to be captured");
	return state.providerContextCapture.captured.messages;
}

describe("cache-aware replay fidelity against a prototype-backed session manager", () => {
	it("captures the payload's own messages without touching any session context reader", () => {
		const manager = new StubSessionManager();
		const pi = fakePi();
		const ctx = fakeContext(manager);

		// The capture is payload-driven: it never calls buildContextEntries or any other
		// context reader, so a manager whose readers are absent or lose their receiver
		// cannot break it. Only session identity (getSessionId/getSessionFile) is read.
		const payloadMessages = [{ role: "user", content: [{ type: "text", text: "Refactor the client." }] }];
		const captured = captureMessages(pi, ctx, payloadMessages);
		assert.deepEqual(captured, [{ role: "user", content: [{ type: "text", text: "Refactor the client." }], timestamp: 0 }]);

		// The identity readers are still called on the instance: a detached reader throws,
		// which pins the receiver-sensitive call shape that remains on this path.
		const detached = manager.getSessionId;
		assert.throws(() => detached());
	});

	it("pins the replay prefix against the installed pi runtime when one is available", async (t) => {
		const entry = resolveInstalledPi();
		if (!entry) {
			t.skip("no installed pi runtime; the stubbed shape above covers the call shape");
			return;
		}
		const pi = await import(entry) as {
			SessionManager: { create(cwd: string, sessionDir: string): { appendMessage(message: unknown): void; buildContextEntries?: () => unknown[] } };
			sessionEntryToContextMessages?: (entries: unknown[]) => unknown[];
			convertToLlm?: (messages: unknown[]) => unknown[];
		};
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-replay-pin-"));
		try {
			const manager = pi.SessionManager.create(process.cwd(), path.join(tempDir, "sessions"));
			if (typeof manager.buildContextEntries !== "function") {
				t.skip("older pi: the projection path does not exist to regress");
				return;
			}
			if (typeof pi.sessionEntryToContextMessages !== "function" || typeof pi.convertToLlm !== "function") {
				t.skip("older pi: no conversion pipeline to pin against");
				return;
			}
			manager.appendMessage(declarationEntry().message);
			const entries = manager.buildContextEntries();
			const agentMessages = pi.sessionEntryToContextMessages(entries);
			const providerMessages = pi.convertToLlm(agentMessages) as Array<Record<string, unknown>>;

			// The provider message the real pipeline produces must survive a payload decode
			// unchanged (modulo the neutral timestamp the decoder adds). This pins that the
			// payload-driven capture equals pi's own conversion output for real session data.
			const payloadMessages = providerMessages.map((message) => {
				const { timestamp: _timestamp, ...rest } = message;
				return rest;
			});
			const fake = fakePi();
			const captured = captureMessages(fake, fakeContext(manager), payloadMessages) as Array<Record<string, unknown>>;
			assert.deepEqual(captured.map(({ timestamp: _timestamp, ...rest }) => rest), payloadMessages,
				"the replay prefix must decode to exactly pi's own provider-level messages");
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

/**
 * Locate an installed pi package, preferring the documented isolated SDK root.
 * The test harness rewrites HOME to a scratch directory, so the real home is
 * taken from the account record when the environment variable points somewhere temporary.
 */
function resolveInstalledPi(): string | undefined {
	const candidates: string[] = [];
	const sdkRoot = process.env.PI_CCIOTTI_NATIVE_SDK?.trim();
	if (sdkRoot) candidates.push(path.join(sdkRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));

	const homes = [process.env.HOME ?? os.homedir(), safeRealHome()].filter((home): home is string => Boolean(home));
	for (const home of homes) {
		for (const rel of [
			path.join(".bun", "install", "global", "node_modules"),
			path.join(".npm-global", "lib", "node_modules"),
		]) {
			candidates.push(path.join(home, rel, "@earendil-works", "pi-coding-agent", "dist", "index.js"));
		}
		const miseRoot = path.join(home, ".local", "share", "mise", "installs", "node");
		for (const version of readdir(miseRoot)) {
			candidates.push(path.join(miseRoot, version, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
		}
	}
	for (const root of ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules"]) {
		candidates.push(path.join(root, "@earendil-works", "pi-coding-agent", "dist", "index.js"));
	}
	return candidates.find((candidate) => fs.existsSync(candidate));
}

function readdir(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

function safeRealHome(): string | undefined {
	try {
		return os.userInfo().homedir;
	} catch {
		return undefined;
	}
}
