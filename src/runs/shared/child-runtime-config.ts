import type { JsonSchemaObject, ResolvedToolBudget, RunFanoutBudgetDescriptor, SubagentState } from "../../shared/types.ts";
import type { ThinkingLevel } from "../../shared/model-info.ts";
import type { NestedPathEntry } from "./nested-path.ts";
import type { ResolvedWaitToolConfig } from "../background/wait-config.ts";
import type { ChildToolDiagnostic } from "./tool-availability.ts";
import { toolPatternRegExp } from "./mcp-builtin-tools.ts";
import type { ResolvedSubagentCapabilityCeiling } from "./capability-ceiling.ts";
import type { RequiredChildExtensionSnapshot } from "../../shared/required-child-extensions.ts";

/**
 * Set in processes that host child sessions (the async runner). The extension
 * entry point registers nothing when it sees it, so an ambient copy of
 * pi-cciotti loaded into a child session stays inert.
 */
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
/** Root parent session id the parent publishes for pi-permission-system ask forwarding. */
export const SUBAGENT_PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";

export interface ChildNestedRoute {
	rootRunId: string;
	eventSink: string;
	controlInbox: string;
	capabilityToken: string;
}

export interface ChildNestedParent {
	parentRunId: string;
	parentChildIndex?: number;
	depth: number;
	path: NestedPathEntry[];
}

export interface ChildStructuredOutput {
	schema: JsonSchemaObject;
	acceptanceReport?: "optional" | "required";
	/** Receives the validated value; `acceptanceReport` is undefined when the child omitted it. */
	capture: (value: unknown, acceptanceReport: unknown | undefined) => void;
}

/**
 * Everything the child-side hooks need to know about the launch. The process
 * that hosts the child session builds it and passes it to the hooks directly.
 */
export interface ChildRuntimeConfig {
	runId?: string;
	agent?: string;
	childIndex?: number;
	sessionName?: string;
	orchestratorSessionId?: string;
	parentSessionId?: string;
	/** Route the child reports nested runs on; set only for fanout-authorized children. */
	nestedRoute?: ChildNestedRoute;
	nestedParent?: ChildNestedParent;
	runFanoutBudget?: RunFanoutBudgetDescriptor;
	capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	/** Immutable root-parent host policy propagated to nested native launches. */
	requiredExtensions?: RequiredChildExtensionSnapshot;
	thinkingCeiling?: ThinkingLevel;
	inheritProjectContext?: boolean;
	inheritGlobalContext?: boolean;
	inheritSkills?: boolean;
	forkCacheKey?: string;
	toolBudget?: ResolvedToolBudget;
	waitTool: ResolvedWaitToolConfig;
	runtimeState?: SubagentState;
	holdFinalDrain?: (held: boolean) => void;
	structuredOutput?: ChildStructuredOutput;
	requiredTools?: string[];
	mcpDirectTools?: string[];
	/** Receives the tool-availability diagnostic at every agent start; undefined when every required tool is present. */
	toolDiagnostic?: (diagnostic: ChildToolDiagnostic | undefined) => void;
	/** Receives the runtime-acknowledged extension ids when the child run ends. */
	runtimeAcknowledgements?: (ids: string[]) => void;
	fast: boolean;
}

/**
 * Whether a `*` pattern requirement can be met by a pending namespace. Tools of
 * namespace `mcp__<server>` are named `mcp__<server>__<tool>` (Pi's codemode and
 * tool_search match pending tools on that `namespace + "__"` boundary), so the
 * pattern's literal prefix before its first `*` must be compatible with it.
 */
function patternCoversPendingNamespace(pattern: string, pendingNamespaces: readonly string[]): boolean {
	const star = pattern.indexOf("*");
	if (star === -1) return false;
	const literalPrefix = pattern.slice(0, star);
	return pendingNamespaces.some((namespace) => {
		const boundary = `${namespace}__`;
		return literalPrefix.startsWith(boundary) || boundary.startsWith(literalPrefix);
	});
}

/** Compute the child tool-availability diagnostic; undefined when every required tool is present. */
export function evaluateChildToolDiagnostic(
	config: Pick<ChildRuntimeConfig, "agent" | "requiredTools" | "mcpDirectTools">,
	availableTools: string[],
	/** Pending namespace names from `pi.getPendingNamespaces()` (for example `mcp__notion`). */
	pendingNamespaces: readonly string[] = [],
): ChildToolDiagnostic | undefined {
	if (!config.requiredTools) return undefined;
	const available = new Set(availableTools);
	const patternCache = new Map<string, RegExp>();
	const matchesPattern = (pattern: string): boolean => {
		const regexp = patternCache.get(pattern) ?? toolPatternRegExp(pattern);
		patternCache.set(pattern, regexp);
		return availableTools.some((tool) => regexp.test(tool));
	};
	const missing = config.requiredTools.filter((name) => {
		if (available.has(name)) return false;
		if (!name.includes("*")) return true;
		return !matchesPattern(name) && !patternCoversPendingNamespace(name, pendingNamespaces);
	});
	if (missing.length === 0) return undefined;
	const missingMcpDirectTools = config.mcpDirectTools?.length ? missing.filter((name) => config.mcpDirectTools!.includes(name)) : [];
	return {
		...(config.agent ? { agent: config.agent } : {}),
		required: config.requiredTools,
		available: availableTools,
		missing,
		...(missingMcpDirectTools.length > 0 ? { missingMcpDirectTools } : {}),
	};
}
