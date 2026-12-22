import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getHostBuiltinToolNames, resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
const MCP_SESSION_TOOL_EXCLUSIONS = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function writeAgentMcpServers(agentDir: string, mcpServers: Record<string, unknown>): void {
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers }, null, 2), "utf-8");
}

describe("child tool plan MCP builtin selections", () => {
	it("translates whole-server and exact selectors and keeps patterns out of required tools", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, { github: { command: "github-mcp" }, notion: { command: "notion-mcp" } });
			const patternPlan = resolvePiLaunchToolPlan({
				tools: ["read"],
				mcpDirectTools: ["notion"],
				cwd: projectDir,
				agentName: "browser",
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(patternPlan.effectiveMcpSelections, [
				{ selector: "notion", entry: "mcp__notion__*", discoveryTools: ["codemode"] },
			]);
			assert.deepEqual(patternPlan.effectiveMcpTools, ["mcp__notion__*"]);
			assert.deepEqual(patternPlan.mcpDiscoveryTools, ["codemode"]);
			assert.deepEqual(patternPlan.effectiveToolAllowlist, ["read", "mcp__notion__*", "codemode"]);
			// Whole-server patterns stay required; the child diagnostic matches them against
			// registered tools or a pending namespace.
			assert.deepEqual(patternPlan.requiredChildTools, ["read", "mcp__notion__*"]);
			assert.deepEqual(patternPlan.excludeTools, []);

			const exactPlan = resolvePiLaunchToolPlan({
				tools: ["read"],
				mcpDirectTools: ["github/search_repositories"],
				cwd: projectDir,
				agentName: "browser",
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(exactPlan.effectiveMcpTools, ["mcp__github__search_repositories"]);
			assert.deepEqual(exactPlan.effectiveToolAllowlist, ["read", "mcp__github__search_repositories", "codemode"]);
			assert.deepEqual(exactPlan.requiredChildTools, ["read", "mcp__github__search_repositories"]);
			assert.deepEqual(exactPlan.excludeTools, []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("adds only the discovery tools the selected exposures need, including tool_search for deferred", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-discovery-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, {
				deferred: { command: "deferred-mcp", exposure: "deferred" },
				direct: { command: "direct-mcp", exposure: "direct" },
				codemode: { command: "codemode-mcp" },
				mixed: { command: "mixed-mcp", exposure: "codemode", toolExposure: { fast: "direct", postponed: "deferred" } },
			});
			const plan = (mcpDirectTools: string[]): ReturnType<typeof resolvePiLaunchToolPlan> =>
				resolvePiLaunchToolPlan({ tools: ["read"], mcpDirectTools, cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir });

			// Deferred exposure: `tool_search`, not `codemode`.
			assert.deepEqual(plan(["deferred"]).mcpDiscoveryTools, ["tool_search"]);
			assert.deepEqual(plan(["deferred"]).effectiveToolAllowlist, ["read", "mcp__deferred__*", "tool_search"]);
			// Direct exposure: nothing extra, Pi declares the tool natively.
			assert.deepEqual(plan(["direct"]).mcpDiscoveryTools, []);
			assert.deepEqual(plan(["direct"]).effectiveToolAllowlist, ["read", "mcp__direct__*"]);
			// Default exposure: codemode only.
			assert.deepEqual(plan(["codemode"]).effectiveToolAllowlist, ["read", "mcp__codemode__*", "codemode"]);
			// Exact selectors follow `toolExposure` rather than the server exposure.
			assert.deepEqual(plan(["mixed/fast"]).effectiveToolAllowlist, ["read", "mcp__mixed__fast"]);
			assert.deepEqual(plan(["mixed/postponed"]).effectiveToolAllowlist, ["read", "mcp__mixed__postponed", "tool_search"]);
			// A whole-server pattern needs every exposure its tools can have.
			assert.deepEqual(plan(["mixed"]).mcpDiscoveryTools, ["codemode", "tool_search"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails closed when excludeTools removes the discovery tool a selection needs", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-excluded-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, {
				notion: { command: "notion-mcp" },
				deferred: { command: "deferred-mcp", exposure: "deferred" },
				direct: { command: "direct-mcp", exposure: "direct" },
			});
			assert.throws(
				() => resolvePiLaunchToolPlan({ tools: ["read"], excludeTools: ["codemode"], mcpDirectTools: ["notion"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }),
				/Agent 'browser' selects MCP tools \[mcp__notion__\*\] that Pi only reaches through 'codemode', which excludeTools removes/,
			);
			assert.throws(
				() => resolvePiLaunchToolPlan({ tools: ["read"], excludeTools: ["tool_search"], mcpDirectTools: ["deferred"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }),
				/Pi only reaches through 'tool_search'/,
			);
			// Pi compiles excludeTools entries as exact names or `*` patterns: a pattern that
			// hits a needed discovery tool must fail closed instead of silently dropping it.
			assert.throws(
				() => resolvePiLaunchToolPlan({ tools: ["read"], excludeTools: ["code*"], mcpDirectTools: ["notion"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }),
				/Agent 'browser' selects MCP tools \[mcp__notion__\*\] that Pi only reaches through 'codemode', which excludeTools removes/,
			);
			assert.throws(
				() => resolvePiLaunchToolPlan({ tools: ["read"], excludeTools: ["tool*"], mcpDirectTools: ["deferred"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }),
				/Pi only reaches through 'tool_search'/,
			);
			// A direct-exposure selection needs no discovery tool, so excluding one is harmless.
			assert.deepEqual(
				resolvePiLaunchToolPlan({ tools: ["read"], excludeTools: ["codemode", "tool_search"], mcpDirectTools: ["direct"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }).effectiveToolAllowlist,
				["read", "mcp__direct__*"],
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("matches excludeTools patterns against MCP selections and declared builtins", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-exclude-pattern-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, { github: { command: "github-mcp" }, notion: { command: "notion-mcp" } });
			// A pattern matching a selected MCP entry drops the selection exactly like an exact exclude.
			const dropped = resolvePiLaunchToolPlan({
				tools: ["read", "bash"],
				excludeTools: ["ba*", "mcp__github__*"],
				mcpDirectTools: ["github/search_repositories"],
				cwd: projectDir,
				agentName: "browser",
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(dropped.effectiveMcpSelections, []);
			assert.deepEqual(dropped.effectiveMcpTools, []);
			assert.deepEqual(dropped.effectiveToolAllowlist, ["read"]);
			assert.deepEqual(dropped.requiredChildTools, ["read"]);
			// The no-MCP allowlist closure still runs once the selection is dropped.
			assert.deepEqual(dropped.excludeTools, [
				"ba*",
				"mcp__github__*",
				"mcp__*",
				"list_mcp_resources",
				"list_mcp_resource_templates",
				"read_mcp_resource",
			]);

			// A wildcard exclusion of every MCP entry still drops a whole-server selection and
			// keeps the intentional resource-tool closure while deduplicating `mcp__*`.
			const allMcp = resolvePiLaunchToolPlan({
				tools: ["read"],
				excludeTools: ["mcp__*"],
				mcpDirectTools: ["notion"],
				cwd: projectDir,
				agentName: "browser",
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(allMcp.effectiveMcpSelections, []);
			assert.deepEqual(allMcp.effectiveToolAllowlist, ["read"]);
			assert.deepEqual(allMcp.excludeTools, ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("excludes every MCP tool from an explicit allowlist that names no MCP selector", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-closure-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, { notion: { command: "notion-mcp" } });
			const withoutMcp = resolvePiLaunchToolPlan({ tools: ["read"], cwd: projectDir, mcpAgentDir: agentDir });
			assert.deepEqual(withoutMcp.excludeTools, MCP_SESSION_TOOL_EXCLUSIONS);
			// No MCP selector: no discovery tool is added, so codemode/tool_search stay unloaded for MCP access.
			assert.deepEqual(withoutMcp.mcpDiscoveryTools, []);
			assert.deepEqual(withoutMcp.effectiveToolAllowlist, ["read"]);

			const ceilingOnly = resolvePiLaunchToolPlan({
				cwd: projectDir,
				capabilityCeiling: { version: 1, allowedTools: ["read"], denyExtensions: false, sources: ["test"] },
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(ceilingOnly.excludeTools, MCP_SESSION_TOOL_EXCLUSIONS);

			const ambient = resolvePiLaunchToolPlan({ cwd: projectDir, mcpAgentDir: agentDir });
			assert.deepEqual(ambient.excludeTools, []);
			assert.deepEqual(ambient.requiredChildTools, []);

			const deduped = resolvePiLaunchToolPlan({
				tools: ["read"],
				excludeTools: ["mcp__*", "read"],
				cwd: projectDir,
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(deduped.excludeTools, ["mcp__*", "read", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("passes a raw mcp__* allowlist pattern through without MCP exclusions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-raw-pattern-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, { notion: { command: "notion-mcp" }, github: { command: "github-mcp" } });
			const raw = resolvePiLaunchToolPlan({
				tools: ["read", "codemode", "tool_search", "mcp__*"],
				cwd: projectDir,
				agentName: "browser",
				mcpAgentDir: agentDir,
			});
			assert.deepEqual(raw.effectiveToolAllowlist, ["read", "codemode", "tool_search", "mcp__*"]);
			assert.deepEqual(raw.requiredChildTools, ["read", "codemode", "tool_search", "mcp__*"]);
			assert.deepEqual(raw.effectiveMcpSelections, []);
			assert.deepEqual(raw.effectiveMcpTools, []);
			assert.deepEqual(raw.mcpDiscoveryTools, []);
			// The raw mcp__ entry is the MCP allowlist filter: the no-MCP closure must not run.
			assert.deepEqual(raw.excludeTools, []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails closed when Pi's builtin mcp extension does not provide the selected server", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-plan-mcp-missing-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeAgentMcpServers(agentDir, { notion: { command: "notion-mcp", enabled: false } });
			assert.throws(
				() => resolvePiLaunchToolPlan({
					tools: ["read"],
					mcpDirectTools: ["runtime-only/search"],
					cwd: projectDir,
					agentName: "browser",
					mcpAgentDir: agentDir,
				}),
				/Agent 'browser' selects MCP tools that Pi's builtin mcp extension cannot provide: runtime-only\/search: server 'runtime-only' is not defined.*pi mcp add/,
			);
			assert.throws(
				() => resolvePiLaunchToolPlan({
					tools: ["read"],
					mcpDirectTools: ["notion/search"],
					cwd: projectDir,
					agentName: "browser",
					mcpAgentDir: agentDir,
				}),
				/server 'notion' is disabled/,
			);
			writeAgentMcpServers(agentDir, { hidden: { command: "hidden-mcp", exposure: "hidden" } });
			assert.throws(
				() => resolvePiLaunchToolPlan({ tools: ["read"], mcpDirectTools: ["hidden"], cwd: projectDir, agentName: "browser", mcpAgentDir: agentDir }),
				/server 'hidden' has exposure 'hidden'/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("child tool plan host builtin intersection", () => {
	it("keeps wrapped core slots regardless of source, including read for lazy skills", () => {
		for (const source of ["builtin", "auto", "extension", "custom", undefined]) {
			const hostAvailableBuiltins = getHostBuiltinToolNames({ getAllTools: () => [
				...["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"].map((name) => ({ name, sourceInfo: source ? { source } : undefined })),
				{ name: "ipython", sourceInfo: { source: "builtin" } },
				{ name: "parent_only", sourceInfo: { source: "extension" } },
			] });
			assert.deepEqual(hostAvailableBuiltins, ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "ipython"]);
			const plan = resolvePiLaunchToolPlan({ tools: ["bash"], requireReadTool: true, hostAvailableBuiltins });
			assert.deepEqual(plan.requiredChildTools, ["read", "bash"]);
			assert.deepEqual(plan.unavailableHostBuiltins, []);
		}
	});

	it("preserves arbitrary non-core requirements without inferring their child providers", () => {
		const tools = ["read", "fixture_search", "__proto__", "ipython"];
		for (const configuration of [
			{},
			{ capabilityCeiling: { version: 1 as const, denyExtensions: true, sources: ["test"] } },
		]) {
			const plan = resolvePiLaunchToolPlan({ tools, hostAvailableBuiltins: ["bash"], ...configuration });
			assert.deepEqual(plan.effectiveToolAllowlist, tools.slice(1));
			assert.deepEqual(plan.requiredChildTools, tools.slice(1));
			assert.deepEqual(plan.unavailableHostBuiltins, ["read"]);
		}
		const restricted = resolvePiLaunchToolPlan({
			tools, hostAvailableBuiltins: ["read"], excludeTools: ["__proto__"],
			capabilityCeiling: { version: 1, allowedTools: ["fixture_search", "__proto__"], sources: ["test"] },
		});
		assert.deepEqual(restricted.effectiveToolAllowlist, ["fixture_search"]);
		assert.deepEqual(restricted.requiredChildTools, ["fixture_search"]);
		for (const restriction of [{ tools: [] }, { capabilityCeiling: { version: 1 as const, allowedTools: [], sources: ["test"] } }]) {
			const empty = resolvePiLaunchToolPlan({ tools, hostAvailableBuiltins: ["read"], ...restriction });
			assert.deepEqual(empty.effectiveToolAllowlist, []);
			assert.deepEqual(empty.requiredChildTools, []);
		}
	});


	it("intersects declared tools with host-available builtins", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "find", "ls", "bash"],
			hostAvailableBuiltins: ["ipython", "bash"],
		});
		assert.deepEqual(plan.declaredBuiltinTools, ["bash"]);
		assert.deepEqual(plan.unavailableHostBuiltins, ["read", "grep", "find", "ls"]);
		assert.deepEqual(plan.effectiveToolAllowlist, ["bash"]);
	});

	it("keeps requested native coordination tools through host builtin filtering", () => {
		const tools = ["read", "bg_wait"];
		const plan = resolvePiLaunchToolPlan({ tools, hostAvailableBuiltins: ["read"] });
		assert.deepEqual(plan.effectiveToolAllowlist, tools);
		assert.deepEqual(plan.requiredChildTools, ["read", "bg_wait"]);
		assert.deepEqual(plan.unavailableHostBuiltins, []);
	});

	it("rejects agents that request the removed subagent tool", () => {
		assert.throws(() => resolvePiLaunchToolPlan({ tools: ["read", "subagent"] }), /'subagent', which was removed/);
	});


	it("keeps all tools when host provides them", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "bash"],
			hostAvailableBuiltins: ["read", "grep", "bash", "write", "find"],
		});
		assert.deepEqual(plan.declaredBuiltinTools, ["read", "grep", "bash"]);
		assert.deepEqual(plan.unavailableHostBuiltins, []);
	});

	it("works without hostAvailableBuiltins (standard Pi hosts)", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "find", "ls"],
		});
		assert.deepEqual(plan.declaredBuiltinTools, ["read", "grep", "find", "ls"]);
		assert.deepEqual(plan.unavailableHostBuiltins, []);
	});

	it("fails when requireReadTool is true but host does not provide read", () => {
		assert.throws(
			() => resolvePiLaunchToolPlan({
				tools: ["bash"],
				requireReadTool: true,
				hostAvailableBuiltins: ["ipython", "bash"],
				agentName: "oracle",
			}),
			/Host runtime does not provide required tool 'read' for agent 'oracle'/,
		);
		assert.throws(
			() => resolvePiLaunchToolPlan({
				tools: ["bash"],
				requireReadTool: true,
				hostAvailableBuiltins: ["bash"],
			}),
			/Host runtime does not provide required tool 'read'/,
		);
	});

	it("includes unavailableHostBuiltins in capability audit", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "bash"],
			hostAvailableBuiltins: ["bash"],
			capabilityCeiling: {
				version: 1,
				allowedTools: ["read", "bash"],
				denyExtensions: false,
				sources: ["test"],
			},
		});
		assert.deepEqual(plan.capabilityAudit?.unavailableHostBuiltins, ["read"]);
	});

	it("respects both capability ceiling and host availability", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "bash", "write"],
			hostAvailableBuiltins: ["read", "grep", "bash"],
			capabilityCeiling: {
				version: 1,
				allowedTools: ["read", "bash"],
				denyExtensions: false,
				sources: ["test"],
			},
		});
		assert.deepEqual(plan.declaredBuiltinTools, ["read", "bash"]);
		assert.deepEqual(plan.unavailableHostBuiltins, []);
	});

	it("tracks tools removed by host even when ceiling allows them", () => {
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "bash"],
			hostAvailableBuiltins: ["bash"],
			capabilityCeiling: {
				version: 1,
				allowedTools: ["read", "grep", "bash"],
				denyExtensions: false,
				sources: ["test"],
			},
		});
		assert.deepEqual(plan.declaredBuiltinTools, ["bash"]);
		assert.deepEqual(plan.unavailableHostBuiltins, ["read", "grep"]);
	});
});

describe("production launch path supplies hostAvailableBuiltins", () => {
	it("buildInProcessChildLaunch passes hostAvailableBuiltins to tool plan resolution", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-launch-builtins-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = cwd;
		try {
			const launch = buildInProcessChildLaunch({
				host: "runner",
				cwd,
				childAgentName: "test-agent",
				childIndex: 0,
				sessionEnabled: false,
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				tools: ["read", "grep", "bash"],
				hostAvailableBuiltins: ["ipython", "bash"],
			});
			assert.deepEqual(launch.toolPlan.declaredBuiltinTools, ["bash"]);
			assert.deepEqual(launch.toolPlan.unavailableHostBuiltins, ["read", "grep"]);
			assert.deepEqual(launch.toolPlan.effectiveToolAllowlist, ["bash"]);
			assert.deepEqual(launch.warnings, [
				"Agent 'test-agent': host runtime tool availability omitted [read, grep]. Requested tool names: [read, grep, bash]; effective tool allowlist: [bash]. This is a non-fatal tool-plan diagnostic, not verification of the child's runtime tool menu.",
			]);
			assert.throws(
				() => buildInProcessChildLaunch({
					host: "runner",
					cwd,
					childAgentName: "scout",
					childIndex: 0,
					sessionEnabled: false,
					inheritProjectContext: false,
					inheritGlobalContext: false,
					inheritSkills: false,
					tools: ["read", "grep", "bash"],
					hostAvailableBuiltins: ["ipython", "bash"],
				}),
				/Agent 'scout': tool contract could not be satisfied.*permitted required repository tools \[read, grep\].*workflow infrastructure failure/,
			);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("getHostBuiltinToolNames extracts builtin tools from ExtensionAPI", () => {
		const mockPi = {
			getAllTools: () => [
				{ name: "read", sourceInfo: { source: "builtin" } },
				{ name: "bash", sourceInfo: { source: "auto" } },
				{ name: "custom-auto-tool", sourceInfo: { source: "auto" } },
				{ name: "custom-tool", sourceInfo: { source: "extension", path: "/ext/tool.ts" } },
				{ name: "mcp-tool", sourceInfo: { source: "mcp" } },
			],
		};
		const builtins = getHostBuiltinToolNames(mockPi);
		assert.deepEqual(builtins, ["read", "bash"]);
	});

	it("getHostBuiltinToolNames returns undefined on failure or empty results", () => {
		const throwingPi = {
			getAllTools: () => { throw new Error("Not available"); },
		};
		assert.equal(getHostBuiltinToolNames(throwingPi), undefined);

		const emptyPi = {
			getAllTools: () => [],
		};
		assert.equal(getHostBuiltinToolNames(emptyPi), undefined);

		const noBuiltinsPi = {
			getAllTools: () => [
				{ name: "custom-tool", sourceInfo: { source: "extension" } },
			],
		};
		assert.equal(getHostBuiltinToolNames(noBuiltinsPi), undefined);
	});
});
