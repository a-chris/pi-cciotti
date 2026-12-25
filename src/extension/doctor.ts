import * as fs from "node:fs";
import * as path from "node:path";
import { discoverAgentsAll, type AgentSource } from "../agents/agents.ts";
import { mergeAgentsForScope } from "../agents/agent-selection.ts";
import { findAgentsMissingModel, isModelGateEligible } from "../agents/model-readiness.ts";
import { isAsyncAvailable } from "../runs/background/async-execution.ts";
import { formatSpawnBudgetSummary, getSpawnBudgetSnapshot } from "../runs/shared/spawn-budget.ts";
import { resolveDelegationLevel } from "../policy/delegation-level.ts";
import { getActiveAsyncCapacitySnapshot, resolveAbandonedSlotReleaseAfterMs, resolveMaxActiveAsyncRunsPerSession } from "../runs/background/active-async-capacity.ts";

import { discoverAvailableSkills, type SkillSource } from "../agents/skills.ts";
import {
	DIRS,
	WORKFLOW_RUNS_DIR,
	TEMP_ROOT_DIR,
	type ExtensionConfig,
	type SubagentState,
	normalizeMaxSubagentSpawnsPerRun,
	resolveMaxSubagentSpawnsPerRun,
} from "../shared/types.ts";

interface DoctorPaths {
	tempRootDir: string;
	asyncDir: string;
	resultsDir: string;
	chainRunsDir: string;
}

interface DoctorDeps {
	isAsyncAvailable: () => boolean;
	discoverAgentsAll: typeof discoverAgentsAll;
	discoverAvailableSkills: typeof discoverAvailableSkills;
}

interface DoctorReportInput {
	cwd: string;
	config: ExtensionConfig;
	state: SubagentState;
	context?: "fresh" | "fork" | "summary";
	requestedSessionDir?: string;
	currentSessionFile?: string | null;
	currentSessionId?: string | null;
	sessionError?: string;
	expandTilde?: (value: string) => string;
	paths?: DoctorPaths;
	deps?: Partial<DoctorDeps>;
	/** Active parent session model provider, so provider-scoped overrides count as configured. */
	preferredModelProvider?: string;
}

function defaultPaths(): DoctorPaths {
	return {
		tempRootDir: TEMP_ROOT_DIR,
		asyncDir: DIRS.async,
		resultsDir: DIRS.results,
		chainRunsDir: WORKFLOW_RUNS_DIR,
	};
}

const DEFAULT_DEPS: DoctorDeps = {
	isAsyncAvailable,
	discoverAgentsAll,
	discoverAvailableSkills,
};

function errorText(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function lineFromCheck(label: string, check: () => string): string {
	try {
		return check();
	} catch (error) {
		return `- ${label}: failed — ${errorText(error)}`;
	}
}

function formatExistingDirectory(label: string, dirPath: string): string {
	try {
		if (!fs.existsSync(dirPath)) return `- ${label}: missing (${dirPath})`;
		const stats = fs.statSync(dirPath);
		if (!stats.isDirectory()) throw new Error(`not a directory: ${dirPath}`);
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
		return `- ${label}: ok (${dirPath})`;
	} catch (error) {
		return `- ${label}: failed (${dirPath}) — ${errorText(error)}`;
	}
}

function formatSourceCounts(counts: Record<AgentSource, number>): string {
	return `builtin ${counts.builtin}, package ${counts.package}, user ${counts.user}, project ${counts.project}`;
}

function formatSkillSourceCounts(skills: Array<{ source: SkillSource }>): string {
	const counts = new Map<SkillSource, number>();
	for (const skill of skills) counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1);
	const ordered: SkillSource[] = [
		"project",
		"project-settings",
		"project-package",
		"user",
		"user-settings",
		"user-package",
		"extension",
		"builtin",
		"unknown",
	];
	const parts = ordered
		.map((source) => `${source} ${counts.get(source) ?? 0}`)
		.filter((part) => !part.endsWith(" 0"));
	return parts.length > 0 ? parts.join(", ") : "none";
}

function formatConfiguredSessionDir(input: DoctorReportInput): string {
	if (input.requestedSessionDir) {
		return path.resolve(input.expandTilde?.(input.requestedSessionDir) ?? input.requestedSessionDir);
	}
	if (input.config.defaultSessionDir) {
		return path.resolve(input.expandTilde?.(input.config.defaultSessionDir) ?? input.config.defaultSessionDir);
	}
	return "not configured";
}

function formatSessionLines(input: DoctorReportInput): string[] {
	const sessionFile = input.currentSessionFile ?? null;
	const lines = [
		lineFromCheck("configured session dir", () => `- configured session dir: ${formatConfiguredSessionDir(input)}`),
		`- current session file: ${sessionFile ?? "not available"}`,
		`- current session dir: ${sessionFile ? path.dirname(sessionFile) : "not available"}`,
		`- current session id: ${input.currentSessionId ?? input.state.currentSessionId ?? "not available"}`,
	];
	if (input.sessionError) lines.push(`- session manager: failed — ${input.sessionError}`);
	return lines;
}

type AgentsDiscovery = ReturnType<typeof discoverAgentsAll>;

interface DiscoveryResult {
	discovered?: AgentsDiscovery;
	error?: unknown;
}

function runDiscovery(input: DoctorReportInput, deps: DoctorDeps): DiscoveryResult {
	try {
		return { discovered: deps.discoverAgentsAll(input.cwd, input.preferredModelProvider) };
	} catch (error) {
		return { error };
	}
}

function formatDiscovery(input: DoctorReportInput, deps: DoctorDeps, discovery: DiscoveryResult): string[] {
	return [
		lineFromCheck("agents", () => {
			if (!discovery.discovered) throw discovery.error;
			const discovered = discovery.discovered;
			const agentCounts = {
				builtin: discovered.builtin.length,
				package: discovered.package?.length ?? 0,
				user: discovered.user.length,
				project: discovered.project.length,
				runtime: 0,
			};
			const diagnostics = discovered.agentDiagnostics ?? [];
			return [
				`- agents: total ${agentCounts.builtin + agentCounts.package + agentCounts.user + agentCounts.project} (${formatSourceCounts(agentCounts)})`,
				...diagnostics.map((diagnostic) => `- invalid agent ${diagnostic.name ?? diagnostic.filePath} (${diagnostic.source}): ${diagnostic.error}`),
			].join("\n");
		}),
		lineFromCheck("skills", () => {
			const skills = deps.discoverAvailableSkills(input.cwd);
			return `- skills: total ${skills.length} (${formatSkillSourceCounts(skills)})`;
		}),
	];
}

function formatModelSetupSection(discovery: DiscoveryResult): string {
	return lineFromCheck("model setup", () => {
		if (!discovery.discovered) throw discovery.error;
		const discovered = discovery.discovered;
		// Same effective dedupe and eligibility predicate the launch gate and onboarding use.
		const merged = mergeAgentsForScope("both", discovered.user, discovered.project, discovered.builtin, discovered.package ?? []);
		const runnable = merged.filter((agent) => isModelGateEligible(agent));
		const missing = findAgentsMissingModel(runnable);
		const configured = runnable.length - missing.length;
		const lines = [`- models configured: ${configured} of ${runnable.length} runnable agents`];
		for (const agent of missing) {
			lines.push(`- ${agent.name} (${agent.source}): no model configured — run /subagents-onboarding or set agentOverrides.${agent.name}.model ("inherit" pins the parent session model)`);
		}
		return lines.join("\n");
	});
}

function formatSpawnBudgetSection(input: DoctorReportInput): string[] {
	const snapshot = getSpawnBudgetSnapshot(input.state, input.config, input.currentSessionId ?? input.state.currentSessionId);
	return [
		`- usage: ${formatSpawnBudgetSummary(snapshot)}`,
		`- recent grants: ${snapshot.grantHistory.length === 0
			? "none"
			: snapshot.grantHistory.map((grant) => `+${grant.amount} at ${new Date(grant.grantedAt).toISOString()} (${grant.previousLimit} → ${grant.limit})`).join("; ")}`,
		"- reset boundary: a new parent session resets usage and grants; compaction does not",
	];
}

function formatRunFanoutSection(input: DoctorReportInput): string[] {
	const configured = resolveMaxSubagentSpawnsPerRun(input.config.maxSubagentSpawnsPerRun);
	const source = normalizeMaxSubagentSpawnsPerRun(process.env.PI_SUBAGENT_MAX_SPAWNS_PER_RUN) !== undefined
		? "environment"
		: normalizeMaxSubagentSpawnsPerRun(input.config.maxSubagentSpawnsPerRun) !== undefined ? "config" : "default";
	return [`- configured limit: ${configured} (${source})`, "- usage: available after a run starts", "- reset boundary: cumulative claims are never released; a new top-level run creates a new budget"];
}

function formatActiveAsyncCapacitySection(input: DoctorReportInput): string[] {
	const limit = resolveMaxActiveAsyncRunsPerSession(input.config.maxActiveAsyncRunsPerSession);
	const sessionId = input.currentSessionId ?? input.state.currentSessionId;
	const snapshot = sessionId
		? getActiveAsyncCapacitySnapshot(sessionId, limit, { liveWorkflowRunIds: new Set(input.state.workflowControllers?.keys() ?? []), abandonedSlotReleaseAfterMs: resolveAbandonedSlotReleaseAfterMs(input.config.capacity?.abandonedSlotReleaseAfterMs) })
		: { used: 0, limit: limit ?? 0 };
	input.state.activeAsyncCapacity = snapshot;
	return [
		`- usage: ${snapshot.used}/${snapshot.limit || "unlimited"} used`,
		"- scope: top-level async runs in the current parent session; foreground and nested workflow children are not charged again",
		"- release: terminal state plus matching observed process-terminal proof, or abandoned-timeout for failed runs with a dead runner PID and stale activity when enabled; false keeps unknown-proof slots",
	];
}

function formatPermissionSystemSection(): string[] {
	const lines: string[] = [];
	const parentSession = process.env["PI_SUBAGENT_PARENT_SESSION"] ?? "";
	const trimmed = parentSession.trim();
	if (trimmed) {
		lines.push(`- parent session: set (${trimmed})`);
	} else {
		lines.push("- parent session: not set — ask forwarding from background children will not reach a parent UI");
	}
	const isChild = process.env["PI_SUBAGENT_CHILD"] === "1";
	lines.push(`- subagent process: ${isChild ? "yes (PI_SUBAGENT_CHILD=1)" : "no"}`);
	// Whether pi-permission-system is installed and where it stores config is
	// outside pi-cciotti' control, so we only report the forwarding signal we
	// own. Run `pi list` to confirm the permission extension is installed.
	return lines;
}

function formatWorkflowScriptSection(): string[] {
	return [
		"- helpers: runs.run, runs.all, runs.steer, runs.status, runs.ref/refs, emit, console",
		"- recovery: if runs.all is missing, reload or update pi-cciotti; await Promise.all([runs.run(...)]) is also supported",
	];
}

export function buildDoctorReport(input: DoctorReportInput): string {
	const paths = input.paths ?? defaultPaths();
	const deps = { ...DEFAULT_DEPS, ...input.deps };
	const discovery = runDiscovery(input, deps);
	const lines = [
		"Subagents doctor report",
		"",
		"Runtime",
		`- cwd: ${input.cwd}`,
		`- delegation level: ${resolveDelegationLevel(input.config.delegationLevel)} (${input.config.delegationLevel ? "config" : "default"})`,
		`- nested child health: ${input.config.control?.enabled === false ? "disabled with control notices" : input.config.control?.wakeOnNestedAttention === true ? "checks stalled, wedged, or dead children every minute and wakes the parent" : "checks stalled, wedged, or dead children every minute without waking the parent"}`,
		lineFromCheck("async support", () => `- async support: ${deps.isAsyncAvailable() ? "available" : "unavailable"}`),
		...formatSessionLines(input),
		"",
		"Filesystem",
		formatExistingDirectory("temp root", paths.tempRootDir),
		formatExistingDirectory("async runs", paths.asyncDir),
		formatExistingDirectory("results", paths.resultsDir),
		formatExistingDirectory("workflow runs", paths.chainRunsDir),
		"",
		"Discovery",
		...formatDiscovery(input, deps, discovery),
		"",
		"Model setup",
		formatModelSetupSection(discovery),
		"",
		"Spawn budget",
		...formatSpawnBudgetSection(input),
		"",
		"Run fan-out budget",
		...formatRunFanoutSection(input),
		"",
		"Active async capacity",
		...formatActiveAsyncCapacitySection(input),
		"",
		"Workflow script",
		...formatWorkflowScriptSection(),
		"",
		"Permission system",
		...formatPermissionSystemSection(),
		"",
	];
	return lines.join("\n");
}
