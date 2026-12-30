export interface SseEvent {
    event?: string;
    data: string;
    id?: string;
    retry?: number;
}
/** Incremental SSE decoder supporting CRLF, chunk splits and multi-line data. */
export declare class SseDecoder {
    private buffer;
    private event;
    private id;
    private retry;
    private data;
    push(chunk: string): SseEvent[];
    finish(): SseEvent[];
    private consumeLine;
    private dispatch;
}
export type TraeStreamEvent = {
    type: 'queue';
    position?: number;
} | {
    type: 'progress';
    notice: unknown;
} | {
    type: 'delta';
    text: string;
    reasoning?: string;
    toolCalls?: unknown;
} | {
    type: 'usage';
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    /**
     * Trae's prompt-cache accounting (`cache_read_input_tokens` /
     * `cache_creation_input_tokens` on the `token_usage` event). Verified
     * 2026-09-22 (docs/ISSUE10_DIAGNOSIS.md): a byte-identical 9224-token
     * prompt reports `prompt_tokens: 9224` while `cache_read_input_tokens`
     * rises to 9216, so these are a *subset* of `prompt_tokens` — the OpenAI
     * convention, not Anthropic's exclusive one. Forwarding them as
     * `cached_tokens` is therefore arithmetically correct.
     */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
} | {
    /**
     * The upstream's own account of how the request was served: `metadata`
     * (acceptance, plus `prompt_cache_pool_record`) and `timing_cost` (the
     * pipeline and the backing provider model).
     *
     * These events were previously folded into `unknown` and dropped. That
     * mattered for issue #67: `prompt_cache_pool_record` is the ONLY upstream
     * signal that says whether a prompt-cache pool was even attached to the
     * request, so with it dropped a "0% cache" report could not be told apart
     * from a plugin that lost the numbers. See docs/ISSUE67_DIAGNOSIS.md.
     */
    type: 'diagnostic';
    /**
     * `metadata.prompt_cache_pool_record`. `null` is a real, observed value
     * (100% of measured requests on 2026-10-28) and means the upstream attached
     * no cache pool; it is kept distinct from "the field was absent". It is NOT
     * a verdict on cache hits: issue #136 measured a zero SSE cache counter
     * while the billing record for the same request proved cached input.
     */
    promptCachePoolRecord?: unknown;
    /** `timing_cost.name`, e.g. `llm_raw_chat_v2`. */
    pipeline?: string;
    /** `timing_cost.provider_model_name` — the model that actually answered. */
    providerModelName?: string;
} | {
    type: 'done';
    finishReason: string;
} | {
    type: 'unknown';
    event?: string;
    data: unknown;
};
export declare function decodeTraeEvent(event: SseEvent): TraeStreamEvent;
