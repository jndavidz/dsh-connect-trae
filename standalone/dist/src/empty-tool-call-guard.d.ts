import type { TraeChatResult } from './upstream.ts';
/**
 * Error code returned when an upstream turn ends with a tool-call finish
 * reason but no tool calls, even after the single allowed retry.
 */
export declare const EMPTY_TOOL_CALLS_AFTER_RETRY = "EMPTY_TOOL_CALLS_AFTER_RETRY";
/**
 * Error event code used when the empty tool-call defect is only discovered
 * after visible output has already been released to the client (so the turn
 * can no longer be retried without duplicating streamed output).
 */
export declare const EMPTY_TOOL_CALLS_STREAMED = "EMPTY_TOOL_CALLS";
/**
 * Whether a finish reason promises tool calls. Include the common upstream
 * aliases (`tool_use`, `function_call`, `tool_call`) in addition to OpenAI's
 * `tool_calls`.
 */
export declare function isToolCallFinishReason(value: unknown): boolean;
export interface EmptyToolCallGuardOptions {
    /** Re-run the exact same logical request once. */
    retry: () => Promise<TraeChatResult | undefined>;
    /** Route label for diagnostics (`v5`, `v3`, ...). */
    route: string;
    signal?: AbortSignal | undefined;
    log?: ((message: string, detail?: unknown) => void) | undefined;
}
export type EmptyToolCallGuardBranch = 'discard_retry' | 'retry_exhausted' | 'streamed_error' | 'retry_failed';
/**
 * Guard an upstream turn against the empty tool-call defect: finish reason
 * promises tools, but no tool call was emitted. Retry the same request exactly
 * once; a second empty turn becomes an explicit server error. Never fabricates
 * a tool call and never forwards the discarded attempt's events (including
 * `v5_session`), so the caller's session state is not polluted.
 */
export declare function guardEmptyToolCallTurn(first: TraeChatResult, options: EmptyToolCallGuardOptions): Promise<TraeChatResult>;
