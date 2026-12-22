/**
 * Child tool plan: which builtin tools, MCP tools, runtime hooks, and extension
 * files a child launch gets, and how that resolution is reported. Both the
 * foreground path and the async runner build their session launch from this.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	formatUnresolvedMcpBuiltinSelectors,
	mcpDiscoveryToolsForSelections,
	resolveMcpBuiltinToolSelectors,
	toolPatternRegExp,
	type McpBuiltinToolSelection,
	type McpDiscoveryTool,
} from "./mcp-builtin-tools.ts";
import {
	TEMP_ROOT_DIR,
	type JsonSchemaObject,
	type LaunchResolvedChildExtensions,
} from "../../shared/types.ts";
import { THINKING_LEVELS } from "../../shared/model-info.ts";
import { getAgentDir } from "../../shared/utils.ts";
import type { PermissionRules } from "./permissions.ts";
import { snapshotRequiredChildExtensions, type RequiredChildExtensionSnapshot } from "../../shared/required-child-extensions.ts";
import {
	capabilityCeilingAgentRestrictionSources,
	intersectSubagentCapabilityCeilings,
	isAgentAllowedByCapabilityCeiling,
	type ResolvedSubagentCapabilityCeiling,
	type SubagentCapabilityAudit,
} from "./capability-ceiling.ts";

const MAX_LAUNCH_RESOLVED_EXTENSION_IDS = 32;
const PROMPT_RUNTIME_EXTENSION_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	`subagent-prompt-runtime${path.extname(fileURLToPath(import.meta.url))}`,
);
const FAST_MODE_EXTENSION_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	`fast-mode-extension${path.extname(fileURLToPath(import.meta.url))}`,
);
const SUBAGENT_RUNTIME_EXTENSION_PATHS = new Set([
	PROMPT_RUNTIME_EXTENSION_PATH,
	FAST_MODE_EXTENSION_PATH,
].map((extensionPath) => path.normalize(extensionPath)));

/** True for the extension files pi-cciotti itself installs in child sessions. */
export function isSubagentRuntimeExtensionPath(extensionPath: string): boolean {
	return SUBAGENT_RUNTIME_EXTENSION_PATHS.has(path.normalize(extensionPath));
}
const FAST_MODE_ALLOWED_MODELS = new Set([
	"openai-codex/gpt-5.6-luna",
	"openai-codex/gpt-5.6-sol",
]);
const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;
const PI_BUILTIN_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const REPOSITORY_INSPECTION_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell"]);
/**
 * Pi core only filters MCP tools when the allowlist is empty or names an `mcp__`
 * entry; an explicit allowlist without one leaves every MCP tool reachable
 * through codemode and tool search, including the shared resource tools.
 */
const MCP_SESSION_TOOL_EXCLUSIONS = [
	"mcp__*",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
] as const;
const REVIEW_OR_SCOUT_AGENT_PATTERN = /\b(?:reviewer|scout)\b/i;

export function isReviewOrScoutLaneAgent(agentName: string | undefined): boolean {
	return typeof agentName === "string" && REVIEW_OR_SCOUT_AGENT_PATTERN.test(agentName);
}

export function missingPermittedRepositoryInspectionTools(
	unavailableHostBuiltins: readonly string[],
	excludeTools: readonly string[] = [],
): string[] {
	const excluded = toolNameMatcher(excludeTools);
	return unavailableHostBuiltins.filter((tool) => REPOSITORY_INSPECTION_TOOLS.has(tool) && !excluded(tool));
}

/** Pi core's excludeTools matching: exact names plus `*` patterns (`createToolNameMatcher`). */
function toolNameMatcher(entries: readonly string[]): (name: string) => boolean {
	const exact = new Set(entries.filter((entry) => !entry.includes("*")));
	const patterns = entries.filter((entry) => entry.includes("*")).map(toolPatternRegExp);
	return (name) => exact.has(name) || patterns.some((pattern) => pattern.test(name));
}

export function formatReviewLaneToolContractFailure(input: {
	agentName?: string;
	missingTools: readonly string[];
	requestedTools?: readonly string[];
	effectiveTools: readonly string[];
	ceilingSources?: readonly string[];
	excludeTools?: readonly string[];
}): string {
	const subject = input.agentName ? `Agent '${input.agentName}'` : "Subagent";
	return [
		`${subject}: tool contract could not be satisfied; host runtime does not provide permitted required repository tools [${input.missingTools.join(", ")}].`,
		`Requested tool names: ${input.requestedTools ? `[${input.requestedTools.join(", ")}]` : "not explicitly specified"}; effective tool allowlist: [${input.effectiveTools.join(", ")}].`,
		...(input.ceilingSources?.length ? [`Active capability ceiling sources: [${input.ceilingSources.join(", ")}].`] : []),
		...(input.excludeTools?.length ? [`Explicit excludeTools: [${input.excludeTools.join(", ")}].`] : []),
		"This is a workflow infrastructure failure, not a completed review/scout result.",
	].join(" ");
}

export function deriveForkPromptCacheKey(parentSessionId: string | undefined): string | undefined {
	const parent = parentSessionId?.trim();
	if (!parent) return undefined;
	const digest = createHash("sha256").update(parent).digest("hex").slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH - "pi-fork:".length);
	return `pi-fork:${digest}`;
}

export function applyThinkingSuffix(
	model: string | undefined,
	thinking: string | false | undefined,
	replaceExisting = false,
): string | undefined {
	if (!model || !thinking) return model;
	const colonIdx = model.lastIndexOf(":");
	if (
		colonIdx !== -1 &&
		THINKING_LEVELS.some((level) => level === model.substring(colonIdx + 1))
	) {
		return replaceExisting ? `${model.slice(0, colonIdx)}:${thinking}` : model;
	}
	return `${model}:${thinking}`;
}

function stripThinkingSuffix(model: string): string {
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx === -1) return model;
	return THINKING_LEVELS.some((level) => level === model.substring(colonIdx + 1))
		? model.slice(0, colonIdx)
		: model;
}

function resolveFastModeExtension(input: Pick<ResolvePiLaunchToolPlanInput, "fast" | "model" | "modelCandidates" | "agentName">): string[] {
	if (!input.fast) return [];
	const candidates = (input.modelCandidates?.length ? input.modelCandidates : input.model ? [input.model] : [])
		.map(stripThinkingSuffix);
	if (candidates.length === 0) {
		throw new Error(`fast mode requires an explicit supported native OpenAI-Codex model${input.agentName ? ` for agent '${input.agentName}'` : ""}.`);
	}
	const unsupported = candidates.filter((model) => !FAST_MODE_ALLOWED_MODELS.has(model));
	if (unsupported.length > 0) {
		throw new Error(`fast mode supports only ${[...FAST_MODE_ALLOWED_MODELS].join(", ")}; unsupported model${unsupported.length === 1 ? "" : "s"}: ${unsupported.join(", ")}.`);
	}
	return [FAST_MODE_EXTENSION_PATH];
}

export interface ResolvePiLaunchToolPlanInput {
	tools?: string[];
	excludeTools?: string[];
	extensions?: string[];
	subagentOnlyExtensions?: string[];
	requiredExtensions?: RequiredChildExtensionSnapshot;
	mcpDirectTools?: string[];
	cwd?: string;
	requireReadTool?: boolean;
	structuredOutput?:
		| boolean
		| {
				schema: JsonSchemaObject;
				schemaPath: string;
				outputPath: string;
		  };
	fast?: boolean;
	model?: string;
	modelCandidates?: readonly string[];
	capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	inheritedCapabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	agentName?: string;
	permissionRules?: PermissionRules;
	/** Agent dir holding Pi's builtin `mcp.json` and `trust.json`; defaults to `getAgentDir()`. */
	mcpAgentDir?: string;
	/**
	 * When provided, child tool plans intersect known Pi core tool slots with
	 * this set. Core tools the agent declares but the host does not provide are
	 * omitted with a non-fatal warning (tracked in `unavailableHostBuiltins`).
	 * Review/scout lanes fail closed when a requested, still-permitted
	 * repository inspection tool is among those host omissions. Intentionally
	 * empty or ceiling-restricted allowlists are not a minimum-tool contract.
	 * Non-core names remain allowed and are validated in the child's registry.
	 */
	hostAvailableBuiltins?: readonly string[];
}

export interface PiLaunchToolPlan {
	capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	requestedBuiltinTools: string[];
	declaredBuiltinTools: string[];
	excludeTools: string[];
	toolExtensionPaths: string[];
	resolvedMcpSelections: McpBuiltinToolSelection[];
	effectiveMcpSelections: McpBuiltinToolSelection[];
	effectiveMcpTools: string[];
	/** Pi discovery tools (`codemode`, `tool_search`) the effective MCP selections need to be reachable. */
	mcpDiscoveryTools: McpDiscoveryTool[];
	explicitToolAllowlist: boolean;
	internalTools: string[];
	effectiveToolAllowlist: string[];
	requiredChildTools: string[];
	runtimeExtensions: string[];
	configuredExtensions: string[];
	requiredExtensions: RequiredChildExtensionSnapshot;
	extensionArgs: string[];
	disableAmbientExtensions: boolean;
	capabilityAudit?: SubagentCapabilityAudit;
	/** Non-fatal launch warnings; they do not change behavior. */
	warnings: string[];
	/** Builtin tools the agent declared but the host runtime does not provide. */
	unavailableHostBuiltins: string[];
}

function extensionIdentifier(value: string): string {
	return `sha256:${createHash("sha256").update(path.normalize(value.trim())).digest("hex").slice(0, 16)}`;
}

function boundedExtensionIdentifiers(values: string[]): {
	ids: string[];
	omitted: number;
} {
	const ids = [...new Set(values.map(extensionIdentifier))];
	return {
		ids: ids.slice(0, MAX_LAUNCH_RESOLVED_EXTENSION_IDS),
		omitted: Math.max(0, ids.length - MAX_LAUNCH_RESOLVED_EXTENSION_IDS),
	};
}

function hasPermissionRules(rules: PermissionRules | undefined): boolean {
	return rules !== undefined && Object.keys(rules).length > 0;
}

export function projectLaunchResolvedChildExtensions(
	toolPlan: Pick<
		PiLaunchToolPlan,
		| "runtimeExtensions"
		| "configuredExtensions"
		| "requiredExtensions"
		| "extensionArgs"
		| "disableAmbientExtensions"
	>,
): LaunchResolvedChildExtensions {
	const runtime = boundedExtensionIdentifiers(toolPlan.runtimeExtensions);
	const configured = boundedExtensionIdentifiers(toolPlan.configuredExtensions);
	const effective = boundedExtensionIdentifiers(toolPlan.extensionArgs);
	return {
		version: 1,
		source: "launch-resolved",
		disableAmbientExtensions: toolPlan.disableAmbientExtensions,
		runtime: runtime.ids,
		configured: configured.ids,
		required: toolPlan.requiredExtensions.map(({ id }) => id),
		effective: effective.ids,
		omitted: {
			runtime: runtime.omitted,
			configured: configured.omitted,
			required: 0,
			effective: effective.omitted,
		},
	};
}

/**
 * Resolve the permission-system extension entry point when installed.
 * Returns the absolute path to the extension's main module, or undefined
 * when the package is not installed. Callers can check `autoInject` config
 * to decide whether to include it in child sessions.
 */
export function resolvePermissionSystemExtension(): string | undefined {
	const agentDir = getAgentDir();
	const candidates = [
		// npm-scoped package (most common)
		path.join(
			agentDir,
			"npm",
			"node_modules",
			"@gotgenes",
			"pi-permission-system",
		),
		// direct extension directory (some layouts)
		path.join(agentDir, "extensions", "pi-permission-system"),
	];
	const errors: Error[] = [];
	for (const extDir of candidates) {
		if (!fs.existsSync(extDir)) continue;
		const pkgPath = path.join(extDir, "package.json");
		if (!fs.existsSync(pkgPath)) {
			errors.push(new Error(`Permission-system package manifest is missing at ${pkgPath}.`));
			continue;
		}
		try {
			let pkg: { pi?: { extensions?: string[] } };
			const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("manifest root must be an object");
			}
			pkg = parsed as typeof pkg;
			const extensions = pkg.pi?.extensions;
			const entry = Array.isArray(extensions) ? extensions[0] : undefined;
			if (typeof entry !== "string" || !entry.trim()) {
				throw new Error(
					`Permission-system package manifest at ${pkgPath} must declare pi.extensions[0] as a non-empty string.`,
				);
			}
			const resolved = path.resolve(extDir, entry);
			if (fs.existsSync(resolved)) return resolved;
			throw new Error(
				`Permission-system extension entry ${JSON.stringify(entry)} in ${pkgPath} does not exist at ${resolved}.`,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push(message.startsWith("Permission-system") ? new Error(message) : new Error(`Cannot read permission-system package manifest at ${pkgPath}: ${message}`));
		}
	}
	if (errors.length > 0) throw errors[0]!;
	return undefined;
}

/**
 * Extract the names of builtin tools the host provides. Use this to pass
 * `hostAvailableBuiltins` to `resolvePiLaunchToolPlan` so child tool plans
 * intersect known core slots with what the host actually supports. Wrapped
 * core slots count regardless of source; host-specific builtins count too.
 *
 * Returns `undefined` when builtin tool discovery fails or yields nothing,
 * so callers skip the intersection (fail-safe to allowing all declared tools).
 * This handles test mocks without proper tool registration and hosts whose
 * getAllTools() throws before extensions load.
 */
export function getHostBuiltinToolNames(pi: Pick<ExtensionAPI, "getAllTools">): string[] | undefined {
	try {
		const builtins = pi
			.getAllTools()
			.filter((tool) => {
				const source = (tool.sourceInfo as { source?: string } | undefined)?.source;
				return source === "builtin" || PI_BUILTIN_TOOL_NAMES.has(tool.name);
			})
			.map((tool) => tool.name);
		return builtins.length > 0 ? builtins : undefined;
	} catch {
		return undefined;
	}
}

export function resolvePiLaunchToolPlan(
	input: ResolvePiLaunchToolPlanInput,
): PiLaunchToolPlan {
	const capabilityCeiling = intersectSubagentCapabilityCeilings(
		input.capabilityCeiling,
		input.inheritedCapabilityCeiling,
	);
	const requiredExtensions = snapshotRequiredChildExtensions(input.requiredExtensions ?? []);
	if (requiredExtensions.length > 0 && capabilityCeiling?.denyExtensions) {
		throw new Error(`Capability ceiling from ${capabilityCeiling.sources.join(", ") || "unknown source"} denies extensions but this host requires: ${requiredExtensions.map(({ id }) => id).join(", ")}.`);
	}
	// Capability ceiling `allowedTools` entries are validated literal names (no `*` patterns),
	// so exact membership is the ceiling's semantics; only Pi's excludeTools compiles patterns.
	const allowedToolSet =
		capabilityCeiling?.allowedTools === undefined
			? undefined
			: new Set(capabilityCeiling.allowedTools);
	const hostAvailableSet =
		input.hostAvailableBuiltins === undefined
			? undefined
			: new Set(input.hostAvailableBuiltins);
	const requestedBuiltinTools =
		input.tools?.filter(
			(tool) =>
				!(tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js")),
		) ?? [];
	if (input.requireReadTool && hostAvailableSet && !hostAvailableSet.has("read")) {
		const agentLabel = input.agentName ? ` for agent '${input.agentName}'` : "";
		throw new Error(
			`Host runtime does not provide required tool 'read'${agentLabel} for lazy skill loading.`,
		);
	}
	if (input.requireReadTool && allowedToolSet && !allowedToolSet.has("read")) {
		throw new Error(
			`Capability ceiling from ${capabilityCeiling?.sources.join(", ") || "unknown source"} excludes required tool 'read' for lazy skill loading.`,
		);
	}
	const ceilingFilteredBuiltinTools =
		input.tools === undefined
			? allowedToolSet
				? [...allowedToolSet]
				: []
			: (input.requireReadTool &&
				requestedBuiltinTools.length > 0 &&
				!requestedBuiltinTools.includes("read") &&
				!allowedToolSet
					? ["read", ...requestedBuiltinTools]
					: requestedBuiltinTools
				).filter((tool) => !allowedToolSet || allowedToolSet.has(tool));
	const declaredBuiltinTools = hostAvailableSet
		? ceilingFilteredBuiltinTools.filter((tool) => !PI_BUILTIN_TOOL_NAMES.has(tool) || hostAvailableSet.has(tool))
		: ceilingFilteredBuiltinTools;
	const unavailableHostBuiltins = hostAvailableSet
		? ceilingFilteredBuiltinTools.filter((tool) => PI_BUILTIN_TOOL_NAMES.has(tool) && !hostAvailableSet.has(tool))
		: [];
	const declaredExcludeTools = [...new Set((input.excludeTools ?? []).map((tool) => tool.trim()).filter(Boolean))];
	const declaredExcludeSet = new Set(declaredExcludeTools);
	// Pi compiles excludeTools entries as exact names or `*` patterns, so every exclusion
	// check below matches the same way.
	const isExcludedTool = toolNameMatcher(declaredExcludeTools);
	const effectiveDeclaredBuiltinTools = declaredBuiltinTools.filter((tool) => !isExcludedTool(tool));
	if (effectiveDeclaredBuiltinTools.includes("subagent")) {
		throw new Error("Agent tools include 'subagent', which was removed: children cannot launch subagents. Remove 'subagent' from this agent's tools.");
	}
	const toolExtensionPaths: string[] = capabilityCeiling?.denyExtensions
		? []
		: (input.tools ?? []).filter(
				(tool) =>
					!requestedBuiltinTools.includes(tool) &&
					(tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js")),
			);
	const mcpResolution = capabilityCeiling?.denyExtensions
		? { selections: [], unresolved: [], discoveryTools: [] }
		: resolveMcpBuiltinToolSelectors(input.mcpDirectTools, {
				cwd: input.cwd ?? process.cwd(),
				agentDir: input.mcpAgentDir,
			});
	if (mcpResolution.unresolved.length > 0) {
		throw new Error(formatUnresolvedMcpBuiltinSelectors(input.agentName, mcpResolution.unresolved));
	}
	const resolvedMcpSelections = mcpResolution.selections;
	const effectiveMcpSelections = resolvedMcpSelections
		.filter((selection) => !allowedToolSet || allowedToolSet.has(selection.entry))
		.filter((selection) => !isExcludedTool(selection.entry));
	const effectiveMcpTools = effectiveMcpSelections.map(
		(selection) => selection.entry,
	);
	const mcpDiscoveryTools = mcpDiscoveryToolsForSelections(effectiveMcpSelections);
	const excludedDiscoveryTools = mcpDiscoveryTools.filter((tool) => isExcludedTool(tool));
	if (excludedDiscoveryTools.length > 0) {
		const subject = input.agentName ? `Agent '${input.agentName}'` : "Subagent";
		const tools = excludedDiscoveryTools.map((tool) => `'${tool}'`).join(" and ");
		throw new Error(
			`${subject} selects MCP tools [${effectiveMcpTools.join(", ")}] that Pi only reaches through ${tools}, which excludeTools removes. `
				+ `Pi's MCP exposure model has no other path to tools exposed as codemode or deferred: remove ${tools} from excludeTools, or set the server's exposure to direct in Pi's MCP config.`,
		);
	}
	const explicitToolAllowlist =
		input.tools !== undefined ||
		(input.mcpDirectTools?.length ?? 0) > 0 ||
		allowedToolSet !== undefined;
	const internalTools = (input.structuredOutput ? ["structured_output"] : []).filter((tool) => !isExcludedTool(tool));
	// `mcpDiscoveryTools` are reachability mechanics like `internalTools`: Pi's
	// registry filter keeps them to the same allowlisted tools, so they are added
	// regardless of a capability ceiling's `allowedTools`.
	const effectiveToolAllowlist = [
		...new Set([
			...effectiveDeclaredBuiltinTools,
			...effectiveMcpTools,
			...internalTools,
			...mcpDiscoveryTools,
		]),
	];
	// An explicit allowlist that names no `mcp__` entry leaves Pi's MCP filter off,
	// so every MCP tool of every configured server would stay reachable through
	// codemode and tool search. Exclude them explicitly.
	const excludeTools = [
		...declaredExcludeTools,
		...(explicitToolAllowlist && !effectiveToolAllowlist.some((tool) => tool.startsWith("mcp__"))
			? MCP_SESSION_TOOL_EXCLUSIONS.filter((tool) => !declaredExcludeSet.has(tool))
			: []),
	];
	const requiredChildTools = explicitToolAllowlist
		? [
				...new Set([
					...(input.tools !== undefined ? effectiveDeclaredBuiltinTools : []),
					// Whole-server patterns stay required: the child diagnostic matches a pattern
					// against registered tools or a pending namespace, and fails when nothing matches.
					...effectiveMcpTools,
					...internalTools,
				]),
			]
		: [];
	const permSystemExt = capabilityCeiling?.denyExtensions
		? undefined
		: hasPermissionRules(input.permissionRules)
			? resolvePermissionSystemExtension()
			: undefined;
	if (input.fast && capabilityCeiling?.denyExtensions) throw new Error("fast mode requires a child runtime extension, but this launch denies extensions.");
	const fastModeExtensions = resolveFastModeExtension({ fast: input.fast, model: input.model, modelCandidates: input.modelCandidates, agentName: input.agentName });
	const runtimeExtensions = [
		PROMPT_RUNTIME_EXTENSION_PATH,
		...fastModeExtensions,
		...(permSystemExt ? [permSystemExt] : []),
	];
	const disableAmbientExtensions =
		capabilityCeiling?.denyExtensions === true ||
		input.extensions !== undefined;
	const warnings: string[] = [];
	// An explicit empty list disables ambient extensions, including model providers.
	if (capabilityCeiling?.denyExtensions !== true && Array.isArray(input.extensions) && input.extensions.length === 0) {
		const agentLabel = input.agentName ? ` for agent '${input.agentName}'` : "";
		warnings.push(
			`extensions: [] override${agentLabel} disables ALL ambient extensions for this child (not just "adds nothing"), `
				+ "including any model-provider extension needed to resolve a provider-qualified model. "
				+ "List the extensions this child actually needs instead of an empty array.",
		);
	}
	const configuredExtensions = capabilityCeiling?.denyExtensions
		? []
		: [
				...toolExtensionPaths,
				...(input.extensions ?? []),
				...(input.subagentOnlyExtensions ?? []),
			];
	const ordinaryExtensionArgs = disableAmbientExtensions
		? [...new Set([...runtimeExtensions, ...configuredExtensions])]
		: [
				...new Set([
					...runtimeExtensions,
					...toolExtensionPaths,
					...(input.subagentOnlyExtensions ?? []),
				]),
			];
	// Host-required paths have final precedence and cannot be removed by agent defaults or overrides.
	const extensionArgs = [...new Set([...ordinaryExtensionArgs, ...requiredExtensions.map(({ path }) => path)])];
	const requestedToolNames =
		input.tools !== undefined
			? [
					...new Set([
						...requestedBuiltinTools,
						...resolvedMcpSelections.map((selection) => selection.entry),
					]),
				]
			: undefined;
	const missingPermittedRepositoryTools = input.tools !== undefined
		? missingPermittedRepositoryInspectionTools(unavailableHostBuiltins, declaredExcludeTools)
		: [];
	if (missingPermittedRepositoryTools.length > 0 && isReviewOrScoutLaneAgent(input.agentName)) {
		throw new Error(formatReviewLaneToolContractFailure({
			agentName: input.agentName,
			missingTools: missingPermittedRepositoryTools,
			requestedTools: requestedToolNames,
			effectiveTools: effectiveToolAllowlist,
			ceilingSources: capabilityCeiling?.sources,
			excludeTools: declaredExcludeTools,
		}));
	}
	// Host pruning also happens without a ceiling (and therefore without an
	// audit). Use the existing non-fatal launch warnings rather than inventing
	// a ceiling or treating the requested allowlist as a minimum requirement.
	if (unavailableHostBuiltins.length > 0) {
		const subject = input.agentName ? `Agent '${input.agentName}'` : "Subagent";
		warnings.push(
			`${subject}: host runtime tool availability omitted [${unavailableHostBuiltins.join(", ")}]. `
				+ `Requested tool names: ${requestedToolNames ? `[${requestedToolNames.join(", ")}]` : "not explicitly specified"}; effective tool allowlist: [${effectiveToolAllowlist.join(", ")}]. `
				+ (capabilityCeiling ? `Active capability ceiling sources: [${capabilityCeiling.sources.join(", ") || "unknown source"}]. ` : "")
				+ (declaredExcludeTools.length > 0 ? `Explicit excludeTools: [${declaredExcludeTools.join(", ")}]. ` : "")
				+ "This is a non-fatal tool-plan diagnostic, not verification of the child's runtime tool menu.",
		);
	}
	const capabilityAudit = capabilityCeiling
		? ({
				ceiling: capabilityCeiling,
				...(requestedToolNames ? { requestedTools: requestedToolNames } : {}),
				effectiveTools: effectiveToolAllowlist,
				...(excludeTools.length > 0 ? { excludeTools } : {}),
				removedTools:
					requestedToolNames?.filter(
						(tool) => !effectiveToolAllowlist.includes(tool),
					) ?? [],
				internalTools,
				extensionsDenied: capabilityCeiling.denyExtensions,
				removedExtensionCount: capabilityCeiling.denyExtensions
					? (input.extensions?.length ?? 0) +
						(input.subagentOnlyExtensions?.length ?? 0) +
						(input.tools ?? []).filter(
							(tool) =>
								tool.includes("/") ||
								tool.endsWith(".ts") ||
								tool.endsWith(".js"),
						).length
					: 0,
				requestedMcpToolCount: input.mcpDirectTools?.length ?? 0,
				effectiveMcpTools,
				agentAllowed:
					input.agentName === undefined
						? true
						: isAgentAllowedByCapabilityCeiling(
								input.agentName,
								capabilityCeiling,
							),
				...(capabilityCeilingAgentRestrictionSources(capabilityCeiling)
					? {
							agentRestrictionSources:
								capabilityCeilingAgentRestrictionSources(capabilityCeiling),
						}
					: {}),
				...(unavailableHostBuiltins.length > 0 ? { unavailableHostBuiltins } : {}),
			} satisfies SubagentCapabilityAudit)
		: undefined;
	return {
		...(capabilityCeiling ? { capabilityCeiling } : {}),
		requestedBuiltinTools,
		declaredBuiltinTools,
		excludeTools,
		toolExtensionPaths,
		resolvedMcpSelections,
		effectiveMcpSelections,
		effectiveMcpTools,
		mcpDiscoveryTools,
		explicitToolAllowlist,
		internalTools,
		effectiveToolAllowlist,
		requiredChildTools,
		runtimeExtensions,
		configuredExtensions,
		requiredExtensions,
		extensionArgs,
		disableAmbientExtensions,
		warnings,
		unavailableHostBuiltins,
		...(capabilityAudit ? { capabilityAudit } : {}),
	};
}

