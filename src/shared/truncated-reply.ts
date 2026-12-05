import type { Message } from "@earendil-works/pi-ai";

/** Failure text for a final reply the provider cut at the model's output limit. */
export const TRUNCATED_REPLY_ERROR = "Response was truncated: the model reached its maximum output length.";

/**
 * The last assistant turn stopped at the model's output limit, so whatever the
 * child said is a fragment: reporting it as a result hands the parent half an
 * answer with nothing marking it incomplete.
 *
 * The rule lives here because two settlement paths decide success from a
 * transcript — foreground execution and the detached runner — and they have to
 * agree, or the same child passes in one path and fails in the other.
 *
 * Only a turn that actually carried text counts. A truncated turn with nothing
 * in it has no fragment to report as the answer, and the existing diagnostics
 * already fail that run with the actionable cause (the tool error behind it, or
 * an empty response), which is more useful than naming the limit.
 *
 * A run that already produced a validated `structured_output` keeps its
 * success: that artifact is the result, and prose cut off after it does not
 * unmake it. The partial text stays in the transcript and in `finalOutput`.
 */
export function truncatedReplyError(
	messages: readonly Message[] | undefined,
	options: { structuredOutputCaptured?: boolean } = {},
): string | undefined {
	if (options.structuredOutputCaptured) return undefined;
	const lastAssistant = messages?.findLast((message) => message.role === "assistant");
	if (!lastAssistant || lastAssistant.role !== "assistant") return undefined;
	if (lastAssistant.stopReason !== "length") return undefined;
	const carriedText = Array.isArray(lastAssistant.content)
		&& lastAssistant.content.some((part) => part.type === "text" && part.text.trim().length > 0);
	return carriedText ? TRUNCATED_REPLY_ERROR : undefined;
}
