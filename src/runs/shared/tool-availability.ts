export interface ChildToolDiagnostic {
	agent?: string;
	required: string[];
	available: string[];
	missing: string[];
	missingMcpDirectTools?: string[];
}

/**
 * Explain missing child tools. Foreground children run inside the parent process
 * and never load the parent's ambient extensions, so tools an ambient extension
 * registers (extension tools, provider tools) only exist for background children;
 * the diagnostic says so instead of reporting a generic gap. Pi's builtin `mcp`
 * extension loads per session, so MCP tools are not affected by the host.
 */
export function formatChildToolDiagnostic(diagnostic: ChildToolDiagnostic, options: { host?: "parent" | "runner" } = {}): string {
	const subject = diagnostic.agent ? `Agent '${diagnostic.agent}'` : "Subagent";
	const missingMcpNames = diagnostic.missingMcpDirectTools ?? [];
	const exactMcp = missingMcpNames.filter((name) => !name.includes("*"));
	const patternMcp = missingMcpNames.filter((name) => name.includes("*"));
	const missingMcp = missingMcpNames.length > 0
		? [
				...(exactMcp.length > 0
					? [
							`Missing exact MCP tool names: ${exactMcp.join(", ")}. `
								+ `Each may not exist on its server, may have a different sanitized name (mcp__<server>__<tool>, with a hash suffix on collision or an over-long name), or its server had not connected when the child started. Prefer an \`mcp:server\` selector.`,
						]
					: []),
				...(patternMcp.length > 0
					? [
							`No registered tool or pending server namespace matched the MCP selector pattern${patternMcp.length === 1 ? "" : "s"}: ${patternMcp.join(", ")}. `
								+ "Check that the server is enabled in Pi's builtin `mcp` config and can connect with its configured exposure.",
						]
					: []),
				"MCP servers come from Pi's builtin `mcp` extension config (`pi mcp add`).",
			]
		: [];
	if (options.host === "parent") {
		return [
			`${subject} ran as a foreground child, which never loads the parent's ambient extensions, and these child tools were unavailable: ${diagnostic.missing.join(", ")}.`,
			"The `tools` field is a strict allowlist; it does not load extension code.",
			...missingMcp,
			"Models from a provider extension need a background child (`async: true`), which loads the ambient extensions; MCP tools do not, because Pi's builtin `mcp` extension loads per session.",
			"For extension tools a foreground child can load, add the provider path to `subagentOnlyExtensions` (child-only), `extensions`, or as a path-like entry in `tools`, while keeping each registered tool name in `tools`.",
		].join("\n");
	}
	return [
		`${subject} requested unavailable child tools: ${diagnostic.missing.join(", ")}.`,
		"The `tools` field is a strict allowlist; it does not load extension code.",
		...missingMcp,
		"For extension tools, add the provider path to `subagentOnlyExtensions` (child-only), `extensions`, or as a path-like entry in `tools`, while keeping each registered tool name in `tools`.",
		"For builtin tools, verify the name against the installed Pi version.",
	].join("\n");
}
