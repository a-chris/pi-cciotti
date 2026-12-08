import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { BRIEF_CHARS_PER_TOKEN, DEFAULT_MAX_BRIEF_CHARS, briefMaxTokens } from "./context-brief.ts";
import { resolveModelCandidate } from "../runs/shared/model-resolution.ts";
import { splitKnownThinkingSuffix, toModelInfo } from "./model-info.ts";
import { resolveCurrentSessionId } from "./session-identity.ts";
import type { BriefReplayInput, CapturedProviderContext, ProviderContextCaptureSlot, SubagentState, SummaryContextConfig } from "./types.ts";

/** A prefix older than this cannot be assumed to still hit the provider's cache. */
const CAPTURE_FRESHNESS_MS = 300_000;
/** Room for the one appended distillation message and the brief's own reply. */
const REPLAY_HEADROOM_TOKENS = 512;
/** pi-ai prepends this block itself for Anthropic OAuth; replaying it would double it at token 0. */
const CLAUDE_CODE_OAUTH_PREAMBLE = "You are Claude Code, Anthropic's official CLI for Claude.";
/**
 * Tool-level keys pi-ai regenerates from a plain Tool: `cache_control` from the request's
 * retention and `eager_input_streaming` from the model's compat, which defaults to on
 * (anthropic-messages.js:139, :1279), so both are dropped on decode and re-added byte-identically
 * on replay. Any other key means the payload cannot round-trip.
 */
const REPLAYABLE_TOOL_KEYS = new Set(["name", "description", "input_schema", "cache_control", "eager_input_streaming"]);
/** Bound the recursive retention scan; provider payloads are shallow JSON. */
const MAX_RETENTION_SCAN_DEPTH = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recover the final post-extension-chain system prompt from a provider payload.
 * Anthropic serializes it as text blocks, with pi-ai's own OAuth preamble first;
 * only the non-preamble blocks are pi's prompt, so the preamble is dropped.
 * Any shape we cannot reverse exactly is undecodable: the caller keeps the
 * previous capture rather than writing a divergent prefix.
 */
export function decodeSystemPrompt(payload: unknown): string | undefined {
	if (!isRecord(payload)) return undefined;
	if (typeof payload.system === "string") return payload.system;
	if (Array.isArray(payload.system)) {
		const texts: string[] = [];
		for (const [index, block] of payload.system.entries()) {
			if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
			if (index === 0 && block.text === CLAUDE_CODE_OAUTH_PREAMBLE) continue;
			texts.push(block.text);
		}
		// pi-ai joins system sections with "\n\n"; the common case is exactly one block.
		return texts.join("\n\n");
	}
	if (typeof payload.instructions === "string") return payload.instructions;
	return undefined;
}

/**
 * Reverse-map Anthropic payload tools into pi-ai `Tool`s. Name mapping is
 * identity: pi-ai's `toClaudeCodeName` is idempotent for its own outputs, so
 * reusing the payload name re-serializes byte-identically. Keys pi-ai derives from
 * the model rather than the Tool (`cache_control`, `eager_input_streaming`) are
 * tolerated and dropped, because the replay re-serializes through the same
 * `convertTools` with the same model compat. Anything the plain `Tool` shape cannot
 * reproduce (deferred tools, strict mode, extra schema keys, a different key order)
 * rejects the whole decode.
 */
export function decodeTools(payload: unknown): Tool[] | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.tools)) return undefined;
	const tools: Tool[] = [];
	for (const entry of payload.tools) {
		if (!isRecord(entry) || Object.keys(entry).some((key) => !REPLAYABLE_TOOL_KEYS.has(key))) return undefined;
		// pi-ai only ever spreads `true`; any other value is a shape it will not reproduce.
		if ("eager_input_streaming" in entry && entry.eager_input_streaming !== true) return undefined;
		if (typeof entry.name !== "string" || !entry.name || typeof entry.description !== "string") return undefined;
		const schema = entry.input_schema;
		if (!isRecord(schema)) return undefined;
		const keys = Object.keys(schema);
		// pi-ai re-serializes as { type, properties, required } in exactly this order.
		if (keys.length !== 3 || keys[0] !== "type" || keys[1] !== "properties" || keys[2] !== "required") return undefined;
		if (schema.type !== "object" || !isRecord(schema.properties)) return undefined;
		if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")) return undefined;
		tools.push({
			name: entry.name,
			description: entry.description,
			parameters: { type: "object", properties: schema.properties, required: schema.required },
		});
	}
	return tools;
}

/**
 * Recover the parent's long-retention marker. There is no literal
 * `cacheRetention` on a payload: Anthropic carries `cache_control.ttl === "1h"`,
 * OpenAI-completions carries `prompt_cache_retention === "24h"`. Omitting the
 * field means pi-ai's default `"short"`.
 */
export function decodeCacheRetention(payload: unknown): string | undefined {
	return hasLongRetentionMarker(payload, 0) ? "long" : undefined;
}

function hasLongRetentionMarker(value: unknown, depth: number): boolean {
	if (depth > MAX_RETENTION_SCAN_DEPTH || value === null || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.some((item) => hasLongRetentionMarker(item, depth + 1));
	for (const [key, child] of Object.entries(value)) {
		if (key === "cache_control" && isRecord(child) && child.ttl === "1h") return true;
		if (key === "prompt_cache_retention" && child === "24h") return true;
		if (hasLongRetentionMarker(child, depth + 1)) return true;
	}
	return false;
}

export interface BriefReplayEstimateOptions {
	/** Injectable clock for the freshness window. */
	now?: number;
	/** Injectable model limits; default to the active model's own limits. */
	contextWindow?: number;
	maxTokens?: number;
}

/**
 * Decide, without side effects, whether a launch may replay the captured parent
 * prefix. Never throws: an undecidable or ineligible launch simply uses today's
 * bounded-preview path.
 */
export function resolveBriefReplay(
	ctx: ExtensionContext,
	config: SummaryContextConfig | undefined,
	slot: ProviderContextCaptureSlot | null | undefined,
	estimateOpts: BriefReplayEstimateOptions = {},
): BriefReplayInput | undefined {
	if (config?.cacheAware === false) return undefined;
	const model = ctx.model;
	if (!model?.provider || !model.id || !slot?.captured) return undefined;
	if (!briefModelMatchesParent(ctx, config)) return undefined;
	let sessionId: string;
	try {
		sessionId = resolveCurrentSessionId(ctx.sessionManager);
	} catch {
		return undefined;
	}
	const captured = slot.captured;
	if (slot.sessionId !== sessionId) return undefined;
	if (captured.model.provider !== model.provider || captured.model.id !== model.id) return undefined;
	const now = estimateOpts.now ?? Date.now();
	if (!Number.isFinite(captured.capturedAt) || now < captured.capturedAt || now - captured.capturedAt >= CAPTURE_FRESHNESS_MS) return undefined;
	const contextWindow = estimateOpts.contextWindow ?? model.contextWindow;
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
	let serializedChars: number;
	try {
		serializedChars = JSON.stringify(captured.messages).length + captured.systemPrompt.length + JSON.stringify(captured.tools).length;
	} catch {
		return undefined;
	}
	const maxBriefChars = config?.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS;
	const estimate = Math.ceil(serializedChars / BRIEF_CHARS_PER_TOKEN)
		+ briefMaxTokens(maxBriefChars, estimateOpts.maxTokens ?? model.maxTokens)
		+ REPLAY_HEADROOM_TOKENS;
	if (estimate > contextWindow) return undefined;
	return {
		systemPrompt: captured.systemPrompt,
		tools: captured.tools,
		messages: captured.messages,
		...(captured.cacheRetention ? { cacheRetention: captured.cacheRetention } : {}),
	};
}

/** Mirror of `resolveBriefModel`'s comparison that fails closed instead of throwing. */
function briefModelMatchesParent(ctx: ExtensionContext, config: SummaryContextConfig | undefined): boolean {
	const explicit = config?.model?.trim();
	if (!explicit) return true;
	const model = ctx.model;
	if (!model?.provider || !model.id) return false;
	let resolved: string | undefined;
	try {
		resolved = resolveModelCandidate(explicit, ctx.modelRegistry.getAvailable().map(toModelInfo), model.provider);
	} catch {
		return false;
	}
	if (!resolved) return false;
	const { baseModel } = splitKnownThinkingSuffix(resolved);
	const slash = baseModel.indexOf("/");
	if (slash <= 0 || slash === baseModel.length - 1) return false;
	return baseModel.slice(0, slash) === model.provider && baseModel.slice(slash + 1) === model.id;
}

/** The tracked parent session id, or undefined when this event belongs to another session. */
function parentSessionId(state: SubagentState, ctx: ExtensionContext): string | undefined {
	const tracked = state.currentSessionId;
	if (!tracked) return undefined;
	try {
		return resolveCurrentSessionId(ctx.sessionManager) === tracked ? tracked : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Register the parent-only capture. `context` carries the AgentMessage[] that
 * became the provider messages; `before_provider_request` carries the payload
 * the provider actually saw. Only when both belong to the tracked parent session
 * and every decoder succeeds is the single slot replaced.
 */
export function registerProviderContextCapture(pi: ExtensionAPI, state: SubagentState): void {
	// SAFETY: pi.on is overloaded by event name; narrow it to the four handlers this module registers.
	const onCaptureEvent = pi.on as unknown as (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => void;
	let pending: { sessionId: string; messages: Message[] } | undefined;

	onCaptureEvent("context", (event, ctx) => {
		const sessionId = parentSessionId(state, ctx);
		if (!sessionId || !isRecord(event) || !Array.isArray(event.messages)) {
			pending = undefined;
			return;
		}
		try {
			// SAFETY: context events carry AgentMessage[]; convertToLlm is pi's own conversion.
			pending = { sessionId, messages: convertToLlm(event.messages as Parameters<typeof convertToLlm>[0]) };
		} catch {
			pending = undefined;
		}
	});

	onCaptureEvent("before_provider_request", (event, ctx) => {
		const sessionId = parentSessionId(state, ctx);
		if (!sessionId || !pending || pending.sessionId !== sessionId || !isRecord(event)) return;
		const payload: unknown = event.payload;
		const systemPrompt = decodeSystemPrompt(payload);
		const tools = decodeTools(payload);
		if (systemPrompt === undefined || tools === undefined) return;
		const model = ctx.model;
		if (!model?.provider || !model.id || !model.api) return;
		// An undefined retention is not an undecodable request: it means the pi-ai default "short".
		const cacheRetention = decodeCacheRetention(payload);
		// SAFETY: some pi versions expose the thinking level here; it is optional diagnostics data.
		const thinkingLevel = (ctx as { getThinkingLevel?: () => string }).getThinkingLevel?.();
		const captured: CapturedProviderContext = {
			systemPrompt,
			tools,
			messages: pending.messages,
			model: { provider: model.provider, id: model.id, api: model.api },
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(cacheRetention ? { cacheRetention } : {}),
			capturedAt: Date.now(),
		};
		state.providerContextCapture = { sessionId, captured };
		pending = undefined;
	});

	onCaptureEvent("model_select", (event) => {
		const selected = isRecord(event) && isRecord(event.model) ? event.model : undefined;
		if (!selected) return;
		const captured = state.providerContextCapture?.captured;
		if (!captured) return;
		if (captured.model.provider !== selected.provider || captured.model.id !== selected.id || captured.model.api !== selected.api) {
			state.providerContextCapture = null;
			pending = undefined;
		}
	});

	onCaptureEvent("thinking_level_select", (event) => {
		const level = isRecord(event) && typeof event.level === "string" ? event.level : undefined;
		if (!level) return;
		const captured = state.providerContextCapture?.captured;
		if (!captured) return;
		// A new thinking level rewrites the parent's request prefix, so the old prefix is stale.
		if (captured.thinkingLevel !== level) state.providerContextCapture = null;
	});
}
