import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { structuredContentFromDetails } from "./structured-result.ts";

/**
 * Finalize a tool result at the registered-tool boundary.
 *
 * Attaches `structuredContent` for programmatic callers and leaves a logical
 * failure as an `isError` result instead of throwing it.
 *
 * Throwing used to be the only way to reach Pi's canonical errored
 * `ToolResult`, so a failure was converted into an `Error` carrying just the
 * message. That threw away `details` — the renderers' only input — and gave
 * codemode scripts and the RPC nothing to read. Pi's `isError` flag is the
 * contract for "failure that still carries data": the model sees `content` as
 * an error result exactly as before, while `details` and `structuredContent`
 * survive for the UI and for programmatic callers.
 *
 * Keep this at registered tool boundaries. Internal workflows intentionally
 * retain their return-based error handling.
 */
export function finalizeToolResult<T>(result: AgentToolResult<T>): AgentToolResult<T> {
	if (result.structuredContent !== undefined) return result;
	const structuredContent = structuredContentFromDetails(result.details);
	if (structuredContent === undefined) return result;
	return { ...result, structuredContent };
}
