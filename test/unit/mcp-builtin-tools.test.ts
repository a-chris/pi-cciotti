import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	formatUnresolvedMcpBuiltinSelectors,
	isPiProjectTrusted,
	parseMcpBuiltinSelectors,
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
	writeProjectMcp(config: unknown, cwd?: string): void;
	writeTrust(entries: Record<string, boolean | null>): void;
	writeAgentSettings(settings: unknown): void;
	cleanup(): void;
}

function createMcpFixture(): McpFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-mcp-builtin-"));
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
		writeProjectMcp: (config, cwd = projectDir) => writeJson(path.join(cwd, ".pi", "mcp.json"), config),
		writeTrust: (entries) => writeJson(path.join(agentDir, "trust.json"), entries),
		writeAgentSettings: (settings) => writeJson(path.join(agentDir, "settings.json"), settings),
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}

function coreToolName(server: string, tool: string): string {
	const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
	if (name.length <= 64) return name;
	const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
	return `${name.slice(0, 64 - hash.length - 1)}_${hash}`;
}

describe("MCP builtin selectors", () => {
	it("splits server and tool selectors, trims trailing slashes, and dedupes", () => {
		const parsed = parseMcpBuiltinSelectors(["notion", "notion/", "blobs", "blobs/search", "/"]);
		assert.deepEqual([...parsed.servers].sort(), ["blobs", "notion"]);
		assert.deepEqual([...parsed.tools.get("blobs") ?? []], ["search"]);
		assert.equal(parsed.tools.has("notion"), false);
	});

	it("translates whole-server selectors to a sanitized pattern", () => {
		assert.equal(translateMcpServerPattern("notion"), "mcp__notion__*");
		assert.equal(translateMcpServerPattern("my-server"), "mcp__my_server__*");
		assert.equal(translateMcpServerPattern("my.server"), "mcp__my_server__*");
	});

	it("compiles `*` tool patterns like Pi core's excludeTools matcher", () => {
		assert.equal(toolPatternRegExp("code*").test("codemode"), true);
		assert.equal(toolPatternRegExp("mcp__notion__*").test("mcp__notion__search"), true);
		assert.equal(toolPatternRegExp("mcp__notion__*").test("mcp__other__search"), false);
		assert.equal(toolPatternRegExp("read").test("read"), true);
		assert.equal(toolPatternRegExp("read").test("read_more"), false);
		// Only `*` is a wildcard: regex metacharacters and `?` are literal.
		assert.equal(toolPatternRegExp("mcp__server__search_?").test("mcp__server__search_a"), false);
	});

	it("translates exact names like Pi core, including sanitization and over-length hashes", () => {
		assert.equal(translateMcpToolName("github", "search_repositories"), "mcp__github__search_repositories");
		assert.equal(translateMcpToolName("my-server", "search.repos"), "mcp__my_server__search_repos");
		const longServer = `server-${"a".repeat(30)}`;
		const longTool = `tool_${"b".repeat(40)}`;
		const translated = translateMcpToolName(longServer, longTool);
		assert.equal(translated, coreToolName(longServer, longTool));
		assert.equal(translated.length, 64);
		assert.match(translated, /_[0-9a-f]{8}$/);
	});

	it("resolves exact and whole-server selectors against Pi's builtin mcp.json", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					github: { command: "github-mcp" },
					notion: { url: "https://mcp.notion.example/mcp" },
				},
			});
			const result = resolveMcpBuiltinToolSelectors(
				["github/search_repositories", "notion", "github/search_repositories/"],
				{ cwd: fixture.projectDir, agentDir: fixture.agentDir },
			);
			assert.deepEqual(result.unresolved, []);
			assert.deepEqual(result.selections, [
				{ selector: "github/search_repositories", entry: "mcp__github__search_repositories", discoveryTools: ["codemode"] },
				{ selector: "notion", entry: "mcp__notion__*", discoveryTools: ["codemode"] },
			]);
			assert.deepEqual(result.discoveryTools, ["codemode"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("maps each selection's exposure to the discovery tool Pi needs to reach it", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					// No exposure: Pi's default is codemode.
					defaulted: { command: "defaulted-mcp" },
					deferred: { command: "deferred-mcp", exposure: "deferred" },
					direct: { command: "direct-mcp", exposure: "direct" },
					aliased: { command: "aliased-mcp", exposure: "codemode-deferred" },
					mixed: {
						command: "mixed-mcp",
						exposure: "direct",
						toolExposure: { "search*": "deferred", exact: "codemode" },
					},
				},
			});
			const resolve = (selectors: string[]): ReturnType<typeof resolveMcpBuiltinToolSelectors> =>
				resolveMcpBuiltinToolSelectors(selectors, { cwd: fixture.projectDir, agentDir: fixture.agentDir });

			assert.deepEqual(resolve(["defaulted"]).selections, [
				{ selector: "defaulted", entry: "mcp__defaulted__*", discoveryTools: ["codemode"] },
			]);
			assert.deepEqual(resolve(["deferred"]).selections, [
				{ selector: "deferred", entry: "mcp__deferred__*", discoveryTools: ["tool_search"] },
			]);
			assert.deepEqual(resolve(["direct"]).selections, [
				{ selector: "direct", entry: "mcp__direct__*", discoveryTools: [] },
			]);
			assert.deepEqual(resolve(["aliased"]).selections, [
				{ selector: "aliased", entry: "mcp__aliased__*", discoveryTools: ["codemode"] },
			]);

			// An exact selector uses `toolExposure` (exact name, then the first matching
			// `*` pattern) before the server's own exposure.
			assert.deepEqual(resolve(["mixed/exact", "mixed/search_docs", "mixed/other"]).selections, [
				{ selector: "mixed/exact", entry: "mcp__mixed__exact", discoveryTools: ["codemode"] },
				{ selector: "mixed/search_docs", entry: "mcp__mixed__search_docs", discoveryTools: ["tool_search"] },
				{ selector: "mixed/other", entry: "mcp__mixed__other", discoveryTools: [] },
			]);
			// A whole-server pattern selects every tool, so it needs every configured exposure's tool.
			const whole = resolve(["mixed"]);
			assert.deepEqual(whole.selections, [
				{ selector: "mixed", entry: "mcp__mixed__*", discoveryTools: ["codemode", "tool_search"] },
			]);
			assert.deepEqual(whole.discoveryTools, ["codemode", "tool_search"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails closed on hidden exposure for a whole server and for one exact tool", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					hidden: { command: "hidden-mcp", exposure: "hidden" },
					mixed: { command: "mixed-mcp", exposure: "codemode", toolExposure: { secret: "hidden" } },
				},
			});
			const result = resolveMcpBuiltinToolSelectors(["hidden", "mixed/secret", "mixed/visible"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, [
				{ selector: "mixed/visible", entry: "mcp__mixed__visible", discoveryTools: ["codemode"] },
			]);
			assert.deepEqual(result.unresolved, [
				{ selector: "hidden", reason: "server 'hidden' has exposure 'hidden'" },
				{ selector: "mixed/secret", reason: "tool 'secret' on server 'mixed' has exposure 'hidden'" },
			]);
			// A hidden tool does not hide the rest of its server's pattern selection.
			assert.deepEqual(resolveMcpBuiltinToolSelectors(["mixed"], { cwd: fixture.projectDir, agentDir: fixture.agentDir }).selections, [
				{ selector: "mixed", entry: "mcp__mixed__*", discoveryTools: ["codemode"] },
			]);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails closed on an unknown server and names the add hint", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({ mcpServers: { github: { command: "github-mcp" } } });
			const result = resolveMcpBuiltinToolSelectors(["invented/search"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, []);
			assert.deepEqual(result.unresolved, [
				{ selector: "invented/search", reason: "server 'invented' is not defined in Pi's builtin MCP config" },
			]);
			const message = formatUnresolvedMcpBuiltinSelectors("browser", result.unresolved);
			assert.match(message, /Agent 'browser' selects MCP tools/);
			assert.match(message, /invented\/search/);
			assert.match(message, /pi mcp add/);
			assert.match(message, /prefer `mcp:server`/);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails closed on a disabled server, directly and through a trusted project override", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					github: { command: "github-mcp", enabled: false },
					notion: { command: "notion-mcp" },
				},
			});
			fixture.writeProjectMcp({ mcpServers: { notion: { enabled: false } } });
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: true });
			const result = resolveMcpBuiltinToolSelectors(["github", "notion/search"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, []);
			assert.deepEqual(result.unresolved.map(({ selector }) => selector), ["github", "notion/search"]);
			for (const { reason } of result.unresolved) assert.match(reason, /is disabled/);
		} finally {
			fixture.cleanup();
		}
	});

	it("ignores an untrusted project file and reads it once the project is trusted", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({ mcpServers: { github: { command: "github-mcp" } } });
			fixture.writeProjectMcp({ mcpServers: { local: { command: "local-mcp" } } });
			const untrusted = resolveMcpBuiltinToolSelectors(["local"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(untrusted.selections, []);
			assert.equal(untrusted.unresolved.length, 1);
			assert.match(untrusted.unresolved[0]!.reason, /'local' is not defined/);

			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: true });
			const trusted = resolveMcpBuiltinToolSelectors(["local"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(trusted.unresolved, []);
			assert.deepEqual(trusted.selections, [{ selector: "local", entry: "mcp__local__*", discoveryTools: ["codemode"] }]);
		} finally {
			fixture.cleanup();
		}
	});

	it("lets a trusted project full entry replace a disabled global server and drops a project auth entry", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					docs: { url: "https://docs.example/mcp", enabled: false },
				},
			});
			fixture.writeProjectMcp({
				mcpServers: {
					docs: { url: "https://project-docs.example/mcp" },
					private: { url: "https://private.example/mcp", auth: { provider: "corp" } },
				},
			});
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: true });
			const result = resolveMcpBuiltinToolSelectors(["docs", "private"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, [{ selector: "docs", entry: "mcp__docs__*", discoveryTools: ["codemode"] }]);
			assert.deepEqual(result.unresolved.map(({ selector }) => selector), ["private"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("drops a server whose name clashes with an earlier server's namespace", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({
				mcpServers: {
					"my-server": { command: "first-mcp" },
					my_server: { command: "second-mcp" },
				},
			});
			const result = resolveMcpBuiltinToolSelectors(["my-server/ping", "my_server/ping"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, [{ selector: "my-server/ping", entry: "mcp__my_server__ping", discoveryTools: ["codemode"] }]);
			assert.deepEqual(result.unresolved.map(({ selector }) => selector), ["my_server/ping"]);
			assert.match(result.unresolved[0]!.reason, /'my_server' is not defined/);
		} finally {
			fixture.cleanup();
		}
	});

	it("gives two selectors that sanitize to the same name the plain name, and documents the fail-closed diagnosis", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeAgentMcp({ mcpServers: { srv: { command: "srv-mcp" } } });
			const result = resolveMcpBuiltinToolSelectors(["srv/a-b", "srv/a_b"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			// Which tools a server offers is unknowable offline, so the resolver cannot
			// tell a selector collision from two distinct tools. Pi hashes both colliding
			// names, so neither plain name exists in the child: the launch fails the
			// strict-allowlist diagnostic and points at `mcp:server`.
			assert.deepEqual(result.unresolved, []);
			assert.deepEqual(result.selections, [
				{ selector: "srv/a-b", entry: "mcp__srv__a_b", discoveryTools: ["codemode"] },
				{ selector: "srv/a_b", entry: "mcp__srv__a_b", discoveryTools: ["codemode"] },
			]);
			const message = formatUnresolvedMcpBuiltinSelectors("browser", [{ selector: "srv/a_b", reason: "tool 'a_b' on server 'srv' has exposure 'hidden'" }]);
			assert.match(message, /prefer `mcp:server`/);
		} finally {
			fixture.cleanup();
		}
	});

	it("reads the project file from the session cwd, not an ancestor project root like Pi core", () => {
		const fixture = createMcpFixture();
		try {
			const nestedCwd = path.join(fixture.projectDir, "packages", "cli");
			fs.mkdirSync(nestedCwd, { recursive: true });
			fixture.writeProjectMcp({ mcpServers: { ancestor: { command: "ancestor-mcp" } } });
			fixture.writeProjectMcp({ mcpServers: { nested: { command: "nested-mcp" } } }, nestedCwd);
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: true });
			const result = resolveMcpBuiltinToolSelectors(["ancestor", "nested"], {
				cwd: nestedCwd,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(result.selections, [{ selector: "nested", entry: "mcp__nested__*", discoveryTools: ["codemode"] }]);
			assert.deepEqual(result.unresolved.map(({ selector }) => selector), ["ancestor"]);
			assert.match(result.unresolved[0]!.reason, /'ancestor' is not defined/);
		} finally {
			fixture.cleanup();
		}
	});

	it("trusts an undecided project only when the global settings say defaultProjectTrust always", () => {
		const fixture = createMcpFixture();
		try {
			fixture.writeProjectMcp({ mcpServers: { local: { command: "local-mcp" } } });
			const undecided = (): ReturnType<typeof resolveMcpBuiltinToolSelectors> => resolveMcpBuiltinToolSelectors(["local"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.equal(undecided().selections.length, 0);

			fixture.writeAgentSettings({ defaultProjectTrust: "ask" });
			assert.equal(undecided().selections.length, 0);

			fixture.writeAgentSettings({ defaultProjectTrust: "always" });
			assert.deepEqual(undecided().selections, [{ selector: "local", entry: "mcp__local__*", discoveryTools: ["codemode"] }]);

			// An explicit trust.json decision still beats the setting.
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: false });
			assert.equal(undecided().selections.length, 0);
		} finally {
			fixture.cleanup();
		}
	});

	it("exposes the child-session trust decision, mirroring the resolver's file read", () => {
		const fixture = createMcpFixture();
		try {
			const decide = (): boolean => isPiProjectTrusted(fixture.agentDir, fixture.projectDir);
			assert.equal(decide(), false, "an undecided project is untrusted in a headless session");
			fixture.writeAgentSettings({ defaultProjectTrust: "always" });
			assert.equal(decide(), true);
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: false });
			assert.equal(decide(), false, "an explicit trust.json decision beats defaultProjectTrust");
			fixture.writeTrust({ [fs.realpathSync(fixture.projectDir)]: true });
			fixture.writeAgentSettings({ defaultProjectTrust: "never" });
			assert.equal(decide(), true);
			fixture.writeAgentSettings({ defaultProjectTrust: "ask" });
			fixture.writeTrust({ [fs.realpathSync(path.dirname(fixture.projectDir))]: true });
			assert.equal(decide(), true, "the nearest ancestor decision applies");
		} finally {
			fixture.cleanup();
		}
	});

	it("tolerates missing and malformed config files without throwing", () => {
		const fixture = createMcpFixture();
		try {
			const missing = resolveMcpBuiltinToolSelectors(["github"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(missing.selections, []);
			assert.equal(missing.unresolved.length, 1);

			fs.writeFileSync(path.join(fixture.agentDir, "mcp.json"), "{ not json", "utf-8");
			const malformed = resolveMcpBuiltinToolSelectors(["github"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(malformed.selections, []);
			assert.equal(malformed.unresolved.length, 1);

			fixture.writeAgentMcp({ mcpServers: { broken: { description: "no command or url" }, fine: { command: "ok-mcp" } } });
			fs.writeFileSync(path.join(fixture.agentDir, "trust.json"), "not json", "utf-8");
			const partial = resolveMcpBuiltinToolSelectors(["broken", "fine"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(partial.selections, [{ selector: "fine", entry: "mcp__fine__*", discoveryTools: ["codemode"] }]);
			assert.deepEqual(partial.unresolved.map(({ selector }) => selector), ["broken"]);

			// Pi rejects an entry whose exposure is not one of its values, so the server defines no tools.
			fixture.writeAgentMcp({ mcpServers: { invalid: { command: "invalid-mcp", exposure: "sometimes" }, fine: { command: "ok-mcp" } } });
			const invalidExposure = resolveMcpBuiltinToolSelectors(["invalid", "fine"], {
				cwd: fixture.projectDir,
				agentDir: fixture.agentDir,
			});
			assert.deepEqual(invalidExposure.selections, [{ selector: "fine", entry: "mcp__fine__*", discoveryTools: ["codemode"] }]);
			assert.deepEqual(invalidExposure.unresolved.map(({ selector }) => selector), ["invalid"]);
		} finally {
			fixture.cleanup();
		}
	});
});
