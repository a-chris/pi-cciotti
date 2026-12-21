import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createChildHooks } from "../../src/runs/shared/child-hooks.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { evaluateChildToolDiagnostic, type ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";

function baseConfig(overrides: Partial<ChildRuntimeConfig> = {}): ChildRuntimeConfig {
	return { depth: 1, waitTool: { enabled: true }, fast: false, ...overrides };
}

interface FakePi {
	handlers: Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>;
	tools: Array<{ name: string }>;
	api: unknown;
}

function fakePi(available: string[]): FakePi {
	const handlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>();
	const tools: Array<{ name: string }> = [];
	const api = {
		on(event: string, handler: (event?: unknown, ctx?: unknown) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool(tool: { name: string }) { tools.push(tool); },
		getAllTools: () => [...available, ...tools.map((tool) => tool.name)].map((name) => ({ name })),
		events: { on() {}, emit() {} },
		sendMessage() {},
		getThinkingLevel: () => "off",
	};
	return { handlers, tools, api };
}

describe("child runtime config", () => {
	it("creates the prompt runtime hook always and the fast hook on demand", () => {
		assert.deepEqual(createChildHooks(baseConfig()).map((hook) => hook.name), ["pi-cciotti:prompt-runtime"]);
		assert.deepEqual(createChildHooks(baseConfig({ fast: true })).map((hook) => hook.name), ["pi-cciotti:prompt-runtime", "pi-cciotti:fast-mode"]);
		assert.deepEqual(createChildHooks(baseConfig({ fast: false })).map((hook) => hook.name), ["pi-cciotti:prompt-runtime"]);
	});


	it("hooks read the config object", async () => {
		const diagnostics: unknown[] = [];
		const captured: unknown[] = [];
		const config = baseConfig({
			agent: "config-agent",
			requiredTools: ["read", "fixture_search"],
			toolDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
			structuredOutput: { schema: { type: "object" }, capture: (value) => captured.push(value) },
			inheritProjectContext: true,
			inheritGlobalContext: true,
			inheritSkills: true,
		});
		const pi = fakePi(["read"]);
		for (const hook of createChildHooks(config)) hook.factory(pi.api as never);

		assert.throws(() => pi.handlers.get("agent_start")?.[0]?.({}), /Agent 'config-agent' requested unavailable child tools: fixture_search/);
		assert.deepEqual(diagnostics, [{ agent: "config-agent", required: ["read", "fixture_search"], available: ["read", "bg_wait", "structured_output"], missing: ["fixture_search"] }]);

		const structured = pi.tools.find((tool) => tool.name === "structured_output") as { execute: (id: string, params: { value: unknown }) => Promise<unknown> } | undefined;
		assert.ok(structured, "structured_output tool registered from config");
		await structured.execute("call-1", { value: { done: true } });
		assert.deepEqual(captured, [{ done: true }]);

		const rewritten = await pi.handlers.get("before_agent_start")?.[0]?.({ systemPrompt: "base prompt" }) as { systemPrompt: string } | undefined;
		assert.match(rewritten?.systemPrompt ?? "", /strict structured output contract/);
	});

	it("evaluates the tool diagnostic against the available tools", () => {
		assert.equal(evaluateChildToolDiagnostic(baseConfig(), ["read"]), undefined);
		assert.equal(evaluateChildToolDiagnostic(baseConfig({ requiredTools: ["read"] }), ["read", "write"]), undefined);
		assert.deepEqual(
			evaluateChildToolDiagnostic(baseConfig({ agent: "worker", requiredTools: ["read", "mcp__server__search"], mcpDirectTools: ["mcp__server__search"] }), ["read"]),
			{ agent: "worker", required: ["read", "mcp__server__search"], available: ["read"], missing: ["mcp__server__search"], missingMcpDirectTools: ["mcp__server__search"] },
		);
		assert.deepEqual(
			evaluateChildToolDiagnostic(baseConfig({ agent: "worker", requiredTools: ["mcp__server__search"], mcpDirectTools: ["mcp__server__*", "mcp__server__read"] }), ["mcp__server__read", "mcp__server__write"]),
			{ agent: "worker", required: ["mcp__server__search"], available: ["mcp__server__read", "mcp__server__write"], missing: ["mcp__server__search"] },
		);
	});

	it("matches whole-server pattern requirements against registered tools or pending namespaces", () => {
		const patternConfig = baseConfig({ agent: "worker", requiredTools: ["read", "mcp__server__*"], mcpDirectTools: ["mcp__server__*"] });
		// A registered tool of the server matches the whole-server pattern.
		assert.equal(evaluateChildToolDiagnostic(patternConfig, ["read", "mcp__server__search"]), undefined);
		// A pending namespace covers the pattern while the server connects.
		assert.equal(evaluateChildToolDiagnostic(patternConfig, ["read"], ["mcp__server"]), undefined);
		// Another server's pending namespace does not cover it.
		const missing = {
			agent: "worker",
			required: ["read", "mcp__server__*"],
			available: ["read"],
			missing: ["mcp__server__*"],
			missingMcpDirectTools: ["mcp__server__*"],
		};
		assert.deepEqual(evaluateChildToolDiagnostic(patternConfig, ["read"], ["mcp__other"]), missing);
		// No matching tool and no pending namespace is a missing requirement, not silent success.
		assert.deepEqual(evaluateChildToolDiagnostic(patternConfig, ["read"]), missing);
		// Exact names still need a registered tool: a pending namespace cannot confirm them.
		assert.deepEqual(
			evaluateChildToolDiagnostic(baseConfig({ agent: "worker", requiredTools: ["mcp__server__search"], mcpDirectTools: ["mcp__server__search"] }), ["read"], ["mcp__server"]),
			{ agent: "worker", required: ["mcp__server__search"], available: ["read"], missing: ["mcp__server__search"], missingMcpDirectTools: ["mcp__server__search"] },
		);
	});
});
