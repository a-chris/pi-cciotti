/**
 * MCP tool selection for Pi's builtin `mcp` extension.
 *
 * Agent frontmatter keeps its `mcp:server` / `mcp:server/tool` syntax, but it now
 * targets the builtin extension's names: `mcp__<server>__<tool>` for one tool and
 * `mcp__<server>__*` for a whole server. Servers are validated fail-closed before
 * launch from Pi's own config files (`<agentDir>/mcp.json` plus, when the session
 * cwd is trusted, `<cwd>/.pi/mcp.json` — the paths core reads). The checks cover the
 * parts this translator relies on: server presence, `enabled`, transport shape
 * (`command`, or an http(s) `url`, never `sse`), `exposure`/`toolExposure` values,
 * the project override keys, the namespace-clash drop, and the project `auth` rule.
 * Field validation core applies beyond those (headers, args, oauth, ...) is left to
 * Pi: an entry it rejects defines no tools and fails closed at child start. Tool
 * names are not validated at all: they exist only once the server connects, so an
 * exact name is matched at child start and can fail there.
 *
 * Selected tools are also mapped to the discovery tool Pi needs to reach them under
 * its exposure model (`codemode` for `codemode` exposure, `tool_search` for
 * `deferred`, none for `direct`), because a child session loads builtin extensions
 * only when told to.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";

const MAX_TOOL_NAME_LENGTH = 64;
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const MCP_EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);
const MCP_EXPOSURE_ALIASES: Record<string, string> = { "codemode-deferred": "codemode" };
const DEFAULT_MCP_EXPOSURE = "codemode";

/** Pi's tools that reach MCP tools the model does not declare (see the builtin `codemode` and `tool-search` extensions). */
export const MCP_DISCOVERY_TOOLS = ["codemode", "tool_search"] as const;
export type McpDiscoveryTool = (typeof MCP_DISCOVERY_TOOLS)[number];

export interface McpBuiltinToolSelection {
	selector: string;
	entry: string;
	/** Discovery tools this entry needs to be reachable: `codemode` for codemode exposure, `tool_search` for deferred. */
	discoveryTools: McpDiscoveryTool[];
}

export interface UnresolvedMcpBuiltinSelector {
	selector: string;
	reason: string;
}

export interface ResolveMcpBuiltinToolSelectorsOptions {
	/** Session working directory: both `<cwd>/.pi/mcp.json` and the trust walk start here, as in Pi core. */
	cwd: string;
	agentDir?: string;
}

export interface ResolveMcpBuiltinToolSelectorsResult {
	selections: McpBuiltinToolSelection[];
	unresolved: UnresolvedMcpBuiltinSelector[];
	/** Union of the selections' discovery tools, in Pi's builtin order. */
	discoveryTools: McpDiscoveryTool[];
}

interface McpServerState {
	enabled: boolean;
	exposure?: string;
	toolExposure?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Trim trailing slashes in one linear pass (a `/+$/` regex rescans from every index). */
function normalizeMcpSelectors(selectors: readonly string[] | undefined): string[] {
	const normalized = new Set<string>();
	for (const selector of selectors ?? []) {
		let end = selector.length;
		while (end > 0 && selector[end - 1] === "/") end -= 1;
		const trimmed = selector.slice(0, end);
		if (trimmed) normalized.add(trimmed);
	}
	return [...normalized];
}

export function parseMcpBuiltinSelectors(selectors: readonly string[]): {
	servers: Set<string>;
	tools: Map<string, Set<string>>;
} {
	const servers = new Set<string>();
	const tools = new Map<string, Set<string>>();
	for (const item of normalizeMcpSelectors(selectors)) {
		const [server, tool] = item.split("/", 2);
		const serverName = server ?? "";
		if (tool) {
			if (!tools.has(serverName)) tools.set(serverName, new Set());
			tools.get(serverName)!.add(tool);
		} else if (serverName) {
			servers.add(serverName);
		}
	}
	return { servers, tools };
}

/**
 * `mcp__<server>__<tool>` as Pi core's `createMcpToolName` builds it: everything but
 * `[A-Za-z0-9_]` becomes `_`, names over 64 characters get a hash suffix.
 */
export function translateMcpToolName(server: string, tool: string): string {
	const name = sanitizedMcpToolName(server, tool);
	return name.length <= MAX_TOOL_NAME_LENGTH ? name : hashedMcpToolName(server, tool);
}

/** Matches every tool of one server: `mcp__<server>__*`. */
export function translateMcpServerPattern(server: string): string {
	return `${sanitizeMcpName(`mcp__${server}__`)}*`;
}

export function resolveMcpBuiltinToolSelectors(
	selectors: readonly string[] | undefined,
	options: ResolveMcpBuiltinToolSelectorsOptions,
): ResolveMcpBuiltinToolSelectorsResult {
	const normalized = normalizeMcpSelectors(selectors);
	if (normalized.length === 0) return { selections: [], unresolved: [], discoveryTools: [] };
	const servers = loadEffectiveMcpServers(options);
	const selections: McpBuiltinToolSelection[] = [];
	const unresolved: UnresolvedMcpBuiltinSelector[] = [];
	for (const selector of normalized) {
		const [rawServer, tool] = selector.split("/", 2);
		const server = rawServer ?? "";
		if (!server) {
			unresolved.push({ selector, reason: "it names no server" });
			continue;
		}
		const state = servers.get(server);
		if (!state) {
			unresolved.push({ selector, reason: `server '${server}' is not defined in Pi's builtin MCP config` });
			continue;
		}
		if (!state.enabled) {
			unresolved.push({ selector, reason: `server '${server}' is disabled` });
			continue;
		}
		if (!tool) {
			if (serverExposure(state) === "hidden") {
				unresolved.push({ selector, reason: `server '${server}' has exposure 'hidden'` });
				continue;
			}
			// A whole-server pattern selects every tool the server registers, so it needs
			// whichever discovery tool the server's configured exposures ask for.
			const discovery = new Set<McpDiscoveryTool>();
			for (const exposure of configuredServerExposures(state)) {
				for (const needed of discoveryToolsForExposure(exposure)) discovery.add(needed);
			}
			selections.push({
				selector,
				entry: translateMcpServerPattern(server),
				discoveryTools: MCP_DISCOVERY_TOOLS.filter((needed) => discovery.has(needed)),
			});
			continue;
		}
		const exposure = effectiveToolExposure(state, tool);
		if (exposure === "hidden") {
			unresolved.push({ selector, reason: `tool '${tool}' on server '${server}' has exposure 'hidden'` });
			continue;
		}
		selections.push({
			selector,
			entry: translateMcpToolName(server, tool),
			discoveryTools: discoveryToolsForExposure(exposure),
		});
	}
	return { selections, unresolved, discoveryTools: mcpDiscoveryToolsForSelections(selections) };
}

/** Union of the discovery tools the given selections need, in Pi's builtin order. */
export function mcpDiscoveryToolsForSelections(selections: readonly McpBuiltinToolSelection[]): McpDiscoveryTool[] {
	const needed = new Set<McpDiscoveryTool>();
	for (const { discoveryTools } of selections) {
		for (const tool of discoveryTools) needed.add(tool);
	}
	return MCP_DISCOVERY_TOOLS.filter((tool) => needed.has(tool));
}

export function formatUnresolvedMcpBuiltinSelectors(
	agentName: string | undefined,
	unresolved: readonly UnresolvedMcpBuiltinSelector[],
): string {
	const subject = agentName ? `Agent '${agentName}'` : "Subagent";
	const details = unresolved.map(({ selector, reason }) => `${selector}: ${reason}`).join("; ");
	return (
		`${subject} selects MCP tools that Pi's builtin mcp extension cannot provide: ${details}. `
		+ "MCP servers come from Pi's builtin MCP config (~/.pi/agent/mcp.json, plus a trusted project .pi/mcp.json); add the server with `pi mcp add`. "
		+ "Servers and their configured exposure are validated before launch, tool names cannot be: `mcp:server/tool` names the translated mcp__<server>__<tool> entry, which can only be matched after the server connects — prefer `mcp:server`."
	);
}

/** The exposure an alias stands for, or undefined when the value is not an exposure Pi accepts. */
function normalizeMcpExposure(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const resolved = MCP_EXPOSURE_ALIASES[value] ?? value;
	return MCP_EXPOSURES.has(resolved) ? resolved : undefined;
}

function serverExposure(server: McpServerState): string {
	return server.exposure ?? DEFAULT_MCP_EXPOSURE;
}

/** Exposures a server's tools can have, as Pi core's `configuredExposures` sees them before it connects. */
function configuredServerExposures(server: McpServerState): string[] {
	return [...new Set([serverExposure(server), ...Object.values(server.toolExposure ?? {})])];
}

/** Pi core's `getMcpToolExposure`: exact `toolExposure`, then the first matching `*` pattern, then the server exposure. */
function effectiveToolExposure(server: McpServerState, tool: string): string {
	const overrides = server.toolExposure ?? {};
	const exact = overrides[tool];
	if (exact !== undefined) return exact;
	for (const [pattern, exposure] of Object.entries(overrides)) {
		if (pattern.includes("*") && toolPatternRegExp(pattern).test(tool)) return exposure;
	}
	return serverExposure(server);
}

/** Pi core's `*` tool-name pattern matcher: `*` matches any characters, everything else is literal. */
export function toolPatternRegExp(pattern: string): RegExp {
	const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
	return new RegExp(`^${source}$`);
}

function discoveryToolsForExposure(exposure: string): McpDiscoveryTool[] {
	if (exposure === "codemode") return ["codemode"];
	if (exposure === "deferred") return ["tool_search"];
	return [];
}

function sanitizeMcpName(name: string): string {
	return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function sanitizedMcpToolName(server: string, tool: string): string {
	return sanitizeMcpName(`mcp__${server}__${tool}`);
}

function hashedMcpToolName(server: string, tool: string): string {
	const name = sanitizedMcpToolName(server, tool);
	const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
	return `${name.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

/** Core's namespace for a server: `mcp__<server>` with `-` replaced by `_`. */
function mcpNamespace(server: string): string {
	return `mcp__${server.replace(/-/g, "_")}`;
}

function loadEffectiveMcpServers(options: ResolveMcpBuiltinToolSelectorsOptions): Map<string, McpServerState> {
	const agentDir = options.agentDir ?? getAgentDir();
	const servers = new Map<string, McpServerState>();
	readMcpConfigFile(path.join(agentDir, "mcp.json"), "global", servers);
	if (isPiProjectTrusted(agentDir, options.cwd)) {
		readMcpConfigFile(path.join(getProjectConfigDir(options.cwd), "mcp.json"), "project", servers);
	}
	return servers;
}

/**
 * Read one Pi MCP config file with core's precedence: a full project entry replaces
 * the same-name global entry, a project override (no `command`/`url`/`type`) may
 * only set `enabled`/`exposure`/`toolExposure`, names sharing a namespace drop the
 * later entry, and project files may not use `auth`. Entries with an invalid
 * exposure are dropped, as core's validation does. Malformed input defines no
 * servers, so selectors fail closed.
 */
function readMcpConfigFile(filePath: string, scope: "global" | "project", servers: Map<string, McpServerState>): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, ""));
	} catch {
		return;
	}
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) return;
	for (const [name, entry] of Object.entries(parsed.mcpServers ?? {})) {
		if (!MCP_SERVER_NAME.test(name) || !isRecord(entry)) continue;
		if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") continue;
		if (isMcpServerOverride(entry)) {
			if (scope !== "project") continue;
			const base = servers.get(name);
			if (!base || Object.keys(entry).some((key) => !OVERRIDE_KEYS.has(key))) continue;
			const exposure = readExposureConfig({ ...base, ...entry });
			if (!exposure) continue;
			servers.set(name, {
				...base,
				...exposure,
				enabled: typeof entry.enabled === "boolean" ? entry.enabled : base.enabled,
			});
			continue;
		}
		if (!hasServerDefinition(entry)) continue;
		const exposure = readExposureConfig(entry);
		if (!exposure) continue;
		if (scope === "project" && typeof entry.url === "string" && entry.auth !== undefined) continue;
		if ([...servers.keys()].some((other) => other !== name && mcpNamespace(other) === mcpNamespace(name))) continue;
		servers.set(name, { enabled: entry.enabled !== false, ...exposure });
	}
}

/** Validate `exposure` and `toolExposure` as core does, resolving exposure aliases. */
function readExposureConfig(entry: Record<string, unknown>): Pick<McpServerState, "exposure" | "toolExposure"> | undefined {
	let exposure: string | undefined;
	if (entry.exposure !== undefined) {
		exposure = normalizeMcpExposure(entry.exposure);
		if (exposure === undefined) return undefined;
	}
	let toolExposure: Record<string, string> | undefined;
	if (entry.toolExposure !== undefined) {
		if (!isRecord(entry.toolExposure)) return undefined;
		toolExposure = {};
		for (const [tool, value] of Object.entries(entry.toolExposure)) {
			const resolved = normalizeMcpExposure(value);
			if (resolved === undefined) return undefined;
			toolExposure[tool] = resolved;
		}
	}
	return {
		...(exposure !== undefined ? { exposure } : {}),
		...(toolExposure !== undefined ? { toolExposure } : {}),
	};
}

function isMcpServerOverride(entry: Record<string, unknown>): boolean {
	return entry.command === undefined && entry.url === undefined && entry.type === undefined;
}

function hasServerDefinition(entry: Record<string, unknown>): boolean {
	const { type, url, command } = entry;
	if (type === "sse") return false;
	if (typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
		return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol);
	}
	return typeof command === "string" && (type === undefined || type === "stdio");
}

/**
 * Core's project trust for a session cwd: the nearest true/false `trust.json`
 * entry walking up parents, else `defaultProjectTrust` from the global settings
 * (`ask` in a headless session stays untrusted). Core's shortcut for a project
 * with no trust-requiring resources is `trustStore.get(cwd) ?? true`: it still
 * consults the persisted store, and only an undecided store falls back to true.
 * The project resource this decision gates is `<cwd>/.pi/mcp.json`, itself
 * trust-requiring, so the general rule applies. Session-only trust decisions
 * never reach this resolver or a child session: they are not written to
 * `trust.json`, and a child re-resolves trust from the persisted store and
 * global settings. Both the resolver's project-file read and a child session's
 * `SettingsManager` (whose `projectTrusted` defaults to `true`) use this decision.
 */
export function isPiProjectTrusted(agentDir: string, cwd: string): boolean {
	return nearestTrustDecision(agentDir, cwd) ?? defaultProjectTrusted(agentDir);
}

function nearestTrustDecision(agentDir: string, cwd: string): boolean | null {
	let data: unknown;
	try {
		data = JSON.parse(fs.readFileSync(path.join(agentDir, "trust.json"), "utf-8").replace(/^\uFEFF/, ""));
	} catch {
		return null;
	}
	if (!isRecord(data)) return null;
	let currentDir = canonicalizePath(cwd);
	for (;;) {
		for (const [key, value] of Object.entries(data)) {
			if (!pathsEqual(key, currentDir)) continue;
			if (value === true || value === false) return value;
		}
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/** Core reads `defaultProjectTrust` from the global settings: only `always` trusts an undecided project. */
function defaultProjectTrusted(agentDir: string): boolean {
	let data: unknown;
	try {
		data = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8").replace(/^\uFEFF/, ""));
	} catch {
		return false;
	}
	return isRecord(data) && data.defaultProjectTrust === "always";
}

function canonicalizePath(value: string): string {
	try {
		return fs.realpathSync(value);
	} catch {
		return path.resolve(value);
	}
}

function pathsEqual(left: string, right: string): boolean {
	const leftKey = path.resolve(left);
	const rightKey = path.resolve(right);
	return process.platform === "win32" ? leftKey.toLowerCase() === rightKey.toLowerCase() : leftKey === rightKey;
}
