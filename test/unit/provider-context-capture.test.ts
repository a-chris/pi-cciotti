import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message, Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CapturedProviderContext, ProviderContextCaptureSlot, SubagentState, SummaryContextConfig } from "../../src/shared/types.ts";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import {
	decodeActiveEffort,
	decodeCacheRetention,
	decodeMessages,
	decodeSystemPrompt,
	levelForEffort,
	decodeTools,
	registerProviderContextCapture,
	resolveBriefReplay,
} from "../../src/shared/provider-context-capture.ts";

const OAUTH_PREAMBLE = "You are Claude Code, Anthropic's official CLI for Claude.";
const PARENT_SESSION = "session-parent";

interface FakeModel {
	provider: string;
	id: string;
	api: string;
	contextWindow: number;
	maxTokens: number;
}

const ANTHROPIC: FakeModel = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	contextWindow: 200_000,
	maxTokens: 32_000,
};
const OTHER_MODEL: FakeModel = {
	provider: "openai",
	id: "gpt-5",
	api: "openai-completions",
	contextWindow: 200_000,
	maxTokens: 32_000,
};

function fakeContext(options: {
	model?: FakeModel;
	sessionId?: string;
	models?: FakeModel[];
	thinkingLevel?: string;
} = {}): ExtensionContext {
	const model = options.model ?? ANTHROPIC;
	return {
		model,
		modelRegistry: {
			getAvailable: () => options.models ?? [model],
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key", headers: undefined, env: undefined }),
		},
		// resolveCurrentSessionId prefers getSessionFile; an absent file falls through to getSessionId.
		sessionManager: { getSessionId: () => options.sessionId ?? PARENT_SESSION, getSessionFile: () => undefined },
		getThinkingLevel: () => options.thinkingLevel ?? "medium",
	} as unknown as ExtensionContext;
}

function anthropicPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: "claude-sonnet-4-5",
		system: [
			{ type: "text", text: OAUTH_PREAMBLE, cache_control: { type: "ephemeral" } },
			{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } },
		],
		// Exactly what pi-ai emits for Anthropic: `eager_input_streaming: true` on every
		// tool (anthropic-messages.js:139 defaults the compat flag on, :1279 spreads it).
		tools: [{
			name: "Read",
			description: "Read a file.",
			eager_input_streaming: true,
			input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			cache_control: { type: "ephemeral" },
		}],
		messages: [{ role: "user", content: [{ type: "text", text: "parent turn" }] }],
		...overrides,
	};
}

/** A managed-effort Anthropic payload exactly like the live dumps: a user turn, a
 * historical effort marker before the assistant, thinking + tool_use blocks, a
 * grouped tool_result user message, and the trailing effort marker. */
function managedPayload(): Record<string, unknown> {
	return anthropicPayload({
		system: [{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "delegate to the worker", cache_control: { type: "ephemeral" } }] },
			{ role: "system", content: [], output_config: { effort: "high" } },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "I should launch the worker agent.", signature: "sig-1" },
					{ type: "text", text: "Launching." },
					{ type: "tool_use", id: "toolu_01ABC", name: "subagent", input: { agent: "worker" } },
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "toolu_01ABC", content: "worker replied" },
				],
			},
			{ role: "system", content: [], output_config: { effort: "high" } },
		],
	});
}

/** Canonical prefix comparison: key order and cache_control markers do not affect the token prefix. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([key, child]) => key !== "cache_control" && child !== undefined)
			.map(([key, child]) => [key, canonical(child)] as [string, unknown]);
		entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return Object.fromEntries(entries);
	}
	return value;
}

interface FakePi {
	handlers: Map<string, (event: unknown, ctx: ExtensionContext) => void>;
	on(event: string, handler: (event: unknown, ctx: ExtensionContext) => void): void;
	emit(event: string, payload: unknown, ctx: ExtensionContext): void;
}

function fakePi(): FakePi {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
	return {
		handlers,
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

function fakeState(): SubagentState {
	return { currentSessionId: PARENT_SESSION } as unknown as SubagentState;
}

function capturedAt(at: number): ProviderContextCaptureSlot {
	const captured: CapturedProviderContext = {
		systemPrompt: "SYSTEM PROMPT",
		tools: [{ name: "Read", description: "Read a file.", parameters: { type: "object", properties: {}, required: [] } }],
		messages: [{ role: "user", content: [{ type: "text", text: "parent turn" }], timestamp: 1 }],
		model: { provider: ANTHROPIC.provider, id: ANTHROPIC.id, api: ANTHROPIC.api },
		thinkingLevel: "medium",
		cacheRetention: "long",
		capturedAt: at,
	};
	return { sessionId: PARENT_SESSION, captured };
}

/** Mirrors anthropic-messages.js convertTools for a plain, non-strict Tool under the default compat. */
function reserializeTool(tool: Tool, cacheControl: unknown): Record<string, unknown> {
	// SAFETY: pi-ai's Tool.parameters is a JSON schema object; only the three legacy keys are serialized.
	const parameters = tool.parameters as { type?: string; properties?: Record<string, unknown>; required?: string[] };
	return {
		name: tool.name,
		description: tool.description,
		// The default `supportsEagerToolInputStreaming` puts this back on every tool, which is
		// why the decoder may drop it without breaking byte-identity.
		eager_input_streaming: true,
		input_schema: {
			type: "object",
			properties: parameters.properties ?? {},
			required: parameters.required ?? [],
		},
		...(cacheControl ? { cache_control: cacheControl } : {}),
	};
}

describe("provider context decoders", () => {
	it("decodes an Anthropic system array without concatenating the OAuth preamble", () => {
		const payload = anthropicPayload();
		assert.equal(decodeSystemPrompt(payload), "SYSTEM PROMPT");
		assert.equal(decodeSystemPrompt({ system: [{ type: "text", text: "SYSTEM PROMPT" }] }), "SYSTEM PROMPT");
		assert.equal(decodeSystemPrompt({ system: "SYSTEM PROMPT" }), "SYSTEM PROMPT");
		assert.equal(decodeSystemPrompt({ instructions: "SYSTEM PROMPT" }), "SYSTEM PROMPT");
	});

	it("returns undefined for system shapes it cannot reverse exactly", () => {
		assert.equal(decodeSystemPrompt(undefined), undefined);
		assert.equal(decodeSystemPrompt({}), undefined);
		assert.equal(decodeSystemPrompt({ system: [{ type: "image", source: "…" }] }), undefined);
		assert.equal(decodeSystemPrompt({ system: [1] }), undefined);
	});

	it("round-trips a standard payload tool byte-identically, including OAuth name and key order", () => {
		const payloadTool = {
			name: "Read",
			description: "Read a file.",
			eager_input_streaming: true,
			input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			cache_control: { type: "ephemeral" },
		};
		const decoded = decodeTools({ tools: [payloadTool] });
		assert.ok(decoded);
		assert.equal(decoded.length, 1);
		assert.equal(decoded[0]?.name, "Read", "payload name is reused as-is: toClaudeCodeName is idempotent");
		assert.equal(JSON.stringify(reserializeTool(decoded[0]!, payloadTool.cache_control)), JSON.stringify(payloadTool));
		assert.deepEqual(decodeTools({ tools: [] }), []);
	});

	it("accepts the tool shape pi-ai emits for Anthropic tool streaming", () => {
		// Regression guard: `eager_input_streaming` is on every real Anthropic tool, so
		// rejecting it made every stock Claude parent ineligible for replay.
		const emitted = { name: "read", description: "Read a file.", eager_input_streaming: true, input_schema: { type: "object", properties: {}, required: [] } };
		const decoded = decodeTools({ tools: [emitted] });
		assert.ok(decoded, "the real Anthropic tool shape must decode");
		assert.equal(JSON.stringify(reserializeTool(decoded[0]!, undefined)), JSON.stringify(emitted));
	});

	it("rejects tools whose provider payload cannot round-trip byte-exactly", () => {
		const base = { name: "read", description: "Read a file.", input_schema: { type: "object", properties: {}, required: [] } };
		for (const rejected of [
			// pi-ai only ever spreads `true` here, so any other value cannot be reproduced.
			{ ...base, eager_input_streaming: false },
			{ ...base, defer_loading: true },
			{ ...base, strict: true },
			{ ...base, input_schema: { ...base.input_schema, $defs: {} } },
			{ ...base, input_schema: { properties: {}, type: "object", required: [] } },
			{ ...base, input_schema: { type: "string", properties: {}, required: [] } },
			{ ...base, input_schema: { type: "object", properties: {}, required: [1] } },
		]) {
			assert.equal(decodeTools({ tools: [rejected] }), undefined, `expected rejection for ${JSON.stringify(rejected)}`);
		}
		assert.equal(decodeTools({}), undefined);
		assert.equal(decodeTools({ tools: "nope" }), undefined);
	});

	it("decodes long retention only from provider markers, never a literal cacheRetention field", () => {
		assert.equal(decodeCacheRetention(anthropicPayload({ system: [{ type: "text", text: OAUTH_PREAMBLE, cache_control: { type: "ephemeral", ttl: "1h" } }] })), "long");
		assert.equal(decodeCacheRetention(anthropicPayload()), undefined);
		assert.equal(decodeCacheRetention({ prompt_cache_retention: "24h" }), "long");
		assert.equal(decodeCacheRetention({ prompt_cache_retention: "1h" }), undefined);
		assert.equal(decodeCacheRetention({ cacheRetention: "long" }), undefined);
		assert.equal(decodeCacheRetention({ messages: [{ content: [{ cache_control: { type: "ephemeral", ttl: "1h" } }] }] }), "long");
	});
});

describe("parent-only provider context capture", () => {
	it("captures the decoded messages, system prompt, tools, model and retention from the payload alone", () => {
		const pi = fakePi();
		const state = fakeState();
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		pi.emit("before_provider_request", {
			payload: anthropicPayload({
					system: [
						{ type: "text", text: OAUTH_PREAMBLE, cache_control: { type: "ephemeral", ttl: "1h" } },
						{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } },
					],
				}),
		}, fakeContext());
		const capture = state.providerContextCapture?.captured;
		assert.ok(capture);
		assert.equal(capture.systemPrompt, "SYSTEM PROMPT");
		assert.equal(capture.tools[0]?.name, "Read");
		assert.equal(capture.model.provider, ANTHROPIC.provider);
		assert.equal(capture.model.id, ANTHROPIC.id);
		assert.equal(capture.model.api, ANTHROPIC.api);
		assert.equal(capture.thinkingLevel, "medium");
		assert.equal(capture.cacheRetention, "long");
		assert.equal(state.providerContextCapture?.sessionId, PARENT_SESSION);
		assert.ok(Number.isFinite(capture.capturedAt));
		// The defect this pins: a stock Anthropic parent's payload must leave the launch eligible,
		// otherwise the cache-aware replay silently never engages and every brief previews.
		const replay = resolveBriefReplay(fakeContext(), undefined, state.providerContextCapture);
		assert.ok(replay, "a capture from the payload pi-ai actually emits must be replay-eligible");
		assert.equal(replay.systemPrompt, "SYSTEM PROMPT");
		assert.equal(replay.tools[0]?.name, "Read");
		assert.equal(replay.cacheRetention, "long");
		// The capture holds the payload's own messages, not a re-derived context-event list.
		assert.deepEqual(capture.messages, [{ role: "user", content: [{ type: "text", text: "parent turn" }], timestamp: 0 }] as unknown as Message[]);
	});

	it("never lets a nested/foreign session overwrite the parent's slot", () => {
		const pi = fakePi();
		const state = fakeState();
		state.providerContextCapture = capturedAt(Date.now());
		const previous = state.providerContextCapture;
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		const foreign = fakeContext({ sessionId: "session-child" });
		pi.emit("before_provider_request", { payload: anthropicPayload({ system: "CHILD SYSTEM" }) }, foreign);
		assert.equal(state.providerContextCapture, previous);
	});

	it("leaves the previous slot untouched when a payload is undecodable", () => {
		const pi = fakePi();
		const state = fakeState();
		state.providerContextCapture = capturedAt(Date.now());
		const previous = state.providerContextCapture;
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		const ctx = fakeContext();
		pi.emit("before_provider_request", { payload: { system: [1], tools: [{ name: "x", description: "x", input_schema: {} }] } }, ctx);
		assert.equal(state.providerContextCapture, previous);
	});

	it("fails closed on a thinned threaded wire payload and keeps the parent's full-prefix capture", () => {
		const pi = fakePi();
		const state = fakeState();
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		const ctx = fakeContext();
		pi.emit("before_provider_request", { payload: anthropicPayload() }, ctx);
		const previous = state.providerContextCapture;
		assert.equal(previous?.captured?.systemPrompt, "SYSTEM PROMPT");
		// With Anthropic message threads on, pi-ai thins the wire body after `onPayload`:
		// no system prompt, no tools, and only the message delta. Should that ordering ever
		// invert, the decoders must reject the payload instead of replacing the full prefix.
		const threaded = {
			model: "claude-sonnet-4-5",
			thread: { type: "continue" },
			messages: [{ role: "user", content: [{ type: "text", text: "parent turn" }] }],
		};
		assert.equal(decodeSystemPrompt(threaded), undefined);
		assert.equal(decodeTools(threaded), undefined);
		pi.emit("before_provider_request", { payload: threaded }, ctx);
		assert.equal(state.providerContextCapture, previous);
	});

	it("invalidates the capture when the selected model changes", () => {
		const pi = fakePi();
		const state = fakeState();
		state.providerContextCapture = capturedAt(Date.now());
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		pi.emit("model_select", { model: ANTHROPIC }, fakeContext());
		assert.ok(state.providerContextCapture, "the same model keeps the prefix");
		pi.emit("model_select", { model: OTHER_MODEL }, fakeContext());
		assert.equal(state.providerContextCapture, null);
	});

	it("invalidates the capture when the thinking level changes", () => {
		const pi = fakePi();
		const state = fakeState();
		state.providerContextCapture = capturedAt(Date.now());
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		pi.emit("thinking_level_select", { level: "high", previousLevel: "medium" }, fakeContext());
		assert.equal(state.providerContextCapture, null);
	});
});

describe("brief replay eligibility", () => {
	const NOW = 1_000_000;
	const slot = capturedAt(NOW);

	it("echoes the captured prefix verbatim on the happy path", () => {
		const replay = resolveBriefReplay(fakeContext(), undefined, slot, { now: NOW });
		assert.ok(replay);
		assert.equal(replay.systemPrompt, slot.captured.systemPrompt);
		assert.equal(replay.tools, slot.captured.tools);
		assert.equal(replay.messages, slot.captured.messages);
		assert.equal(replay.thinkingLevel, "medium");
		assert.equal(replay.cacheRetention, "long");
	});

	it("returns undefined for cacheAware false, a stale capture, or a missing slot", () => {
		assert.equal(resolveBriefReplay(fakeContext(), { cacheAware: false }, slot, { now: NOW }), undefined);
		assert.equal(resolveBriefReplay(fakeContext(), undefined, slot, { now: NOW + 300_000 }), undefined);
		assert.equal(resolveBriefReplay(fakeContext(), undefined, null, { now: NOW }), undefined);
		assert.equal(resolveBriefReplay(fakeContext(), { cacheAware: true }, slot, { now: NOW })?.systemPrompt, "SYSTEM PROMPT");
	});

	it("returns undefined for a cross-model brief override and eligible for a matching one", () => {
		const ctx = fakeContext({ models: [ANTHROPIC, OTHER_MODEL] });
		assert.equal(resolveBriefReplay(ctx, { model: "openai/gpt-5" }, slot, { now: NOW }), undefined);
		assert.equal(resolveBriefReplay(ctx, { model: "anthropic/claude-sonnet-4-5" }, slot, { now: NOW })?.systemPrompt, "SYSTEM PROMPT");
	});

	it("returns undefined for a foreign session or a capture from a different model", () => {
		assert.equal(resolveBriefReplay(fakeContext(), undefined, { ...slot, sessionId: "session-child" }, { now: NOW }), undefined);
		assert.equal(resolveBriefReplay(fakeContext(), undefined, {
			...slot,
			captured: { ...slot.captured, model: { provider: "openai", id: "gpt-5", api: "openai-completions" } },
		}, { now: NOW }), undefined);
	});

	it("returns undefined when the serialized prefix plus output room does not fit the context window", () => {
		assert.equal(resolveBriefReplay(fakeContext(), undefined, slot, { now: NOW, contextWindow: 100 }), undefined);
		assert.equal(resolveBriefReplay(fakeContext({ model: { ...ANTHROPIC, contextWindow: 0 } }), undefined, slot, { now: NOW }), undefined);
		assert.ok(resolveBriefReplay(fakeContext(), undefined, slot, { now: NOW, contextWindow: 200_000 }));
	});

	it("never throws for an unresolvable model override or unavailable session identity", () => {
		assert.equal(resolveBriefReplay(fakeContext(), { model: "nonexistent/model" }, slot, { now: NOW }), undefined);
		const noIdentity = { model: ANTHROPIC, sessionManager: { getSessionId: () => undefined, getSessionFile: () => undefined } } as unknown as ExtensionContext;
		assert.equal(resolveBriefReplay(noIdentity, undefined as SummaryContextConfig | undefined, slot, { now: NOW }), undefined);
	});
});

describe("decodeMessages", () => {
	const MODEL = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages" };

	it("decodes the managed-effort payload shape pi-ai emits, markers included", () => {
		const messages = decodeMessages(managedPayload(), MODEL);
		assert.ok(messages);
		assert.equal(messages.length, 3, "markers are dropped; their effort rides the assistant message");
		assert.deepEqual(messages[0], { role: "user", content: [{ type: "text", text: "delegate to the worker" }], timestamp: 0 });
		const assistant = messages[1] as unknown as { providerThinkingLevel?: string; content: unknown[] };
		assert.equal(assistant.providerThinkingLevel, "high", "the pre-assistant marker becomes the assistant's providerThinkingLevel");
		assert.equal((assistant.content[0] as { thinking: string }).thinking, "I should launch the worker agent.");
		assert.deepEqual((assistant.content[2] as { type: string; id: string; name: string; arguments: unknown }), {
			type: "toolCall", id: "toolu_01ABC", name: "subagent", arguments: { agent: "worker" },
		});
		assert.deepEqual(messages[2], { role: "toolResult", toolCallId: "toolu_01ABC", content: [{ type: "text", text: "worker replied" }] });
	});

	it("rejects shapes that cannot round-trip through pi-ai", () => {
		const cases: Record<string, unknown>[] = [
			// marker not adjacent to an assistant message
			{ role: "user", content: [{ type: "text", text: "x" }] },
			{ role: "system", content: [], output_config: { effort: "high" } },
			{ role: "user", content: [{ type: "text", text: "y" }] },
		];
		assert.equal(decodeMessages({ messages: cases }, MODEL), undefined);
		// mid-conversation system text (native tool changes or prompts)
		assert.equal(decodeMessages({ messages: [
			{ role: "system", content: [{ type: "text", text: "tools changed" }] },
		] }, MODEL), undefined);
		// images
		assert.equal(decodeMessages({ messages: [
			{ role: "user", content: [{ type: "image", source: { type: "base64" } }] },
		] }, MODEL), undefined);
		// tool_use without an input object
		assert.equal(decodeMessages({ messages: [
			{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "n", input: "not-an-object" }] },
		] }, MODEL), undefined);
		// tool_result with non-string content (images or exotic shapes)
		assert.equal(decodeMessages({ messages: [
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "x" }] }] },
		] }, MODEL), undefined);
		// text after tool_result in one user message (not a pi-ai grouping)
		assert.equal(decodeMessages({ messages: [
			{ role: "user", content: [
				{ type: "tool_result", tool_use_id: "t", content: "ok" },
				{ type: "text", text: "trailing" },
			] },
		] }, MODEL), undefined);
		// unknown role
		assert.equal(decodeMessages({ messages: [{ role: "wizard", content: [] }] }, MODEL), undefined);
	});

	it("derives the replay's reasoning level from the trailing effort marker", () => {
		const payload = managedPayload();
		assert.equal(decodeActiveEffort(payload), "high");
		// The model's thinkingLevelMap may only cover extended levels; unmapped efforts fall
		// to pi-ai's own default branch, which the level inversion mirrors.
		assert.equal(levelForEffort("high", { thinkingLevelMap: { xhigh: "xhigh", max: "max" } }), "high");
		assert.equal(levelForEffort("xhigh", { thinkingLevelMap: { xhigh: "xhigh", max: "max" } }), "xhigh");
		assert.equal(levelForEffort("low", {}), "low");
		assert.equal(levelForEffort("bogus", {}), undefined);
		// A capture from this payload resolves the level from the marker, not from getThinkingLevel.
		const pi = fakePi();
		const state = fakeState();
		registerProviderContextCapture(pi as unknown as ExtensionAPI, state);
		pi.emit("before_provider_request", { payload }, fakeContext({ thinkingLevel: "medium" }));
		assert.equal(state.providerContextCapture?.captured.thinkingLevel, "high");
		// Without a trailing marker the ctx-reported level is the fallback.
		const plain = fakePi();
		const plainState = fakeState();
		registerProviderContextCapture(plain as unknown as ExtensionAPI, plainState);
		plain.emit("before_provider_request", { payload: anthropicPayload() }, fakeContext({ thinkingLevel: "medium" }));
		assert.equal(plainState.providerContextCapture?.captured.thinkingLevel, "medium");
	});

	it("round-trips a decoded capture byte-identically through the installed pi-ai serializer", async () => {
		const payload = managedPayload();
		const systemPrompt = decodeSystemPrompt(payload);
		const tools = decodeTools(payload);
		const messages = decodeMessages(payload, MODEL);
		assert.ok(systemPrompt && tools && messages);
		// Managed-effort model, unroutable endpoint: the request fails after the payload is built.
		const model = {
			provider: MODEL.provider,
			id: MODEL.id,
			api: MODEL.api,
			baseUrl: "http://127.0.0.1:9",
			// pi-ai reads modality and reasoning capability off the Model itself.
			input: ["image"],
			reasoning: true,
			contextWindow: 200_000,
			maxTokens: 32_000,
			compat: {
				supportsMidConvoEffort: true,
				forceAdaptiveThinking: true,
				supportsEagerToolInputStreaming: true,
				supportsCacheControlOnTools: true,
				allowEmptySignature: true,
			},
		} as unknown as Parameters<typeof completeSimple>[0];
		let rebuilt: unknown;
		try {
			await completeSimple(model, { systemPrompt, tools, messages }, {
				apiKey: "test-key",
				reasoning: "high",
				signal: AbortSignal.timeout(4000),
				onPayload: (built: unknown) => {
					rebuilt = built;
					return undefined;
				},
			});
		} catch {
			// connection refused; the built payload was captured before the send
		}
		assert.ok(rebuilt, "the installed serializer must build a payload before the failed send");
		const rebuiltRecord = rebuilt as Record<string, unknown>;
		// The decisive property: replaying the decoded capture reproduces the parent's
		// message prefix — synthetic effort markers regenerated at identical positions.
		assert.deepEqual(canonical(rebuiltRecord.messages), canonical(payload.messages));
		assert.deepEqual(canonical(rebuiltRecord.system), canonical(payload.system));
		assert.deepEqual(canonical(rebuiltRecord.tools), canonical(payload.tools));
	});
});
