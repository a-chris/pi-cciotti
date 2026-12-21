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
 * Reverse-map Anthropic payload messages into pi-ai `Message[]`. The payload is
 * the full logical request pi built for the parent — after pi's own
 * transform/convert pipeline, before any provider-side thinning — so its
 * messages are the parent's whole prefix, and replaying them (rather than
 * re-deriving them from `context` events) keeps the prefix identical by content
 * and immune to pi/pi-ai pipeline drift. pi-ai may thin the wire body after
 * `onPayload` (with Anthropic message threads, `prepareThreadRequest` drops
 * `system`/`tools` and sends only the message delta), but the provider's prompt
 * cache is content-based, so the decoded prefix is what the cache holds.
 *
 * Managed-effort models (`supportsMidConvoEffort`) carry synthetic
 * `{role:"system",content:[],output_config:{effort}}` messages: one before each
 * assistant message that records its `providerThinkingLevel`, and one trailing.
 * The pre-assistant markers are recovered by reattaching the effort onto the
 * decoded assistant message (`convertMessages` re-inserts them at the same
 * positions); the trailing marker is regenerated from the replay's `reasoning`
 * option, which the replay passes from the captured thinking level.
 *
 * Fail-closed, like every decoder here: any block or message shape that cannot
 * round-trip through pi-ai's serializer rejects the whole capture.
 */
export function decodeMessages(
	payload: unknown,
	model: { provider: string; id: string; api: string },
): Message[] | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	const messages: Message[] = [];
	let pendingEffort: string | undefined;
	for (const [index, entry] of payload.messages.entries()) {
		if (!isRecord(entry) || typeof entry.role !== "string") return undefined;
		if (entry.role === "system") {
			// Synthetic managed-effort marker: empty content plus an output_config effort.
			if (Array.isArray(entry.content) && entry.content.length === 0 && isRecord(entry.output_config) && typeof entry.output_config.effort === "string") {
				if (index === payload.messages.length - 1) continue; // trailing marker: regenerated from the replay's reasoning option
				pendingEffort = entry.output_config.effort;
				continue;
			}
			return undefined; // mid-conversation system text or native tool changes: not reversible
		}
		if (entry.role === "user") {
			if (pendingEffort !== undefined) return undefined; // a marker never precedes a user message in pi-ai's output
			if (!Array.isArray(entry.content)) return undefined;
			const blocks: Record<string, unknown>[] = [];
			let toolResultBlocks: Record<string, unknown>[] | undefined;
			for (const block of entry.content) {
				if (!isRecord(block)) return undefined;
				if (block.type === "tool_result") {
					if (typeof block.tool_use_id !== "string" || !block.tool_use_id) return undefined;
					if (toolResultBlocks === undefined && blocks.length > 0) return undefined; // pi-ai groups pure tool_result user messages only
					(toolResultBlocks ??= []).push(block);
					continue;
				}
				if (toolResultBlocks !== undefined) return undefined; // text after tool_result: not a pi-ai grouping
				if (block.type === "text" && typeof block.text === "string") {
					blocks.push({ type: "text", text: block.text });
					continue;
				}
				return undefined; // images and any other block: conservative reject
			}
			if (toolResultBlocks !== undefined) {
				for (const block of toolResultBlocks) {
					// pi-ai serializes tool results as one concatenated string of its text blocks
					// (convertContentBlocks joins with "\n"); arrays only appear for images, which
					// this decoder rejects anyway. One text block round-trips to the same string.
					const content: unknown = block.content;
					if (typeof content !== "string") return undefined;
					const mapped: { type: "text"; text: string }[] = [{ type: "text", text: content }];
					messages.push({
						role: "toolResult",
						toolCallId: block.tool_use_id,
						content: mapped,
						...(block.is_error === true ? { isError: true } : {}),
					} as unknown as Message);
				}
				continue;
			}
			if (blocks.length === 0) return undefined;
			messages.push({ role: "user", content: blocks, timestamp: 0 } as unknown as Message);
			continue;
		}
		if (entry.role === "assistant") {
			if (!Array.isArray(entry.content) || entry.content.length === 0) return undefined;
			const content: Record<string, unknown>[] = [];
			for (const block of entry.content) {
				if (!isRecord(block)) return undefined;
				if (block.type === "text" && typeof block.text === "string") {
					content.push({ type: "text", text: block.text });
					continue;
				}
				if (block.type === "thinking" && typeof block.thinking === "string") {
					// pi-ai content blocks carry `thinkingSignature`; the payload names it `signature`.
					content.push({
						type: "thinking",
						thinking: block.thinking,
						...(typeof block.signature === "string" && block.signature.trim().length > 0 ? { thinkingSignature: block.signature } : {}),
					});
					continue;
				}
				if (block.type === "redacted_thinking" && typeof block.data === "string") {
					content.push({ type: "thinking", thinkingSignature: block.data, redacted: true });
					continue;
				}
				if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" && isRecord(block.input)) {
					content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.input });
					continue;
				}
				return undefined;
			}
			// SAFETY: pi-ai's AssistantMessage also carries usage/stopReason/timestamp, none of which
			// serialize to the payload; neutral defaults keep the serializer's output unchanged.
			messages.push({
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				...(pendingEffort !== undefined ? { providerThinkingLevel: pendingEffort } : {}),
			} as unknown as Message);
			pendingEffort = undefined;
			continue;
		}
		return undefined; // any other role: not reversible
	}
	if (pendingEffort !== undefined) return undefined; // a non-trailing marker never followed by its assistant message
	return messages;
}

/**
 * Recover the parent's active effort from the trailing managed-effort marker.
 * This is the byte-truth of the request's thinking level: the marker is exactly
 * what `insertThinkingLevelMessages` appended from the parent's reasoning
 * option, so deriving the replay's level from it reproduces the marker by
 * construction, regardless of which thinking level pi reported.
 */
export function decodeActiveEffort(payload: unknown): string | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	const last = payload.messages.at(-1);
	if (!isRecord(last) || last.role !== "system" || !Array.isArray(last.content) || last.content.length !== 0) return undefined;
	const effort = isRecord(last.output_config) && typeof last.output_config.effort === "string" ? last.output_config.effort : undefined;
	return effort || undefined;
}

/**
 * Invert pi-ai's `mapThinkingLevelToEffort`: the level whose mapped effort equals
 * the marker's. Falls back to the same default branch pi-ai uses for unmapped levels.
 */
export function levelForEffort(effort: string, model: { thinkingLevelMap?: Record<string, string> }): string | undefined {
	for (const [level, mapped] of Object.entries(model.thinkingLevelMap ?? {})) {
		if (mapped === effort) return level;
	}
	if (effort === "low" || effort === "minimal") return "low";
	if (effort === "medium") return "medium";
	if (effort === "high") return "high";
	if (effort === "xhigh" || effort === "max") return effort;
	return undefined;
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
		...(captured.thinkingLevel ? { thinkingLevel: captured.thinkingLevel } : {}),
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
 * Register the parent-only capture. `before_provider_request` carries the full
 * logical request pi built — after pi's transform/convert pipeline and before
 * any provider-side thinning; every decoder (system prompt, tools, messages)
 * must succeed before the single slot is replaced. pi may thin the wire body
 * after `onPayload` (Anthropic message threads drop `system`/`tools` and send
 * only the message delta; Codex's WebSocket does similarly), but the provider
 * caches the logical prefix by content, so the replay reproduces the cached
 * prefix rather than a delta wire body. This depends on pi invoking `onPayload`
 * pre-thinning: if a future pi reorders that, the payload arrives wire-shaped,
 * the decoders fail closed (the slot is kept, then expires to the preview
 * path). The `context` event is deliberately not used: its AgentMessage[]
 * predates pi's own transform/convert pipeline, so a replay built from it
 * diverges from the request pi actually sent.
 */
export function registerProviderContextCapture(pi: ExtensionAPI, state: SubagentState): void {
	// SAFETY: pi.on is overloaded by event name; narrow it to the three handlers this module registers.
	const onCaptureEvent = pi.on as unknown as (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => void;

	onCaptureEvent("before_provider_request", (event, ctx) => {
		const sessionId = parentSessionId(state, ctx);
		if (!sessionId || !isRecord(event)) return;
		const payload: unknown = event.payload;
		const systemPrompt = decodeSystemPrompt(payload);
		const tools = decodeTools(payload);
		if (systemPrompt === undefined || tools === undefined) return;
		const model = ctx.model;
		if (!model?.provider || !model.id || !model.api) return;
		const messages = decodeMessages(payload, { provider: model.provider, id: model.id, api: model.api });
		if (messages === undefined) return;
		// An undefined retention is not an undecodable request: it means the pi-ai default "short".
		const cacheRetention = decodeCacheRetention(payload);
		// The trailing effort marker is the request's byte-truth: deriving the level from it
		// regenerates every marker exactly, independent of pi exposing getThinkingLevel.
		// SAFETY: some pi versions expose the thinking level here; it is the fallback when the
		// request carries no managed-effort markers (budget-thinking models still want reasoning
		// so replayed thinking blocks are accepted).
		const ctxThinkingLevel = (ctx as { getThinkingLevel?: () => string }).getThinkingLevel?.();
		const activeEffort = decodeActiveEffort(payload);
		const thinkingLevel = activeEffort !== undefined
			? levelForEffort(activeEffort, model as { thinkingLevelMap?: Record<string, string> }) ?? ctxThinkingLevel
			: ctxThinkingLevel;
		const captured: CapturedProviderContext = {
			systemPrompt,
			tools,
			messages,
			model: { provider: model.provider, id: model.id, api: model.api },
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(cacheRetention ? { cacheRetention } : {}),
			capturedAt: Date.now(),
		};
		state.providerContextCapture = { sessionId, captured };
	});

	onCaptureEvent("model_select", (event) => {
		const selected = isRecord(event) && isRecord(event.model) ? event.model : undefined;
		if (!selected) return;
		const captured = state.providerContextCapture?.captured;
		if (!captured) return;
		if (captured.model.provider !== selected.provider || captured.model.id !== selected.id || captured.model.api !== selected.api) {
			state.providerContextCapture = null;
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
