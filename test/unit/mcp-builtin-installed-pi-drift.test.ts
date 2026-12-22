/**
 * Drift checks against an installed Pi package.
 *
 * Pi 1.10 does not export its MCP config loader, exposure helpers, tool-name
 * builders, or tool-name matcher, so pi-cciotti carries a pinned port of them.
 * These tests load the installed package's own modules and compare the port
 * against the real rules, so a Pi change fails here instead of diverging
 * silently. When no installed Pi package is present the tests skip, like
 * `child-session-mcp-builtin.test.ts`.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import {
	isPiProjectTrusted,
	resolveMcpBuiltinToolSelectors,
	toolPatternRegExp,
	translateMcpServerPattern,
	translateMcpToolName,
} from "../../src/runs/shared/mcp-builtin-tools.ts";

interface McpFixture {
	root: string;
	agentDir: string;
	projectDir: string;
	writeAgentMcp(config: unknown): void;
	writeRawAgentMcp(text: string): void;
	writeProjectMcp(config: unknown): void;
	writeTrust(entries: Record<string, boolean | null>): void;
	writeAgentSettings(settings: unknown): void;
	cleanup(): void;
}

function createMcpFixture(): McpFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-mcp-drift-"));
	const agentDir = path.join(root, "agent");
	const projectDir = path.join(root, "project");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(projectDir, { recursive: true });
	const writeJson = (filePath: string, value: unknown): void => {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
	};
	return {
		root,
		agentDir,
		projectDir,
		writeAgentMcp: (config) => writeJson(path.join(agentDir, "mcp.json"), config),
		writeRawAgentMcp: (text) => {
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, "mcp.json"), text, "utf-8");
		},
		writeProjectMcp: (config) => writeJson(path.join(projectDir, ".pi", "mcp.json"), config),
		writeTrust: (entries) => writeJson(path.join(agentDir, "trust.json"), entries),
		writeAgentSettings: (settings) => writeJson(path.join(agentDir, "settings.json"), settings),
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}

interface CoreMcpConfig {
	enabled?: boolean;
	exposure?: string;
	toolExposure?: Record<string, string>;
}

interface CoreMcpEntry {
	name: string;
	config: CoreMcpConfig;
}

interface CoreMcpConfigModule {
	loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): {
		servers: CoreMcpEntry[];
		errors: string[];
	};
	getMcpToolExposure(config: CoreMcpConfig, toolName: string): string;
}

interface CoreMcpServersModule {
	createToolNameMatcher(entries: readonly string[]): (name: string) => boolean;
	isMcpToolName(name: string): boolean;
}

interface CorePiMcpModule {
	createMcpToolName(server: string, tool: string): string;
	mcpNamespace(server: string): string;
}

interface CoreTrustManagerModule {
	ProjectTrustStore: new (agentDir: string) => { get(cwd: string): boolean | null };
}

interface CoreProjectTrustModule {
	resolveProjectTrusted(options: {
		cwd: string;
		trustStore: { get(cwd: string): boolean | null };
		defaultProjectTrust?: string;
		projectTrustContext: { hasUI: boolean };
	}): Promise<boolean>;
}

function installedPiRootOrSkip(t: { skip(message?: string): void }): string | undefined {
	const root = resolveInstalledPiRoot();
	if (!root) {
		t.skip("no installed @earendil-works/pi-coding-agent package; the pinned unit tests stand in");
		return undefined;
	}
	return root;
}

async function importCoreModules(root: string): Promise<{
	config: CoreMcpConfigModule;
	servers: CoreMcpServersModule;
	trustManager: CoreTrustManagerModule;
	projectTrust: CoreProjectTrustModule;
	piMcp: CorePiMcpModule;
}> {
	const piMcpPath = path.join(path.dirname(root), "pi-mcp", "dist", "index.js");
	return {
		config: await import(path.join(root, "dist", "extensions", "mcp", "config.js")) as CoreMcpConfigModule,
		servers: await import(path.join(root, "dist", "core", "mcp-servers.js")) as CoreMcpServersModule,
		trustManager: await import(path.join(root, "dist", "core", "trust-manager.js")) as CoreTrustManagerModule,
		projectTrust: await import(path.join(root, "dist", "core", "project-trust.js")) as CoreProjectTrustModule,
		piMcp: await import(piMcpPath) as CorePiMcpModule,
	};
}

function expectedSelection(
	core: Awaited<ReturnType<typeof importCoreModules>>,
	loaded: { servers: CoreMcpEntry[] },
	selector: string,
): { entry: string; discoveryTools: string[] } | undefined {
	const [server, tool] = selector.split("/", 2) as [string, string | undefined];
	const entry = loaded.servers.find((candidate) => candidate.name === server);
	if (!entry || entry.config.enabled === false) return undefined;
	if (!tool) {
		const serverExposure = entry.config.exposure ?? "codemode";
		if (serverExposure === "hidden") return undefined;
		const exposures = [serverExposure, ...Object.values(entry.config.toolExposure ?? {})];
		const discoveryTools: string[] = [];
		if (exposures.includes("codemode")) discoveryTools.push("codemode");
		if (exposures.includes("deferred")) discoveryTools.push("tool_search");
		return { entry: `${core.piMcp.mcpNamespace(server)}__*`, discoveryTools };
	}
	const exposure = core.config.getMcpToolExposure(entry.config, tool);
	if (exposure === "hidden") return undefined;
	const discoveryTools = exposure === "codemode"
		? ["codemode"]
		: exposure === "deferred"
			? ["tool_search"]
			: [];
	return { entry: core.piMcp.createMcpToolName(server, tool), discoveryTools };
}

describe("MCP builtin rules against an installed Pi package", () => {
	it("matches Pi's tool-name and namespace builders", async (t) => {
		const root = installedPiRootOrSkip(t);
		if (!root) return;
		const piMcpPath = path.join(path.dirname(root), "pi-mcp", "dist", "index.js");
		if (!fs.existsSync(piMcpPath)) {
			t.skip("installed Pi package has no sibling @earendil-works/pi-mcp");
			return;
		}
		const core = await importCoreModules(root);
		const servers = ["github", "my-server", "My_Server2", "srv-x_1", "a"];
		const tools = [
			"search_repositories",
			"search.repos",
			"with space",
			"üñî",
			"x".repeat(80),
			"y".repeat(50),
			"z".repeat(40),
		];
		for (const server of servers) {
			assert.equal(translateMcpServerPattern(server), `${core.piMcp.mcpNamespace(server)}__*`);
			for (const tool of tools) {
				assert.equal(
					translateMcpToolName(server, tool),
					core.piMcp.createMcpToolName(server, tool),
					`tool name for ${server}/${tool}`,
				);
			}
		}
	});

	it("matches Pi's pattern matcher, MCP tool-name closure, and derive exclusions", async (t) => {
		const root = installedPiRootOrSkip(t);
		if (!root) return;
		const core = await importCoreModules(root);
		const patterns = ["code*", "mcp__notion__*", "mcp__*", "read", "mcp__server__search_?", "a.b*", "[x]*"];
		const names = [
			"codemode",
			"mcp__notion__search",
			"mcp__notion__",
			"read",
			"read_more",
			"mcp__server__search_a",
			"mcp__server__search_?",
			"a.bc",
			"aXbc",
			"axb",
		];
		for (const pattern of patterns) {
			const coreMatcher = core.servers.createToolNameMatcher([pattern]);
			const ours = toolPatternRegExp(pattern);
			for (const name of names) {
				assert.equal(ours.test(name), coreMatcher(name), `pattern ${pattern} against ${name}`);
			}
		}

		// The raw wildcard matches every server tool name and none of the shared resource tools.
		const wildcardMatcher = core.servers.createToolNameMatcher(["mcp__*"]);
		for (const name of ["mcp__a__x", "mcp__b__y", "mcp__plain"]) {
			assert.equal(wildcardMatcher(name), true, `Pi wildcard matches ${name}`);
			assert.equal(toolPatternRegExp("mcp__*").test(name), true);
		}
		for (const name of ["read", "mcp_plain", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
			assert.equal(wildcardMatcher(name), false, `Pi wildcard excludes ${name}`);
			assert.equal(toolPatternRegExp("mcp__*").test(name), false);
		}

		const fixture = createMcpFixture();
		try {
			const plan = resolvePiLaunchToolPlan({
				tools: ["read"],
				cwd: fixture.projectDir,
				mcpAgentDir: fixture.agentDir,
				agentName: "drift",
			});
			const exclusionMatcher = core.servers.createToolNameMatcher(plan.excludeTools);
			const samples = [
				"mcp__srv__tool",
				"mcp__srv",
				"list_mcp_resources",
				"list_mcp_resource_templates",
				"read_mcp_resource",
				"read",
				"mcp_user",
				"list_mcp_resources_extra",
			];
			for (const sample of samples) {
				assert.equal(exclusionMatcher(sample), core.servers.isMcpToolName(sample), `exclusion for ${sample}`);
			}
		} finally {
			fixture.cleanup();
		}
	});

	it("matches Pi's config load, trust gate, and exposure resolution for selectors", async (t) => {
		const root = installedPiRootOrSkip(t);
		if (!root) return;
		const core = await importCoreModules(root);
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					"good-stdio": { command: "stdio-mcp" },
					"good-http": { url: "https://mcp.example/mcp" },
					"disabled": { command: "disabled-mcp", enabled: false },
					"sse-transport": { command: "sse-mcp", type: "sse" },
					"bad-url": { url: "ftp://mcp.example/x", type: "http" },
					"alias": { command: "alias-mcp", exposure: "codemode-deferred" },
					"deferred": { command: "deferred-mcp", exposure: "deferred" },
					"direct": { command: "direct-mcp", exposure: "direct" },
					"hidden": { command: "hidden-mcp", exposure: "hidden" },
					"mixed": {
						command: "mixed-mcp",
						exposure: "direct",
						toolExposure: { "search*": "deferred", exact: "codemode", secret: "hidden" },
					},
					"clash-1": { command: "clash-a" },
					"clash_1": { command: "clash-b" },
					"bad-exposure": { command: "bad-exp", exposure: "nope" },
					"replaced": { command: "replaced-global", enabled: false },
					"extra-target": { command: "extra" },
				},
			});
			fixture.writeProjectMcp({
				mcpServers: {
					"replaced": { command: "replaced-project" },
					"good-stdio": { enabled: false },
					"project-server": { command: "project-mcp" },
					"project-auth": { url: "https://mcp.example/auth", auth: { provider: "provider" } },
					"direct": { enabled: false, exposure: "deferred" },
					"extra-target": { enabled: true, bogus: 1 },
					"missing-override": { enabled: true },
				},
			});
			const selectors = [
				"good-stdio",
				"good-http",
				"disabled",
				"sse-transport",
				"bad-url",
				"alias",
				"deferred",
				"direct",
				"hidden",
				"mixed",
				"clash-1",
				"clash_1",
				"bad-exposure",
				"replaced",
				"extra-target",
				"project-server",
				"project-auth",
				"missing",
				"missing-override",
				"good-stdio/tool",
				"good-http/tool",
				"disabled/tool",
				"hidden/tool",
				"mixed/exact",
				"mixed/search_docs",
				"mixed/searchX",
				"mixed/secret",
				"mixed/other",
				"deferred/tool",
				"direct/tool",
				"alias/tool",
				"replaced/tool",
				"project-server/tool",
				"project-auth/tool",
				"extra-target/tool",
				"hidden/nope",
			];
			const compare = (projectTrusted: boolean): void => {
				const loaded = core.config.loadMcpConfig({
					agentDir: fixture.agentDir,
					cwd: fixture.projectDir,
					projectTrusted,
				});
				const expectedSelections: Array<{ selector: string; entry: string; discoveryTools: string[] }> = [];
				const expectedUnresolved: string[] = [];
				for (const selector of selectors) {
					const expected = expectedSelection(core, loaded, selector);
					if (!expected) {
						expectedUnresolved.push(selector);
					} else {
						expectedSelections.push({ selector, ...expected });
					}
				}
				const actual = resolveMcpBuiltinToolSelectors(selectors, {
					cwd: fixture.projectDir,
					agentDir: fixture.agentDir,
				});
				assert.deepEqual(actual.selections, expectedSelections);
				assert.deepEqual(actual.unresolved.map(({ selector }) => selector), expectedUnresolved);
			};

			const realProjectDir = fs.realpathSync(fixture.projectDir);
			fixture.writeTrust({ [realProjectDir]: true });
			compare(true);
			fixture.writeTrust({ [realProjectDir]: false });
			compare(false);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails closed on malformed config like Pi", async (t) => {
		const root = installedPiRootOrSkip(t);
		if (!root) return;
		const core = await importCoreModules(root);
		const fixture = createMcpFixture();
		try {
			fixture.writeRawAgentMcp("{ not valid json");
			const loaded = core.config.loadMcpConfig({
				agentDir: fixture.agentDir,
				cwd: fixture.projectDir,
				projectTrusted: false,
			});
			assert.deepEqual(loaded.servers, []);
			const actual = resolveMcpBuiltinToolSelectors(["anything"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(actual.selections, []);
			assert.deepEqual(actual.unresolved.map(({ selector }) => selector), ["anything"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("matches Pi's headless project trust decision where project resources exist", async (t) => {
		const root = installedPiRootOrSkip(t);
		if (!root) return;
		const core = await importCoreModules(root);
		const fixture = createMcpFixture();
		try {
			fixture.writeProjectMcp({ mcpServers: {} });
			const realProject = fs.realpathSync(fixture.projectDir);
			const realParent = path.dirname(realProject);
			const trustCases: Array<Record<string, boolean | null>> = [
				{},
				{ [realProject]: true },
				{ [realProject]: false },
				{ [realParent]: true },
				{ [realParent]: false },
				{ [realProject]: null, [realParent]: true },
				{ [realProject]: null },
			];
			const defaults = ["always", "never", "ask"] as const;
			for (const trustEntries of trustCases) {
				fixture.writeTrust(trustEntries);
				for (const defaultProjectTrust of defaults) {
					fixture.writeAgentSettings({ defaultProjectTrust });
					const trustStore = new core.trustManager.ProjectTrustStore(fixture.agentDir);
					const expected = await core.projectTrust.resolveProjectTrusted({
						cwd: fixture.projectDir,
						trustStore,
						defaultProjectTrust,
						projectTrustContext: { hasUI: false },
					});
					const actual = isPiProjectTrusted(fixture.agentDir, fixture.projectDir);
					assert.equal(actual, expected, `trust for ${JSON.stringify(trustEntries)} with default ${defaultProjectTrust}`);
				}
			}

			// Core's shortcut for a project with no trust-requiring resources returns
			// trustStore.get(cwd) ?? true before looking at defaultProjectTrust. Nothing
			// project-scoped can load in that state, so the port keeps the simpler rule;
			// assert both sides explicitly so a Pi change still trips this test.
			const emptyProject = path.join(fixture.root, "empty-project");
			fs.mkdirSync(emptyProject, { recursive: true });
			fixture.writeTrust({});
			fixture.writeAgentSettings({ defaultProjectTrust: "ask" });
			const emptyStore = new core.trustManager.ProjectTrustStore(fixture.agentDir);
			const coreEmpty = await core.projectTrust.resolveProjectTrusted({
				cwd: emptyProject,
				trustStore: emptyStore,
				defaultProjectTrust: "ask",
				projectTrustContext: { hasUI: false },
			});
			assert.equal(coreEmpty, true);
			assert.equal(isPiProjectTrusted(fixture.agentDir, emptyProject), false);
			const realEmpty = fs.realpathSync(emptyProject);
			fixture.writeTrust({ [realEmpty]: false });
			const emptyStoreDenied = new core.trustManager.ProjectTrustStore(fixture.agentDir);
			const coreEmptyDenied = await core.projectTrust.resolveProjectTrusted({
				cwd: emptyProject,
				trustStore: emptyStoreDenied,
				defaultProjectTrust: "ask",
				projectTrustContext: { hasUI: false },
			});
			assert.equal(coreEmptyDenied, false);
			assert.equal(isPiProjectTrusted(fixture.agentDir, emptyProject), false);
		} finally {
			fixture.cleanup();
		}
	});
});

/** Install root of `@earendil-works/pi-coding-agent` to load, or undefined when none is installed. */
function resolveInstalledPiRoot(): string | undefined {
	const candidates: string[] = [];
	const sdkRoot = process.env.PI_CCIOTTI_NATIVE_SDK?.trim();
	if (sdkRoot) candidates.push(path.join(sdkRoot, "node_modules", "@earendil-works", "pi-coding-agent"));
	const home = realHome();
	if (home) {
		const releases = path.join(home, ".pi", "agent", "install", "releases");
		for (const release of safeReaddir(releases).sort(compareReleasesDescending)) {
			candidates.push(path.join(releases, release, "node_modules", "@earendil-works", "pi-coding-agent"));
		}
	}
	return candidates.find((candidate) => fs.existsSync(path.join(candidate, "dist", "core", "mcp-servers.js"))
		&& fs.existsSync(path.join(candidate, "dist", "extensions", "mcp", "config.js")));
}

/** Release directories sort by version number, so `1.10.0` beats `1.8.0`. */
function compareReleasesDescending(left: string, right: string): number {
	const leftParts = left.split(".").map((part) => Number.parseInt(part, 10));
	const rightParts = right.split(".").map((part) => Number.parseInt(part, 10));
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
		const leftPart = leftParts[index] ?? 0;
		const rightPart = rightParts[index] ?? 0;
		if (Number.isFinite(leftPart) && Number.isFinite(rightPart) && leftPart !== rightPart) return rightPart - leftPart;
	}
	return right.localeCompare(left);
}

/** The account home, which survives the test harness's scratch HOME override. */
function realHome(): string | undefined {
	try {
		return os.userInfo().homedir;
	} catch {
		return undefined;
	}
}

function safeReaddir(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}
