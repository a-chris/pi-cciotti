/**
 * Subagent model readiness.
 *
 * An agent is ready to launch only when its effective config carries an explicit
 * model: agent frontmatter, `subagents.agentOverrides.<name>.model`,
 * `subagents.agentOverridesByProvider.<provider>.<name>.model`, or an applied
 * `subagents.defaultModel`. The literal `"inherit"` is an explicit operator choice to
 * pin the parent session model, so it counts; only the implicit
 * `agent.model === undefined` parent-session fallback is unconfigured.
 */

import { discoverAgentSnapshot, type AgentConfig } from "./agents.ts";
import { mergeRuntimeAgents, type RuntimeAgentOwner } from "./runtime-agent-registry.ts";
import { INHERIT_MODEL } from "../runs/shared/model-resolution.ts";

/** An effective agent carries an explicit model, including the literal `"inherit"` sentinel. */
export function isModelConfigured(agent: AgentConfig): boolean {
	return agent.model !== undefined;
}

/**
 * Only runnable configured-definition agents need a model. Disabled agents never launch,
 * external runners resolve their own model, and runtime-registered agents belong to the
 * extension that registered them.
 */
export function isModelGateEligible(agent: AgentConfig): boolean {
	if (agent.disabled === true) return false;
	if (agent.runner?.type === "external-cli" || agent.runner?.type === "external-job") return false;
	return agent.source !== "runtime";
}

/** Gate-eligible agents without an explicit model, sorted by name. */
export function findAgentsMissingModel(agents: readonly AgentConfig[]): AgentConfig[] {
	return agents
		.filter((agent) => isModelGateEligible(agent) && !isModelConfigured(agent))
		.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * The effective, deduped agent list for a cwd (project > user > package > builtin) plus
 * runtime agents — the same set the executor discovers. Callers pass the parent session's
 * model provider so `agentOverridesByProvider` materializes exactly as it does at launch.
 */
export function collectEffectiveAgents(pi: RuntimeAgentOwner, cwd: string, preferredModelProvider?: string): AgentConfig[] {
	const snapshot = discoverAgentSnapshot(cwd, "both", preferredModelProvider);
	const configuredAgents = [...snapshot.all.builtin, ...snapshot.all.package, ...snapshot.all.user, ...snapshot.all.project];
	return mergeRuntimeAgents(pi, { agents: snapshot.effective.agents }, configuredAgents).agents;
}

/** A launch parameter carries a model when it is a non-empty string; `undefined` and `""` do not. */
export function hasExplicitLaunchModel(value: unknown): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

export function formatModelGateError(missing: ReadonlyArray<Pick<AgentConfig, "name">>): string {
	const names = missing.map((agent) => `'${agent.name}'`).join(", ");
	const remediation = missing.length === 1
		? `set agentOverrides.${missing[0]!.name}.model`
		: "set agentOverrides.<name>.model for each";
	return `Subagents are not set up yet: no model configured for ${names}. Run /subagents-onboarding or ${remediation} (use "${INHERIT_MODEL}" to pin the parent session model).`;
}

/** A workflow child was resolved to an agent that has no model and no explicit launch model. */
export class SubagentModelGateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SubagentModelGateError";
	}
}

/** A workflow child's effective model: `{ ...workflowDefaults, ...childParams }` applies the
 * child's own `model` key even when its value is `undefined` or `""`, so an empty child value
 * overwrites a set workflow default. Admission and the launch backstop must apply the same rule. */
export function resolveWorkflowChildModel(childParams: Record<string, unknown>, workflowDefaults: { model?: unknown }): unknown {
	return Object.hasOwn(childParams, "model") ? childParams.model : workflowDefaults.model;
}

/**
 * Backstop for workflow children launched without passing through admission: throw when the
 * resolved agent is gate-eligible, has no model of its own, and its effective launch model is
 * empty. Resume children are exempt — the original launch bound the model.
 */
export function assertWorkflowChildModelConfigured(
	agent: AgentConfig | undefined,
	childParams: Record<string, unknown>,
	workflowDefaults: { model?: unknown },
): void {
	if (!agent || !isModelGateEligible(agent) || isModelConfigured(agent)) return;
	if (hasExplicitLaunchModel(resolveWorkflowChildModel(childParams, workflowDefaults))) return;
	throw new SubagentModelGateError(formatModelGateError([agent]));
}
