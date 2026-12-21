import type { Message } from "@earendil-works/pi-ai";
import type {
	FileMutationEffect,
	SettlementDiagnostic,
	TrackedMutationEvidence,
} from "../../shared/types.ts";
import { isMutatingTool } from "./long-running-guard.ts";

export interface CompletionEvidencePlan {
	mutationExpected: boolean;
	mutationAttempted: boolean;
	fileMutation: FileMutationEffect;
}

export function planCompletionEvidence(input: {
	mutationCapable: boolean;
	mutationAttemptObserved: boolean;
	mutationEvidence?: TrackedMutationEvidence;
	message?: string;
}): CompletionEvidencePlan {
	return {
		mutationExpected: input.mutationCapable,
		mutationAttempted: input.mutationAttemptObserved,
		fileMutation: {
			status: input.mutationAttemptObserved ? "observed" : "not-applicable",
			expected: input.mutationCapable,
			attempted: input.mutationAttemptObserved,
			...(input.message ? { message: input.message } : {}),
			...(input.mutationEvidence ? { evidence: input.mutationEvidence } : {}),
		},
	};
}

// Cursor native edit/write often land as thinking traces (inactive_trace /
// transcript_trace) rather than toolCall parts when native tool replay is off
// or the tool is inactive in context. Match pi-cursor-sdk display labels.
const CURSOR_FILE_MUTATION_THINKING =
	/(?:^|\n)\s*Cursor (?:edit|write)\s*:/i;

function hasCheckpointMutationEvidence(message: Message): boolean {
	const record = message as unknown as {
		role?: string;
		type?: string;
		customType?: unknown;
		data?: unknown;
		details?: unknown;
	};
	if ((record.role !== "custom" && record.type !== "custom") || record.customType !== "pi-checkpoint") return false;
	const details = typeof record.details === "object" && record.details !== null && !Array.isArray(record.details)
		? record.details as Record<string, unknown>
		: undefined;
	const data = typeof record.data === "object" && record.data !== null && !Array.isArray(record.data)
		? record.data as Record<string, unknown>
		: typeof details?.beforeCommit === "string" || typeof details?.afterCommit === "string"
			? details
			: details?.data && typeof details.data === "object" && !Array.isArray(details.data)
				? details.data as Record<string, unknown>
				: undefined;
	return typeof data?.beforeCommit === "string"
		&& typeof data.afterCommit === "string"
		&& data.beforeCommit !== data.afterCommit;
}

/** Transcript-side mutation evidence the live tool-event stream can miss: checkpoint commit pairs, Cursor thinking traces, and replayed tool calls. */
export function hasTranscriptMutationEvidence(messages: readonly Message[]): boolean {
	for (const message of messages) {
		if (hasCheckpointMutationEvidence(message)) return true;
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "thinking" && CURSOR_FILE_MUTATION_THINKING.test(part.thinking)) return true;
			if (part.type !== "toolCall") continue;
			const args = typeof part.arguments === "object" && part.arguments !== null && !Array.isArray(part.arguments)
				? part.arguments as Record<string, unknown>
				: {};
			if (isMutatingTool(part.name, args)) return true;
		}
	}
	return false;
}

export function projectSettlementDiagnostic(
	plan: Pick<CompletionEvidencePlan, "mutationExpected" | "mutationAttempted">,
	input: {
		terminalFailed: boolean;
		finalTextPresent: boolean;
		mutationObserved: boolean;
		requiredOutput?: SettlementDiagnostic["requiredOutput"];
		afterCompactionSettlement?: boolean;
	},
): SettlementDiagnostic | undefined {
	if (!input.terminalFailed) return undefined;
	return {
		finalTextPresent: input.finalTextPresent,
		mutation: {
			expected: plan.mutationExpected,
			attempted: plan.mutationAttempted,
			observed: input.mutationObserved,
		},
		...(input.requiredOutput ? { requiredOutput: input.requiredOutput } : {}),
		afterCompactionSettlement: input.afterCompactionSettlement === true,
	};
}
