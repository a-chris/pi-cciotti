/**
 * In-process child sessions.
 *
 * A child is a pi `AgentSession` created inside the process that owns it: the
 * parent pi process for foreground children, the detached runner process for
 * background children. The factory is injectable so tests can script a child
 * without the real runtime; the default implementation wraps
 * `createAgentSession` from a pi package module.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import { pinChildCacheRetention } from "../../shared/child-cache-retention.ts";
import { getAgentDir } from "../../shared/utils.ts";
import type { ChildRuntimeConfig } from "./child-runtime-config.ts";
import { isPiProjectTrusted } from "./mcp-builtin-tools.ts";
import type { RequiredChildExtensionSnapshot } from "../../shared/required-child-extensions.ts";

export interface ChildSessionEvent {
	type: string;
	[key: string]: unknown;
}

/** Mirror pi's JSON event projection: `message_update` drops the partial message. */
export function projectChildSessionEventForJson(event: ChildSessionEvent): unknown {
	if (event.type !== "message_update") return event;
	const assistantMessageEvent = event.assistantMessageEvent as Record<string, unknown> | undefined;
	if (!assistantMessageEvent || typeof assistantMessageEvent !== "object") return event;
	const { partial: _partial, ...delta } = assistantMessageEvent;
	return { type: "message_update", usage: (event.message as { usage?: unknown } | undefined)?.usage, assistantMessageEvent: delta };
}

interface ChildSessionExtensionError {
	extensionPath: string;
	event: string;
	error: unknown;
}

interface ChildHookExtension {
	name: string;
	factory: (pi: ExtensionAPI) => void;
}

/**
 * Pi 1.10 builtin extension descriptor (see `builtInExtensions` in pi-coding-agent).
 * The peer types this package compiles against predate `builtin`/`replaceable`, so
 * the two flags are declared here; the loader reads them off the same object.
 */
interface ChildBuiltinExtension {
	name: string;
	factory: ExtensionFactory;
	builtin: true;
	replaceable: true;
}

/** Pi 1.10 exports the factories of its builtin extensions (see `builtInExtensions` in pi-coding-agent). */
type PiBuiltinFactoryExport = "createMcpExtension" | "createCodemodeExtension" | "createToolSearchExtension";
type PiCodingAgentModuleWithBuiltins = PiCodingAgentModule & {
	createMcpExtension?: () => ExtensionFactory;
	createCodemodeExtension?: () => ExtensionFactory;
	createToolSearchExtension?: () => ExtensionFactory;
};

interface ChildBuiltinExtensionSpec {
	/** Extension name Pi's loader looks up for the `builtin:<name>` path. */
	name: string;
	factoryExport: PiBuiltinFactoryExport;
	path: string;
	/** Tool name in the child allowlist that asks for this builtin (`mcp` = any `mcp__` entry). */
	trigger: "mcp" | "codemode" | "tool_search";
}

/**
 * Pi's builtin extensions a child session loads on demand. `mcp` connects the
 * configured servers; `codemode` and `tool_search` are the tools that reach MCP
 * tools Pi does not declare to the model (the default `codemode` exposure and
 * `deferred`), and a child gets whichever one its resolved exposure needs.
 */
const CHILD_BUILTIN_EXTENSIONS: readonly ChildBuiltinExtensionSpec[] = [
	{ name: "mcp", factoryExport: "createMcpExtension", path: "builtin:mcp", trigger: "mcp" },
	{ name: "codemode", factoryExport: "createCodemodeExtension", path: "builtin:codemode", trigger: "codemode" },
	{ name: "tool-search", factoryExport: "createToolSearchExtension", path: "builtin:tool-search", trigger: "tool_search" },
];

/** True when a child's effective tool allowlist names `mcp__` tools or server patterns. */
export function childRequestsMcpTools(tools: readonly string[] | undefined): boolean {
	return tools?.some((tool) => tool.startsWith("mcp__")) === true;
}

export interface ChildExtensionLoadingSeam {
	extensionFactories: InlineExtension[];
	additionalExtensionPaths: string[];
	/**
	 * The `builtin:<name>` paths this seam requested. Pi's loader drops a replaceable
	 * builtin with a warning when another loaded extension registers one of its tools
	 * or commands, so the child asserts these actually loaded.
	 */
	builtinExtensionPaths: string[];
}

function childRequestsBuiltin(spec: ChildBuiltinExtensionSpec, tools: readonly string[] | undefined): boolean {
	if (spec.trigger === "mcp") return childRequestsMcpTools(tools);
	return tools?.includes(spec.trigger) === true;
}

function missingBuiltinExtensionMessage(agentName: string | undefined, spec: ChildBuiltinExtensionSpec, mcpEntries: readonly string[]): string {
	const subject = agentName ? `Agent '${agentName}'` : "Child session";
	const selecting = mcpEntries.length > 0 ? ` selects MCP tools [${mcpEntries.join(", ")}]` : "";
	const missing = `this Pi runtime does not provide the builtin ${spec.name} extension`;
	const lead = spec.trigger === "mcp"
		? `${subject}${selecting}, but ${missing}.`
		: mcpEntries.length > 0
			? `${subject}${selecting}, which Pi reaches through the ${spec.trigger} tool, but ${missing}.`
			: `${subject} names the ${spec.trigger} tool, but ${missing}.`;
	const remedy = spec.trigger === "mcp"
		? "remove the mcp: entries from the agent's tools"
		: `remove the '${spec.trigger}' entry (or the mcp: entries that need it) from the agent's tools`;
	return `${lead} These tools require Pi 1.10.0 or newer: upgrade Pi, or ${remedy}.`;
}

/**
 * Extension seam for one child session. Pi's SDK session does not load builtin
 * extensions unless it gets both the `builtin: true` factory and the
 * `builtin:<name>` path, so a child whose allowlist names `mcp__` entries gets
 * Pi's own `mcp` extension and one whose plan needs them gets the `codemode` or
 * `tool-search` builtin; every other child loads nothing extra. The `mcp__*`
 * exclusion an explicit allowlist emits is not in `tools` and never triggers this.
 */
export function resolveChildExtensionSeam(
	launch: Pick<ChildSessionLaunch, "tools" | "hooks" | "extensionPaths" | "runtime">,
	pi: PiCodingAgentModule,
): ChildExtensionLoadingSeam {
	const additionalExtensionPaths = [...launch.extensionPaths];
	const requested = CHILD_BUILTIN_EXTENSIONS.filter((spec) => childRequestsBuiltin(spec, launch.tools));
	if (requested.length === 0) {
		return { extensionFactories: launch.hooks, additionalExtensionPaths, builtinExtensionPaths: [] };
	}
	const extensionFactories = [...launch.hooks];
	const builtinExtensionPaths: string[] = [];
	const mcpEntries = (launch.tools ?? []).filter((tool) => tool.startsWith("mcp__"));
	for (const spec of requested) {
		const create = (pi as PiCodingAgentModuleWithBuiltins)[spec.factoryExport];
		if (typeof create !== "function") {
			throw new Error(missingBuiltinExtensionMessage(launch.runtime.agent, spec, mcpEntries));
		}
		const builtin: ChildBuiltinExtension = {
			name: spec.name,
			factory: create(),
			builtin: true,
			replaceable: true,
		};
		extensionFactories.push(builtin);
		if (!additionalExtensionPaths.includes(spec.path)) additionalExtensionPaths.push(spec.path);
		builtinExtensionPaths.push(spec.path);
	}
	return { extensionFactories, additionalExtensionPaths, builtinExtensionPaths };
}

/**
 * A loaded extension that registers the same tool or command replaces a
 * replaceable builtin: Pi drops the builtin and only records a loader warning, so
 * without this check a child would silently start with none of the tools it asked
 * for. Fail closed and quote the loader's own warnings.
 */
function assertRequestedBuiltinsLoaded(
	seam: ChildExtensionLoadingSeam,
	launch: Pick<ChildSessionLaunch, "runtime">,
	result: { extensions: Array<{ path: string }>; warnings?: Array<{ path: string; warning: string }> },
): void {
	if (seam.builtinExtensionPaths.length === 0) return;
	const loaded = new Set(result.extensions.map(({ path: extensionPath }) => extensionPath));
	const missing = seam.builtinExtensionPaths.filter((builtinPath) => !loaded.has(builtinPath));
	if (missing.length === 0) return;
	const subject = launch.runtime.agent ? `Agent '${launch.runtime.agent}'` : "Child session";
	const warnings = (result.warnings ?? [])
		.filter(({ path: warningPath }) => missing.includes(warningPath))
		.map(({ warning }) => warning);
	throw new Error(
		`${subject} requires the builtin child extension${missing.length === 1 ? "" : "s"} ${missing.join(", ")}, but ${missing.length === 1 ? "it was" : "they were"} not loaded`
			+ `${warnings.length > 0 ? `: ${warnings.join("; ")}` : ", and the loader reported no warning."}`,
	);
}

export type ChildSessionStorage =
	| { kind: "file"; sessionFile: string }
	| { kind: "dir"; sessionDir: string }
	| { kind: "default" }
	| { kind: "memory" };

export interface ChildSessionLaunch {
	cwd: string;
	/** Process-local provider source owned by the invoking foreground parent. */
	parentProviderRegistry?: ParentProviderRegistry;
	storage: ChildSessionStorage;
	/** Model reference as the agent config names it (`provider/id`, optionally `:thinking`). */
	model?: string;
	/** Explicit tool allowlist; undefined keeps pi's defaults. */
	tools?: string[];
	excludeTools?: string[];
	/** Extension files loaded for this child in addition to the inline hooks. */
	extensionPaths: string[];
	/** Canonical required paths and safe evidence identities for fail-closed loading. */
	requiredExtensions?: RequiredChildExtensionSnapshot;
	/**
	 * Discover the ambient extensions (agent dir, project, settings) the way a
	 * `pi` process would. False loads only `extensionPaths` and `hooks`.
	 */
	ambientExtensions: boolean;
	hooks: ChildHookExtension[];
	noSkills: boolean;
	noContextFiles: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string;
	/**
	 * Environment values that extensions loaded into the child read from
	 * `process.env`. Applied to the hosting process while the session is created
	 * and its extensions load and start; launches in one process take that
	 * window one at a time. An undefined value removes the variable.
	 */
	processEnv?: Record<string, string | undefined>;
	/** The typed runtime config the hooks were built from; informational for factories. */
	runtime: ChildRuntimeConfig;
	onExtensionError?: (error: ChildSessionExtensionError) => void;
}

export interface ChildSession {
	subscribe(listener: (event: ChildSessionEvent) => void): () => void;
	/** Resolves when the run ends, including after abort. */
	prompt(text: string): Promise<void>;
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
	abort(): Promise<void>;
	/** Emits `session_shutdown` to the child's extensions and disposes the session; resolves once that shutdown work is done. */
	dispose(): Promise<void>;
	/** True while Pi still has steering or follow-up input that has not started a turn. */
	hasQueuedMessages?(): boolean;
	readonly messages: readonly AgentMessage[];
	readonly sessionFile: string | undefined;
	readonly sessionId: string;
	readonly modelId: string | undefined;
	/** Set by the foreground host once the run detached; `factory.dispose()` leaves such children running. */
	detached?: boolean;
	/** Set by `factory.dispose()` before it aborts the child, so the host can report the stop truthfully. */
	shutDown?: boolean;
}

export function childSessionHasQueuedMessages(session: ChildSession | undefined): boolean {
	try {
		return session?.hasQueuedMessages?.() === true;
	} catch {
		return false;
	}
}

export interface ChildSessionFactory {
	create(launch: ChildSessionLaunch): Promise<ChildSession>;
	/** Abort and dispose every live attached child; detached children keep running and hold the shared runtime. */
	dispose(): Promise<void>;
}

export type PiCodingAgentModule = typeof import("@earendil-works/pi-coding-agent");

export interface DefaultChildSessionFactoryOptions {
	/**
	 * Loads the pi package the sessions are created from. The parent process
	 * uses the host's in-process module; the detached runner imports the
	 * installed package by absolute path.
	 */
	loadPiCodingAgent?: () => Promise<PiCodingAgentModule>;
	/** Upper bound on a disposed child's `session_shutdown` handlers before the session is dropped anyway. */
	shutdownTimeoutMs?: number;
}

type ModelRuntimeInstance = Awaited<ReturnType<PiCodingAgentModule["ModelRuntime"]["create"]>>;

export type ParentProviderRegistry = Pick<ModelRuntimeInstance, "getRegisteredProviderIds" | "getRegisteredProviderConfig" | "getRegisteredNativeProvider">;

function inheritParentProviders(modelRuntime: ModelRuntimeInstance, parentProviders: ParentProviderRegistry, claimedProviderIds: ReadonlySet<string>, onError: ((error: ChildSessionExtensionError) => void) | undefined): boolean {
	let providerIds: readonly string[];
	try {
		providerIds = parentProviders.getRegisteredProviderIds();
	} catch (error) {
		onError?.({ extensionPath: "<parent-providers>", event: "inherit_provider", error });
		throw new Error(`Failed to enumerate parent providers: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	let registered = false;
	for (const providerId of new Set(providerIds)) {
		if (claimedProviderIds.has(providerId)) continue;
		try {
			const native = parentProviders.getRegisteredNativeProvider(providerId);
			const config = native ? undefined : parentProviders.getRegisteredProviderConfig(providerId);
			if (native) modelRuntime.registerNativeProvider(native);
			else if (config) modelRuntime.registerProvider(providerId, config);
			else throw new Error(`Parent provider '${providerId}' has no registered native provider or config.`);
			registered = true;
		} catch (error) {
			onError?.({ extensionPath: `<parent-provider:${providerId}>`, event: "inherit_provider", error });
			throw new Error(`Failed to inherit parent provider '${providerId}': ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	return registered;
}

const CHILD_PROMPT_RUNTIME_EXTENSION_PATH = "<inline:pi-cciotti:prompt-runtime>";

/** The prompt runtime filters parent-only context before ambient extensions inspect
 *  the child prompt. Other inline hooks keep their normal position after ambient
 *  extensions, and ambient extension order stays unchanged. */
function prioritizeChildPromptRuntime<T extends { extensions: Array<{ path: string }> }>(result: T): T {
	const index = result.extensions.findIndex(({ path }) => path === CHILD_PROMPT_RUNTIME_EXTENSION_PATH);
	if (index <= 0) return result;
	const extensions = [...result.extensions];
	const [promptRuntime] = extensions.splice(index, 1);
	if (!promptRuntime) return result;
	extensions.unshift(promptRuntime);
	return { ...result, extensions };
}

/** One launch at a time from env application through `session_start`, so parallel launches never observe each other's `processEnv` while their extensions load and start. */
let loading: Promise<unknown> = Promise.resolve();

/**
 * pi caches extension factories per process and clears that cache only when a
 * loader reloads a second time, so every child in one process would share each
 * extension's module state. Marking the child's loader as already loaded makes
 * its first `reload()` clear the cache, so the child gets its own instances the
 * way a separate process had them. The flag is a private field of pi's loader.
 */
function resetExtensionCacheOnReload(loader: object): boolean {
	if (!("loaded" in loader)) return false;
	(loader as { loaded: boolean }).loaded = true;
	return true;
}

function applyProcessEnv(values: Record<string, string | undefined> | undefined): void {
	if (!values) return;
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

function flushQueuedProviderRegistrations(loader: InstanceType<PiCodingAgentModule["DefaultResourceLoader"]>, modelRuntime: ModelRuntimeInstance, onError: ((error: ChildSessionExtensionError) => void) | undefined, requiredPaths: ReadonlySet<string>): { claimedProviderIds: Set<string>; registered: boolean } {
	const claimedProviderIds = new Set<string>();
	if (!("getExtensions" in loader) || typeof loader.getExtensions !== "function") return { claimedProviderIds, registered: false };
	const { runtime } = loader.getExtensions();
	let registered = false;
	for (const { name, config, extensionPath } of runtime.pendingProviderRegistrations ?? []) {
		claimedProviderIds.add(name);
		try {
			modelRuntime.registerProvider(name, config);
			registered = true;
		} catch (error) {
			onError?.({ extensionPath, event: "register_provider", error });
			if (requiredPaths.has(extensionPath)) throw new Error(`Required child extension provider registration failed for '${extensionPath}': ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (Array.isArray(runtime.pendingProviderRegistrations)) runtime.pendingProviderRegistrations = [];
	for (const { provider, extensionPath } of runtime.pendingNativeProviderRegistrations ?? []) {
		claimedProviderIds.add(provider.id);
		try {
			modelRuntime.registerNativeProvider(provider);
			registered = true;
		} catch (error) {
			onError?.({ extensionPath, event: "register_provider", error });
			if (requiredPaths.has(extensionPath)) throw new Error(`Required child extension provider registration failed for '${extensionPath}': ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (Array.isArray(runtime.pendingNativeProviderRegistrations)) runtime.pendingNativeProviderRegistrations = [];
	return { claimedProviderIds, registered };
}

/**
 * Default factory: detached/background sessions retain the existing shared
 * runtime; each parent-bound foreground launch gets an isolated runtime.
 */
export function createDefaultChildSessionFactory(options: DefaultChildSessionFactoryOptions = {}): ChildSessionFactory {
	const loadPiCodingAgent = options.loadPiCodingAgent ?? (() => import("@earendil-works/pi-coding-agent"));
	const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
	let runtime: ReturnType<PiCodingAgentModule["ModelRuntime"]["create"]> | undefined;
	const live = new Set<ChildSession>();
	/** Extension shutdowns still running for disposed children; `dispose()` waits for them. */
	const shutdowns = new Set<Promise<void>>();
	const sharedRuntime = async (pi: PiCodingAgentModule) => {
		runtime ??= pi.ModelRuntime.create().catch((error: unknown) => {
			runtime = undefined;
			throw error;
		});
		return runtime;
	};
	return {
		async create(launch) {
			const pi = await loadPiCodingAgent();
			const modelRuntime = launch.parentProviderRegistry
				? await pi.ModelRuntime.create()
				: await sharedRuntime(pi);
			const agentDir = getAgentDir();
			// Pi's `SettingsManager.create` trusts the project by default. Give the child the
			// same trust decision the launch resolver used, so its builtin `mcp` extension
			// cannot read an untrusted `<cwd>/.pi/mcp.json` the resolver refused to read
			// (nor any other trust-gated project resource).
			const settingsManager = pi.SettingsManager.create(launch.cwd, agentDir, {
				projectTrusted: isPiProjectTrusted(agentDir, launch.cwd),
			});
			// Foreground children share Pi's global theme with the parent, so reinitializing it
			// would overwrite the parent's active light/dark appearance. Detached runners have
			// no initialized theme and must initialize one for headless extension renderers.
			const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
			const themeInitialized = Boolean((globalThis as Record<symbol, unknown>)[themeKey]);
			if (!themeInitialized && typeof pi.initTheme === "function") pi.initTheme(settingsManager.getTheme());
			// Resolved before the loader exists: a child that names MCP tools needs Pi's
			// builtin `mcp` extension plus the discovery tool its exposure needs, and an
			// unsupported Pi fails here instead of starting a child that would silently
			// have no MCP tools.
			const seam = resolveChildExtensionSeam(launch, pi);
			const loader = new pi.DefaultResourceLoader({
				cwd: launch.cwd,
				agentDir,
				settingsManager,
				noExtensions: !launch.ambientExtensions,
				noSkills: launch.noSkills,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: launch.noContextFiles,
				additionalExtensionPaths: seam.additionalExtensionPaths,
				extensionFactories: seam.extensionFactories,
				extensionsOverride: prioritizeChildPromptRuntime,
				...(launch.systemPrompt !== undefined ? { systemPrompt: launch.systemPrompt } : {}),
				...(launch.appendSystemPrompt !== undefined ? { appendSystemPrompt: [launch.appendSystemPrompt] } : {}),
			});
			const open = async () => {
				const requiredPaths = new Set((launch.requiredExtensions ?? []).map(({ path }) => path));
				applyProcessEnv(launch.processEnv);
				if (!resetExtensionCacheOnReload(loader) && (launch.ambientExtensions || seam.additionalExtensionPaths.length)) launch.onExtensionError?.({ extensionPath: "<loader>", event: "load", error: new Error("pi's extension cache reset is unavailable; extensions loaded into this child share module state with other sessions in this process.") });
				await loader.reload();
				const inspectExtensions = requiredPaths.size > 0 || seam.builtinExtensionPaths.length > 0;
				const extensionsResult = inspectExtensions ? loader.getExtensions() : undefined;
				const loadErrors = requiredPaths.size > 0
					? extensionsResult!.errors.filter(({ path }) => requiredPaths.has(path)) : [];
				if (loadErrors.length > 0) throw new Error(`Required child extension failed to load: ${loadErrors.map(({ path, error }) => `${path}: ${error}`).join("; ")}`);
				if (extensionsResult) assertRequestedBuiltinsLoaded(seam, launch, extensionsResult);

				const queued = flushQueuedProviderRegistrations(loader, modelRuntime, launch.onExtensionError, requiredPaths);
				const inherited = launch.parentProviderRegistry
					? inheritParentProviders(modelRuntime, launch.parentProviderRegistry, queued.claimedProviderIds, launch.onExtensionError)
					: false;
				if (queued.registered || inherited) {
					try {
						await modelRuntime.refresh({ allowNetwork: false });
					} catch (error) {
						launch.onExtensionError?.({ extensionPath: "<provider-refresh>", event: "refresh_providers", error });
						throw new Error(`Failed to refresh child providers: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
					}
				}
				const sessionManager = launch.storage.kind === "file"
					? pi.SessionManager.open(launch.storage.sessionFile, undefined, launch.cwd)
					: launch.storage.kind === "dir"
						? pi.SessionManager.create(launch.cwd, launch.storage.sessionDir)
						: launch.storage.kind === "memory"
							? pi.SessionManager.inMemory(launch.cwd)
							: pi.SessionManager.create(launch.cwd);
				const resolvedModel = launch.model
					? pi.resolveCliModel({ cliModel: launch.model, modelRuntime })
					: undefined;
				if (resolvedModel?.error) throw new Error(resolvedModel.error);
				const { session } = await pi.createAgentSession({
					cwd: launch.cwd,
					agentDir,
					modelRuntime,
					...(resolvedModel?.model ? { model: resolvedModel.model } : {}),
					...(resolvedModel?.thinkingLevel ? { thinkingLevel: resolvedModel.thinkingLevel } : {}),
					...(launch.tools ? { tools: launch.tools } : {}),
					...(launch.excludeTools?.length ? { excludeTools: launch.excludeTools } : {}),
					resourceLoader: loader,
					sessionManager,
					settingsManager,
					sessionStartEvent: { type: "session_start", reason: "startup" },
				});
				pinChildCacheRetention(session.agent);
				try {
					await session.bindExtensions({
						mode: "print",
						onError: (error) => launch.onExtensionError?.({ extensionPath: error.extensionPath, event: error.event, error: error.error }),
					});
				} catch (error) {
					session.dispose();
					throw error;
				}
				return session;
			};
			const opened = loading.catch(() => {}).then(open);
			loading = opened;
			const session = await opened;
			let pending: Promise<void> | undefined;
			// pi's own hosts emit `session_shutdown` before disposing a session so the
			// extensions loaded into it (ambient extensions included) release their
			// watchers, servers, and timers. Do the same, then dispose.
			const shutdown = async (): Promise<void> => {
				try {
					const runner = session.extensionRunner;
					if (runner.hasHandlers("session_shutdown")) {
						await Promise.race([runner.emit({ type: "session_shutdown", reason: "quit" }), new Promise<void>((resolve) => setTimeout(resolve, shutdownTimeoutMs).unref?.())]);
					}
				} catch (error) {
					launch.onExtensionError?.({ extensionPath: "<session>", event: "session_shutdown", error });
				} finally {
					session.dispose();
				}
			};
			const child: ChildSession = {
				subscribe: (listener) => session.subscribe((event) => listener(event as unknown as ChildSessionEvent)),
				prompt: (text) => session.prompt(text),
				steer: (text) => session.steer(text),
				followUp: (text) => session.followUp(text),
				abort: () => session.abort(),
				hasQueuedMessages: () => session.agent?.hasQueuedMessages?.() === true,
				dispose: () => {
					if (!pending) {
						live.delete(child);
						const shutdownDone = shutdown();
						pending = shutdownDone;
						shutdowns.add(shutdownDone);
						void shutdownDone.finally(() => shutdowns.delete(shutdownDone));
					}
					return pending;
				},
				get messages() { return session.messages; },
				get sessionFile() { return session.sessionFile; },
				get sessionId() { return session.sessionId; },
				get modelId() { return session.model ? `${session.model.provider}/${session.model.id}` : undefined; },
			};
			live.add(child);
			return child;
		},
		async dispose() {
			const children = [...live].filter((child) => !child.detached);
			for (const child of children) child.shutDown = true;
			await Promise.allSettled(children.map((child) => child.abort()));
			for (const child of children) {
				try { void child.dispose(); } catch { /* best effort */ }
			}
			await Promise.allSettled([...shutdowns]);
			if (live.size === 0) runtime = undefined;
		},
	};
}

let activeFactory: ChildSessionFactory | undefined;
let activeFactoryModule: string | undefined;

/** The process-wide factory foreground runs use unless a run passes its own. */
export function childSessionFactory(): ChildSessionFactory {
	activeFactory ??= createDefaultChildSessionFactory();
	return activeFactory;
}

/** Default factory; detached runners use the same boundary. */
export function createPlacementChildSessionFactory(options: DefaultChildSessionFactoryOptions = {}): ChildSessionFactory {
	return createDefaultChildSessionFactory(options);
}

/**
 * Replace the process-wide factory. Tests install a scripted factory; passing
 * undefined restores the default on next use.
 */
export function setChildSessionFactory(factory: ChildSessionFactory | undefined): void {
	activeFactory = factory;
}

/**
 * Module path the detached background runner imports its child session factory
 * from. Tests point it at a scripted factory; production launches leave it
 * unset and the runner creates real sessions from the installed pi package.
 */
export function childSessionFactoryModule(): string | undefined {
	return activeFactoryModule;
}

export function setChildSessionFactoryModule(modulePath: string | undefined): void {
	activeFactoryModule = modulePath;
}

/** Abort and dispose every live in-process child and release the shared runtime. */
export async function disposeChildSessions(): Promise<void> {
	const factory = activeFactory;
	if (!factory) return;
	await factory.dispose();
}
