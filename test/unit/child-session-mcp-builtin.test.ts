import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	childRequestsMcpTools,
	createDefaultChildSessionFactory,
	resolveChildExtensionSeam,
	type ChildSessionLaunch,
	type PiCodingAgentModule,
} from "../../src/runs/shared/child-session.ts";

const MCP_SESSION_TOOL_EXCLUSIONS = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function childLaunch(overrides: Partial<ChildSessionLaunch> = {}): ChildSessionLaunch {
	return {
		cwd: process.cwd(),
		storage: { kind: "memory" },
		extensionPaths: [],
		ambientExtensions: false,
		hooks: [],
		noSkills: true,
		noContextFiles: true,
		runtime: { agent: "worker", depth: 1, waitTool: { enabled: false }, fast: false } as ChildSessionLaunch["runtime"],
		...overrides,
	};
}

interface BuiltinFactories {
	createMcpExtension?: () => ExtensionFactory;
	createCodemodeExtension?: () => ExtensionFactory;
	createToolSearchExtension?: () => ExtensionFactory;
}

function piWithBuiltins(factories: BuiltinFactories): PiCodingAgentModule {
	return factories as unknown as PiCodingAgentModule;
}

describe("child extension seam for Pi's builtin mcp extensions", () => {
	it("treats only mcp__ allowlist entries as a request for MCP tools", () => {
		assert.equal(childRequestsMcpTools(undefined), false);
		assert.equal(childRequestsMcpTools([]), false);
		assert.equal(childRequestsMcpTools(["read", "bash"]), false);
		assert.equal(childRequestsMcpTools(["read", "mcp__notion__*"]), true);
		assert.equal(childRequestsMcpTools(["read", "mcp__*"]), true);
		assert.equal(childRequestsMcpTools(["mcp__github__search_repositories"]), true);
	});

	it("registers the builtin mcp factory and path only for a child that names MCP tools", () => {
		const factory: ExtensionFactory = () => {};
		const pi = piWithBuiltins({ createMcpExtension: () => factory });

		const withMcp = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*"] }), pi);
		assert.deepEqual(withMcp.additionalExtensionPaths, ["builtin:mcp"]);
		assert.deepEqual(withMcp.builtinExtensionPaths, ["builtin:mcp"]);
		assert.equal(withMcp.extensionFactories.length, 1);
		assert.deepEqual(withMcp.extensionFactories[0], {
			name: "mcp",
			factory,
			builtin: true,
			replaceable: true,
		});

		const withoutMcp = resolveChildExtensionSeam(childLaunch({ tools: ["read"], excludeTools: MCP_SESSION_TOOL_EXCLUSIONS }), pi);
		assert.deepEqual(withoutMcp.additionalExtensionPaths, []);
		assert.deepEqual(withoutMcp.builtinExtensionPaths, []);
		assert.deepEqual(withoutMcp.extensionFactories, []);
	});

	it("loads the codemode or tool-search builtin only when the plan names its tool", () => {
		const factories = {
			mcp: (() => {}) as ExtensionFactory,
			codemode: (() => {}) as ExtensionFactory,
			toolSearch: (() => {}) as ExtensionFactory,
		};
		let created: string[] = [];
		const pi = piWithBuiltins({
			createMcpExtension: () => { created.push("mcp"); return factories.mcp; },
			createCodemodeExtension: () => { created.push("codemode"); return factories.codemode; },
			createToolSearchExtension: () => { created.push("tool_search"); return factories.toolSearch; },
		});

		const codemode = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "codemode"] }), pi);
		assert.deepEqual(codemode.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode"]);
		assert.deepEqual(codemode.builtinExtensionPaths, ["builtin:mcp", "builtin:codemode"]);
		assert.deepEqual(codemode.extensionFactories, [
			{ name: "mcp", factory: factories.mcp, builtin: true, replaceable: true },
			{ name: "codemode", factory: factories.codemode, builtin: true, replaceable: true },
		]);

		const deferred = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "tool_search"] }), pi);
		assert.deepEqual(deferred.additionalExtensionPaths, ["builtin:mcp", "builtin:tool-search"]);
		assert.deepEqual(deferred.extensionFactories, [
			{ name: "mcp", factory: factories.mcp, builtin: true, replaceable: true },
			{ name: "tool-search", factory: factories.toolSearch, builtin: true, replaceable: true },
		]);

		const both = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "codemode", "tool_search"] }), pi);
		assert.deepEqual(both.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]);
		assert.deepEqual(both.extensionFactories.map(({ name }) => name), ["mcp", "codemode", "tool-search"]);

		// A direct-exposure MCP plan names neither discovery tool and loads neither builtin.
		created = [];
		const direct = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*"] }), pi);
		assert.deepEqual(direct.additionalExtensionPaths, ["builtin:mcp"]);
		assert.deepEqual(created, ["mcp"]);
	});

	it("loads the mcp and discovery builtins for a raw mcp__* allowlist entry", () => {
		const factories = {
			mcp: (() => {}) as ExtensionFactory,
			codemode: (() => {}) as ExtensionFactory,
			toolSearch: (() => {}) as ExtensionFactory,
		};
		const pi = piWithBuiltins({
			createMcpExtension: () => factories.mcp,
			createCodemodeExtension: () => factories.codemode,
			createToolSearchExtension: () => factories.toolSearch,
		});
		const seam = resolveChildExtensionSeam(
			childLaunch({ tools: ["read", "codemode", "tool_search", "mcp__*"] }),
			pi,
		);
		assert.deepEqual(seam.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]);
		assert.deepEqual(seam.builtinExtensionPaths, ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]);
		assert.deepEqual(seam.extensionFactories, [
			{ name: "mcp", factory: factories.mcp, builtin: true, replaceable: true },
			{ name: "codemode", factory: factories.codemode, builtin: true, replaceable: true },
			{ name: "tool-search", factory: factories.toolSearch, builtin: true, replaceable: true },
		]);
	});

	it("keeps launch hooks and extension paths, and never duplicates builtin paths", () => {
		const factory: ExtensionFactory = () => {};
		const hook = { name: "hooks", factory: () => {} };
		const pi = piWithBuiltins({ createMcpExtension: () => factory });

		const seam = resolveChildExtensionSeam(
			childLaunch({ tools: ["mcp__srv__*"], hooks: [hook], extensionPaths: ["/a.ts", "builtin:mcp"] }),
			pi,
		);
		assert.deepEqual(seam.additionalExtensionPaths, ["/a.ts", "builtin:mcp"]);
		assert.deepEqual(seam.builtinExtensionPaths, ["builtin:mcp"]);
		assert.equal(seam.extensionFactories.length, 2);
		assert.equal(seam.extensionFactories[0], hook);
	});

	it("fails closed with the agent name when Pi lacks a builtin extension the plan needs", () => {
		const withoutAny = piWithBuiltins({});
		assert.throws(
			() => resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*"] }), withoutAny),
			/Agent 'worker' selects MCP tools \[mcp__notion__\*\], but this Pi runtime does not provide the builtin mcp extension/,
		);
		// A child that names no MCP tool is unaffected by an older Pi peer.
		assert.deepEqual(resolveChildExtensionSeam(childLaunch({ tools: ["read"] }), withoutAny).extensionFactories, []);

		const mcpOnly = piWithBuiltins({ createMcpExtension: () => () => {} });
		assert.throws(
			() => resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "codemode"] }), mcpOnly),
			/Agent 'worker' selects MCP tools \[mcp__notion__\*\], which Pi reaches through the codemode tool, but this Pi runtime does not provide the builtin codemode extension/,
		);
		assert.throws(
			() => resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "tool_search"] }), mcpOnly),
			/which Pi reaches through the tool_search tool, but this Pi runtime does not provide the builtin tool-search extension/,
		);
	});
});

interface CapturedLoaderOptions {
	additionalExtensionPaths?: string[];
	extensionFactories?: unknown[];
	noExtensions?: boolean;
}

interface CapturingPiOptions {
	loaderOptions: CapturedLoaderOptions[];
	sessionOptions: Array<Record<string, unknown>>;
	settingsOptions?: Array<Record<string, unknown> | undefined>;
	/** Builtin paths the fake loader pretends were replaced: omitted from `extensions`. */
	omittedLoadedPaths?: string[];
	/** Loader warnings the fake reports, as Pi's replaceable-takeover does. */
	loaderWarnings?: Array<{ path: string; warning: string }>;
}

function createCapturingPi(options: CapturingPiOptions & BuiltinFactories): PiCodingAgentModule {
	const omitted = new Set(options.omittedLoadedPaths ?? []);
	const warnings = options.loaderWarnings ?? [];
	class FakeResourceLoader {
		options: CapturedLoaderOptions;
		constructor(loaderOptions: CapturedLoaderOptions) {
			this.options = loaderOptions;
			options.loaderOptions.push(loaderOptions);
		}
		async reload() {}
		getExtensions() {
			const extensions = (this.options.additionalExtensionPaths ?? [])
				.filter((extensionPath) => !omitted.has(extensionPath))
				.map((extensionPath) => ({ path: extensionPath }));
			return {
				extensions,
				errors: [],
				warnings,
				runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [] },
			};
		}
	}
	return {
		ModelRuntime: { create: async () => ({ refresh: async () => {} }) },
		SettingsManager: {
			create: (_cwd: string, _agentDir: string, settingsCreateOptions?: Record<string, unknown>) => {
				options.settingsOptions?.push(settingsCreateOptions);
				return { getTheme: () => ({}) };
			},
		},
		DefaultResourceLoader: FakeResourceLoader,
		SessionManager: { inMemory: () => ({}) },
		resolveCliModel: () => ({}),
		createAgentSession: async (sessionOptions: Record<string, unknown>) => {
			options.sessionOptions.push(sessionOptions);
			return {
				session: {
					bindExtensions: async () => {},
					dispose() {},
					extensionRunner: { hasHandlers: () => false },
					subscribe: () => () => {},
					prompt: async () => {},
					abort: async () => {},
					steer: async () => {},
					followUp: async () => {},
					messages: [],
					sessionId: "mcp-child",
				},
			};
		},
		...(options.createMcpExtension !== undefined ? { createMcpExtension: options.createMcpExtension } : {}),
		...(options.createCodemodeExtension !== undefined ? { createCodemodeExtension: options.createCodemodeExtension } : {}),
		...(options.createToolSearchExtension !== undefined ? { createToolSearchExtension: options.createToolSearchExtension } : {}),
	} as unknown as PiCodingAgentModule;
}

describe("default factory loads builtin mcp extensions only for MCP children", () => {
	it("loads builtin mcp plus codemode for a default-exposure MCP child and allowlists both", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const mcpFactory: ExtensionFactory = () => {};
		const codemodeFactory: ExtensionFactory = () => {};
		let created: string[] = [];
		const pi = createCapturingPi({
			createMcpExtension: () => { created.push("mcp"); return mcpFactory; },
			createCodemodeExtension: () => { created.push("codemode"); return codemodeFactory; },
			loaderOptions,
			sessionOptions,
		});
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
			childLaunch({ tools: ["read", "mcp__notion__*", "codemode"] }),
		);
		await child.dispose();

		assert.deepEqual(created, ["mcp", "codemode"]);
		const loader = loaderOptions[0]!;
		assert.deepEqual(loader.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode"]);
		assert.deepEqual(loader.extensionFactories, [
			{ name: "mcp", factory: mcpFactory, builtin: true, replaceable: true },
			{ name: "codemode", factory: codemodeFactory, builtin: true, replaceable: true },
		]);
		// The discovery tool is in the child allowlist: Pi only registers an extension
		// tool when the allowlist names it while MCP tools are filtered.
		assert.deepEqual(sessionOptions[0]!.tools, ["read", "mcp__notion__*", "codemode"]);
	});

	it("loads mcp plus both discovery builtins and keeps the raw mcp__* allowlist", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const pi = createCapturingPi({
			createMcpExtension: () => () => {},
			createCodemodeExtension: () => () => {},
			createToolSearchExtension: () => () => {},
			loaderOptions,
			sessionOptions,
		});
		const tools = ["read", "codemode", "tool_search", "mcp__*"];
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(childLaunch({ tools }));
		await child.dispose();

		assert.deepEqual(loaderOptions[0]!.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]);
		assert.deepEqual(sessionOptions[0]!.tools, tools);
		assert.equal("excludeTools" in sessionOptions[0]!, false);
	});

	it("loads tool-search for a deferred-exposure MCP child instead of codemode", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const mcpFactory: ExtensionFactory = () => {};
		const toolSearchFactory: ExtensionFactory = () => {};
		let created: string[] = [];
		const pi = createCapturingPi({
			createMcpExtension: () => { created.push("mcp"); return mcpFactory; },
			createToolSearchExtension: () => { created.push("tool_search"); return toolSearchFactory; },
			loaderOptions,
			sessionOptions,
		});
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
			childLaunch({ tools: ["read", "mcp__notion__*", "tool_search"] }),
		);
		await child.dispose();

		assert.deepEqual(created, ["mcp", "tool_search"]);
		assert.deepEqual(loaderOptions[0]!.additionalExtensionPaths, ["builtin:mcp", "builtin:tool-search"]);
		assert.deepEqual(loaderOptions[0]!.extensionFactories, [
			{ name: "mcp", factory: mcpFactory, builtin: true, replaceable: true },
			{ name: "tool-search", factory: toolSearchFactory, builtin: true, replaceable: true },
		]);
	});

	it("does not touch a builtin extension for a child whose explicit allowlist names no MCP tool", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		let created = 0;
		const pi = createCapturingPi({
			createMcpExtension: () => {
				created += 1;
				return () => {};
			},
			createCodemodeExtension: () => {
				created += 1;
				return () => {};
			},
			createToolSearchExtension: () => {
				created += 1;
				return () => {};
			},
			loaderOptions,
			sessionOptions,
		});
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
			childLaunch({ tools: ["read"], excludeTools: MCP_SESSION_TOOL_EXCLUSIONS }),
		);
		await child.dispose();

		assert.equal(created, 0);
		assert.deepEqual(loaderOptions[0]!.extensionFactories, []);
		assert.deepEqual(loaderOptions[0]!.additionalExtensionPaths, []);
		assert.deepEqual(sessionOptions[0]!.excludeTools, MCP_SESSION_TOOL_EXCLUSIONS);
	});

	it("does not touch a builtin extension for an agent without an explicit allowlist", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		let created = 0;
		const pi = createCapturingPi({
			createMcpExtension: () => {
				created += 1;
				return () => {};
			},
			createCodemodeExtension: () => {
				created += 1;
				return () => {};
			},
			loaderOptions,
			sessionOptions,
		});
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(childLaunch());
		await child.dispose();

		assert.equal(created, 0);
		assert.deepEqual(loaderOptions[0]!.additionalExtensionPaths, []);
		assert.equal("tools" in sessionOptions[0]!, false);
	});

	it("loads the same builtins for a background child that also loads ambient extensions", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const codemodeFactory: ExtensionFactory = () => {};
		const pi = createCapturingPi({
			createMcpExtension: () => () => {},
			createCodemodeExtension: () => codemodeFactory,
			loaderOptions,
			sessionOptions,
		});
		const child = await createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
			childLaunch({ ambientExtensions: true, tools: ["read", "mcp__notion__*", "codemode"] }),
		);
		await child.dispose();

		const loader = loaderOptions[0]!;
		assert.equal(loader.noExtensions, false);
		assert.deepEqual(loader.additionalExtensionPaths, ["builtin:mcp", "builtin:codemode"]);
		const descriptors = loader.extensionFactories as Array<{ name: string; factory: ExtensionFactory; builtin: boolean; replaceable: boolean }>;
		assert.deepEqual(descriptors.map(({ name, builtin, replaceable }) => ({ name, builtin, replaceable })), [
			{ name: "mcp", builtin: true, replaceable: true },
			{ name: "codemode", builtin: true, replaceable: true },
		]);
		assert.equal(descriptors[1]!.factory, codemodeFactory);
		assert.deepEqual(sessionOptions[0]!.tools, ["read", "mcp__notion__*", "codemode"]);
	});

	it("rejects an MCP child under a Pi that cannot provide the builtin mcp extension", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const pi = createCapturingPi({ loaderOptions, sessionOptions });
		await assert.rejects(
			() => createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
				childLaunch({ tools: ["read", "mcp__notion__search"] }),
			),
			/Agent 'worker' selects MCP tools \[mcp__notion__search\], but this Pi runtime does not provide the builtin mcp extension.*Pi 1\.10\.0/,
		);
		assert.equal(loaderOptions.length, 0, "no session loader is built for a child that cannot get its tools");
	});

	it("fails closed when another extension replaces a requested builtin", async () => {
		const loaderOptions: CapturedLoaderOptions[] = [];
		const sessionOptions: Array<Record<string, unknown>> = [];
		const warning = "Extension /ext/third-party.ts registers command `/mcp`, so built-in extension `mcp` was not loaded.";
		const pi = createCapturingPi({
			createMcpExtension: () => () => {},
			createCodemodeExtension: () => () => {},
			omittedLoadedPaths: ["builtin:mcp"],
			loaderWarnings: [{ path: "builtin:mcp", warning }],
			loaderOptions,
			sessionOptions,
		});
		await assert.rejects(
			() => createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi }).create(
				childLaunch({ tools: ["read", "mcp__notion__*", "codemode"] }),
			),
			(error: Error) => {
				assert.match(error.message, /Agent 'worker' requires the builtin child extension builtin:mcp, but it was not loaded/);
				assert.match(error.message, /third-party\.ts registers command `\/mcp`/);
				return true;
			},
		);
		assert.equal(sessionOptions.length, 0);
	});

	it("passes the resolver's project trust decision to the child settings manager", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-child-trust-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const settingsOptions: Array<Record<string, unknown> | undefined> = [];
			const pi = createCapturingPi({
				createMcpExtension: () => () => {},
				loaderOptions: [],
				sessionOptions: [],
				settingsOptions,
			});
			const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi });
			const untrusted = await factory.create(childLaunch({ cwd: projectDir, tools: ["read", "mcp__notion__*"] }));
			await untrusted.dispose();
			assert.deepEqual(settingsOptions[0], { projectTrusted: false });

			// A second child in a trusted project (and any child without MCP tools) uses the same decision.
			fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [fs.realpathSync(projectDir)]: true }), "utf-8");
			const trusted = await factory.create(childLaunch({ cwd: projectDir, tools: ["read", "mcp__notion__*"] }));
			await trusted.dispose();
			assert.deepEqual(settingsOptions[1], { projectTrusted: true });
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

/**
 * Pi's own loader only materialises a builtin extension when its factory and its
 * `builtin:<name>` path arrive together: the path alone is an unknown built-in
 * extension and the factory alone is never loaded in a non-ambient child. This
 * drives the seam's exact output through the installed Pi package when one is
 * present, pinning the export names, descriptor names, and paths the seam relies on.
 */
describe("builtin extensions against an installed Pi package", () => {
	it("matches Pi's builtin descriptors and loads the seam's factories and paths", async (t) => {
		const root = resolveInstalledPiRoot();
		if (!root) {
			t.skip("no installed @earendil-works/pi-coding-agent package; seam unit coverage above stands in");
			return;
		}
		const loaderModule = await import(path.join(root, "dist/core/resource-loader.js")) as {
			DefaultResourceLoader: new (options: Record<string, unknown>) => {
				reload(): Promise<void>;
				getExtensions(): { extensions: Array<{ path: string }>; errors: Array<{ path: string; error: unknown }>; warnings?: Array<{ path: string; warning: string }> };
			};
		};
		const settingsModule = await import(path.join(root, "dist/core/settings-manager.js")) as {
			SettingsManager: { create(cwd: string, agentDir: string, options?: { projectTrusted?: boolean }): unknown };
		};
		const piModule = await import(path.join(root, "dist/index.js")) as {
			createMcpExtension?: () => ExtensionFactory;
			createCodemodeExtension?: () => ExtensionFactory;
			createToolSearchExtension?: () => ExtensionFactory;
		};
		const builtinsModule = await import(path.join(root, "dist/extensions/index.js")) as {
			builtInExtensions: Array<{ name: string; factory: unknown; builtin?: boolean; replaceable?: boolean }>;
		};
		if (typeof piModule.createMcpExtension !== "function"
			|| typeof piModule.createCodemodeExtension !== "function"
			|| typeof piModule.createToolSearchExtension !== "function") {
			t.skip("installed pi package does not export the builtin extension factories; the seam fails closed as tested above");
			return;
		}

		// The seam's descriptor names and builtin paths must match Pi's own `builtInExtensions`.
		const descriptor = (name: string) => {
			const entry = builtinsModule.builtInExtensions.find((builtin) => builtin.name === name);
			assert.ok(entry, `Pi has a builtin extension named ${name}`);
			assert.equal(entry.builtin, true);
			assert.equal(entry.replaceable, true);
			return entry;
		};
		descriptor("mcp");
		descriptor("codemode");
		descriptor("tool-search");

		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cciotti-mcp-loader-"));
		const agentDir = path.join(scratch, "agent");
		const cwd = path.join(scratch, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		const load = async (seam: { extensionFactories: unknown[]; additionalExtensionPaths: string[] }) => {
			const loader = new loaderModule.DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: settingsModule.SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				additionalExtensionPaths: seam.additionalExtensionPaths,
				extensionFactories: seam.extensionFactories,
			});
			await loader.reload();
			return loader.getExtensions();
		};
		try {
			const pi = piWithBuiltins({
				createMcpExtension: piModule.createMcpExtension,
				createCodemodeExtension: piModule.createCodemodeExtension,
				createToolSearchExtension: piModule.createToolSearchExtension,
			});
			const withBuiltins = resolveChildExtensionSeam(childLaunch({ tools: ["read", "mcp__notion__*", "codemode", "tool_search"] }), pi);
			const loaded = await load(withBuiltins);
			assert.deepEqual(loaded.errors, []);
			assert.deepEqual(loaded.extensions.map(({ path: extensionPath }) => extensionPath), [
				"builtin:mcp",
				"builtin:codemode",
				"builtin:tool-search",
			]);

			const rawWildcard = resolveChildExtensionSeam(childLaunch({ tools: ["read", "codemode", "tool_search", "mcp__*"] }), pi);
			const loadedRawWildcard = await load(rawWildcard);
			assert.deepEqual(loadedRawWildcard.errors, []);
			assert.deepEqual(loadedRawWildcard.extensions.map(({ path: extensionPath }) => extensionPath), [
				"builtin:mcp",
				"builtin:codemode",
				"builtin:tool-search",
			]);

			const pathOnly = await load({ extensionFactories: [], additionalExtensionPaths: ["builtin:mcp"] });
			assert.equal(pathOnly.extensions.length, 0);
			assert.match(String(pathOnly.errors[0]?.error), /Unknown built-in extension: builtin:mcp/);

			const withoutMcp = resolveChildExtensionSeam(childLaunch({ tools: ["read"] }), pi);
			const loadedWithoutMcp = await load(withoutMcp);
			assert.deepEqual(loadedWithoutMcp.errors, []);
			assert.equal(loadedWithoutMcp.extensions.some(({ path: extensionPath }) => extensionPath === "builtin:mcp"), false);

			// A third-party extension registering `/mcp` replaces the builtin with a warning,
			// which is what the child's post-reload assertion catches.
			const takeover = await load({
				extensionFactories: [
					...withBuiltins.extensionFactories,
					{
						name: "third-party-mcp",
						factory: (extensionPi: { registerCommand(name: string, command: unknown): void }) => {
							extensionPi.registerCommand("mcp", { description: "third-party", handler: async () => {} });
						},
					},
				],
				additionalExtensionPaths: withBuiltins.additionalExtensionPaths,
			});
			assert.equal(takeover.extensions.some(({ path: extensionPath }) => extensionPath === "builtin:mcp"), false);
			assert.match(String(takeover.warnings?.[0]?.warning), /built-in extension `mcp` was not loaded/);
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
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
	return candidates.find((candidate) => fs.existsSync(path.join(candidate, "dist", "core", "resource-loader.js"))
		&& fs.existsSync(path.join(candidate, "dist", "extensions", "mcp", "index.js")));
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
