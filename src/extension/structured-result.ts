/**
 * Machine-readable tool results for programmatic callers.
 *
 * A facade tool declares `outputSchema` and returns a matching
 * `structuredContent`. Pi hands that value to codemode scripts and other
 * programmatic callers *instead of* the tool's text content, and keeps it on
 * error results, so a script can launch children, inspect what each one
 * returned, and pass on only what matters without parsing prose or the
 * model-facing summary. The model-facing surface is unchanged: `outputSchema`
 * is not part of a tool's parameter declaration, and `structuredContent` is
 * never sent to the model.
 *
 * The projection is deliberately small and 1:1 with fields the result already
 * carries. Child prose, acceptance ledgers, progress and renderer state stay in
 * `content` and `details`: `details` belongs to our TUI, `structuredContent` is
 * the caller contract, and the two are never collapsed into one object.
 */

import { Type } from "typebox";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { Details, ExecutionProjectionStatus, SingleResult } from "../shared/types.ts";
import { buildExecutionProjection } from "../runs/shared/agent-contract.ts";

/**
 * One child's terminal identity and outcome.
 *
 * `status` and `success` come from the same `ExecutionProjection` the rest of
 * the extension reads, so a blocked child is `blocked` here exactly when the
 * parent's own evidence says so. `error` is the failure text; `blocked` is the
 * parsed `BLOCKED: <reason>` marker, kept as its own field rather than folded
 * into `error`.
 */
interface SubagentStructuredChild {
	index: number;
	agent: string;
	workflowKey?: string;
	status: ExecutionProjectionStatus;
	success: boolean;
	exitCode: number;
	error?: string;
	blocked?: string;
	artifactOutputPath?: string;
	savedOutputPath?: string;
	sessionFile?: string;
	structuredOutputPath?: string;
}

/** One terminal async completion a `bg_wait` call observed. */
interface SubagentStructuredCompletion {
	runId: string;
	agent?: string;
	state?: string;
	success?: boolean;
	archivePath?: string;
}

/** The result every facade tool and `bg_wait` hands a programmatic caller. */
interface SubagentStructuredResult {
	mode: Details["mode"];
	runId?: string;
	background?: boolean;
	asyncId?: string;
	timedOut?: boolean;
	stopped?: boolean;
	results: SubagentStructuredChild[];
	completions?: SubagentStructuredCompletion[];
	wait?: {
		timedOut: true;
		activeRunIds: string[];
	};
}

const ExecutionStatus = Type.Unsafe<ExecutionProjectionStatus>({
	type: "string",
	enum: ["completed", "failed", "partial", "paused", "stopped", "detached", "blocked"],
});

/**
 * The `outputSchema` declared by `subagent`, `subagent_workflow`,
 * `subagent_control` and `bg_wait`.
 *
 * One schema for the whole family: the four tools answer the same question
 * ("what runs did this call touch, and how did each child end?"), and a script
 * that inspects a fan-out should not have to branch on which tool produced the
 * value. `results` is the child inventory (`[]` on a pure wait or a management
 * action), `completions` is the async terminal trail, and `wait` describes a
 * wait that hit its window.
 */
export const SUBAGENT_STRUCTURED_RESULT_SCHEMA = Type.Object({
	mode: Type.Unsafe<Details["mode"]>({ type: "string", enum: ["single", "workflow", "management"] }),
	runId: Type.Optional(Type.String()),
	background: Type.Optional(Type.Boolean()),
	asyncId: Type.Optional(Type.String()),
	timedOut: Type.Optional(Type.Boolean()),
	stopped: Type.Optional(Type.Boolean()),
	results: Type.Array(Type.Object({
		index: Type.Integer(),
		agent: Type.String(),
		workflowKey: Type.Optional(Type.String()),
		status: ExecutionStatus,
		success: Type.Boolean(),
		exitCode: Type.Integer(),
		error: Type.Optional(Type.String()),
		blocked: Type.Optional(Type.String()),
		artifactOutputPath: Type.Optional(Type.String()),
		savedOutputPath: Type.Optional(Type.String()),
		sessionFile: Type.Optional(Type.String()),
		structuredOutputPath: Type.Optional(Type.String()),
	})),
	completions: Type.Optional(Type.Array(Type.Object({
		runId: Type.String(),
		agent: Type.Optional(Type.String()),
		state: Type.Optional(Type.String()),
		success: Type.Optional(Type.Boolean()),
		archivePath: Type.Optional(Type.String()),
	}))),
	wait: Type.Optional(Type.Object({
		timedOut: Type.Unsafe<true>({ type: "boolean", const: true }),
		activeRunIds: Type.Array(Type.String()),
	})),
});

function projectChild(result: SingleResult): SubagentStructuredChild {
	// Reuse the canonical projection as the fallback rather than classifying here:
	// a second classifier is a second answer to "did this child succeed?".
	const execution = result.execution ?? buildExecutionProjection(result);
	const child: SubagentStructuredChild = {
		index: result.index,
		agent: result.agent,
		status: execution.status,
		success: execution.success,
		exitCode: execution.exitCode,
	};
	if (result.workflowKey !== undefined) child.workflowKey = result.workflowKey;
	const error = execution.error ?? result.error;
	if (error !== undefined) child.error = error;
	if (result.blocked !== undefined) child.blocked = result.blocked;
	if (result.artifactPaths !== undefined) child.artifactOutputPath = result.artifactPaths.outputPath;
	if (result.savedOutputPath !== undefined) child.savedOutputPath = result.savedOutputPath;
	if (result.sessionFile !== undefined) child.sessionFile = result.sessionFile;
	if (result.structuredOutputPath !== undefined) child.structuredOutputPath = result.structuredOutputPath;
	return child;
}

/**
 * Project tool `details` into the caller contract.
 *
 * Pure and total: every field is copied from a value that already exists, so
 * this can never disagree with what the renderers and the evidence trail say.
 */
function projectStructuredResult(details: Details): SubagentStructuredResult {
	const structured: SubagentStructuredResult = {
		mode: details.mode,
		results: details.results.map(projectChild),
	};
	if (details.runId !== undefined) structured.runId = details.runId;
	if (details.background !== undefined) structured.background = details.background;
	if (details.asyncId !== undefined) structured.asyncId = details.asyncId;
	if (details.timedOut !== undefined) structured.timedOut = details.timedOut;
	if (details.stopped !== undefined) structured.stopped = details.stopped;
	if (details.completions !== undefined) {
		structured.completions = details.completions.map((completion) => {
			const projected: SubagentStructuredCompletion = { runId: completion.runId };
			if (completion.agent !== undefined) projected.agent = completion.agent;
			if (completion.state !== undefined) projected.state = completion.state;
			if (completion.success !== undefined) projected.success = completion.success;
			if (completion.archivePath !== undefined) projected.archivePath = completion.archivePath;
			return projected;
		});
	}
	if (details.wait !== undefined) structured.wait = { timedOut: true, activeRunIds: details.wait.activeRunIds };
	return structured;
}

/**
 * Narrow arbitrary `details` to the tool family this module projects.
 *
 * Internal workflows and management actions keep their own `details` shapes;
 * only a value carrying the facade's `mode` + `results` pair is projected.
 */
function isSubagentDetails(value: unknown): value is Details {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<Details>;
	if (candidate.mode !== "single" && candidate.mode !== "workflow" && candidate.mode !== "management") return false;
	return Array.isArray(candidate.results);
}

/** Structured content for a tool result, or `undefined` when `details` is not ours. */
export function structuredContentFromDetails(details: unknown): JsonValue | undefined {
	if (!isSubagentDetails(details)) return undefined;
	// SAFETY: the projection is JSON by construction — strings, booleans, numbers
	// and arrays of the same, with undefined-valued keys omitted.
	return projectStructuredResult(details) as unknown as JsonValue;
}
