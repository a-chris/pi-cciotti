import type {
	FileMutationEffect,
	SettlementDiagnostic,
	TrackedMutationEvidence,
} from "../../shared/types.ts";

export interface CompletionEvidencePlan {
	mutationExpected: boolean;
	mutationAttempted: boolean;
	fileMutation: FileMutationEffect;
}

export function planCompletionEvidence(input: {
	mutationCapable: boolean;
	mutationAttemptObserved: boolean;
	mutationEvidence?: TrackedMutationEvidence;
}): CompletionEvidencePlan {
	return {
		mutationExpected: input.mutationCapable,
		mutationAttempted: input.mutationAttemptObserved,
		fileMutation: {
			status: input.mutationAttemptObserved ? "observed" : "not-applicable",
			expected: input.mutationCapable,
			attempted: input.mutationAttemptObserved,
			...(input.mutationEvidence ? { evidence: input.mutationEvidence } : {}),
		},
	};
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
