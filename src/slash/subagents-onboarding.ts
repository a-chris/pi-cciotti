/**
 * `/subagents-onboarding` — walk the operator through picking an explicit model for every
 * runnable subagent that lacks one. Each pick is persisted immediately, so cancelling keeps
 * completed picks and the launch gate keeps rejecting only the still-unconfigured agents.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { collectEffectiveAgents, findAgentsMissingModel } from "../agents/model-readiness.ts";
import type { AgentConfig } from "../agents/agents.ts";
import {
	chooseOverrideScope,
	isReadOnlyExtraAgent,
	liveAvailableModels,
	readOnlyAgentMessage,
	saveAgentModel,
	savesThroughSettings,
	selectFromList,
	sendAdminMessage,
} from "./subagents-admin.ts";
import type { SelectorItem } from "./selector.ts";

export type OnboardingOutcome = "nothing-missing" | "completed" | "cancelled" | "already-open" | "no-ui" | "unsavable-only";

const INHERIT_MODEL = "inherit";
const INHERIT_MODEL_LABEL = "Inherit parent session model";

type OverrideScope = "user" | "project";

/** The manual onboarding command and the session-start auto-trigger share this guard so two wizards never race. */
let onboardingActive = false;

function manualSettingsPath(agentName: string): string {
	return `subagents.agentOverrides.${agentName}.model`;
}

function unsavableNote(unsavable: readonly AgentConfig[]): string {
	if (unsavable.length === 0) return "";
	const names = unsavable.map((agent) => `'${agent.name}'`).join(", ");
	return ` ${unsavable.length} read-only definitions cannot be edited here: ${names} — set agentOverrides.<name>.model or edit their files.`;
}

function progressReport(configured: number, savable: readonly AgentConfig[], unsavable: readonly AgentConfig[]): string {
	const remaining = savable.length - configured;
	const status = remaining === 0
		? `Configured ${configured} of ${savable.length}.`
		: `Configured ${configured} of ${savable.length}. ${remaining} agents still need a model.`;
	return `${status}${unsavableNote(unsavable)}`;
}

function missingManualReport(missing: readonly AgentConfig[]): string {
	const subject = missing.length === 1 ? "1 subagent still needs a model:" : `${missing.length} subagents still need a model:`;
	return [
		subject,
		...missing.map((agent) => `- ${agent.name} (${agent.source}): set ${manualSettingsPath(agent.name)} (use "${INHERIT_MODEL}" to pin the parent session model) or edit its definition file.`),
		"Run /subagents-onboarding in a TUI session to pick models interactively.",
	].join("\n");
}

function unsavableOnlyReport(unsavable: readonly AgentConfig[]): string {
	const subject = unsavable.length === 1
		? "1 read-only subagent definition still needs a model:"
		: `${unsavable.length} read-only subagent definitions still need a model:`;
	return [
		subject,
		...unsavable.map((agent) => {
			const reason = readOnlyAgentMessage(agent, "model") ?? `Cannot update '${agent.name}' because its definition is read-only.`;
			return `- ${agent.name}: ${reason} Set ${manualSettingsPath(agent.name)} (use "${INHERIT_MODEL}" to pin the parent session model) or edit its definition file.`;
		}),
	].join("\n");
}

async function pickModel(
	ctx: ExtensionContext,
	agent: AgentConfig,
	position: number,
	total: number,
	models: Awaited<ReturnType<typeof liveAvailableModels>>,
): Promise<string | undefined> {
	const items: SelectorItem[] = [{ value: INHERIT_MODEL, label: INHERIT_MODEL_LABEL }];
	for (const model of models) {
		items.push({ value: `${model.provider}/${model.id}`, label: model.id, badge: model.provider });
	}
	const subtitle = models.length === 0
		? `${agent.source} — ${agent.description}\nNo concrete models are available in the registry; inherit is the only choice.`
		: `${agent.source} — ${agent.description}`;
	return selectFromList(ctx, `Configure subagent models (${position}/${total})`, subtitle, items);
}

export async function runSubagentsOnboarding(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: { onDismiss?: () => void } = {},
): Promise<OnboardingOutcome> {
	if (onboardingActive) return "already-open";
	onboardingActive = true;
	try {
		const effective = collectEffectiveAgents(pi, ctx.cwd, ctx.model?.provider);
		const missing = findAgentsMissingModel(effective);
		if (missing.length === 0) {
			ctx.ui.notify("All subagents have a model configured.", "info");
			return "nothing-missing";
		}

		const savable = missing.filter((agent) => !isReadOnlyExtraAgent(agent));
		const unsavable = missing.filter((agent) => isReadOnlyExtraAgent(agent));
		if (savable.length === 0) {
			sendAdminMessage(pi, unsavableOnlyReport(unsavable));
			return "unsavable-only";
		}
		if (!ctx.hasUI) {
			sendAdminMessage(pi, missingManualReport(missing));
			return "no-ui";
		}

		// One registry refresh for the whole walk instead of one per picker open.
		const models = await liveAvailableModels(ctx);
		let defaultScope: OverrideScope | undefined;
		let configured = 0;
		const cancel = (): OnboardingOutcome => {
			ctx.ui.notify(progressReport(configured, savable, unsavable), "info");
			options.onDismiss?.();
			return "cancelled";
		};

		for (const [index, agent] of savable.entries()) {
			const pick = await pickModel(ctx, agent, index + 1, savable.length, models);
			if (pick === undefined) return cancel();
			// Ask the override scope once per wizard; established per-agent scopes still win later.
			if (!defaultScope && savesThroughSettings(agent, "model") && !agent.override?.scope) {
				const scope = await chooseOverrideScope(ctx, agent);
				if (!scope) return cancel();
				defaultScope = scope;
			}
			const message = await saveAgentModel(ctx, agent, pick, defaultScope ? { defaultScope } : undefined);
			if (message === null) return cancel();
			configured += 1;
			ctx.ui.notify(message, "info");
		}

		ctx.ui.notify(progressReport(configured, savable, unsavable), "info");
		return "completed";
	} finally {
		onboardingActive = false;
	}
}
