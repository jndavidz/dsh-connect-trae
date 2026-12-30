export declare const TRAE_RAW_CHAT_V2_PATH = "/api/ide/v2/llm_raw_chat";
export declare const TRAE_RAW_CHAT_V1_PATH = "/api/ide/v1/llm_raw_chat";
/**
 * Normalise a tool `parameters` schema from JSON Schema draft-3 style to
 * draft-4 style (issue #49).
 *
 * Draft-3 declared a required property by putting a boolean `required: true`
 * INSIDE the property schema:
 *
 *   { "type": "object", "properties": { "tool": { "type": "string", "required": true } } }
 *
 * Draft-4 removed the per-property boolean and uses a parent-level string
 * array instead: `{ "required": ["tool"] }`. The Trae backends disagree on how
 * strictly they check this: the Zhipu backend (glm-5.2) tolerates draft-3
 * `required: true`, but the DeepSeek backend (deepseek-v4.1-flash) rejects the
 * whole request with `4027 … tools.N.function.parameters/properties/X/required:
 * invalid JSON Schema` whenever ANY tool carries the boolean form — and
 * `tools.N` are validated as a batch, so one bad schema fails the entire turn
 * (issue #49, after #48). Since a model's backend is chosen by the upstream
 * router and can change per config, every tool-carrying request must be
 * draft-4 clean regardless of which backend the probe last saw.
 *
 * The rewrite is local, idempotent, and recursive: it lifts each boolean
 * `required` up to the enclosing schema's `required` array (merging with any
 * array already present), then drops the boolean. Non-object property entries
 * are left untouched — draft-4 forbids boolean schemas anyway, so no boolean
 * `required` can hide inside them.
 *
 * Issue #98 added the second half of the same repair: a tool whose `parameters`
 * is a bare PROPERTY MAP rather than a schema gets an object root. See
 * `looksLikePropertyMap` below for why that shape reaches this function at all.
 */
export declare function normalizeTraeToolSchema(value: unknown): unknown;
/** Issue #49: apply `normalizeTraeToolSchema` to an OpenAI-style tool list. */
export declare function normalizeTraeToolSchemas<T>(tools: readonly T[]): T[];
export type RawChatRole = 'assistant' | 'system' | 'tool' | 'user';
export interface RawChatTextContent {
    type: 'text';
    text: string;
}
export interface RawChatImageContent {
    type: 'image_url';
    image_url: {
        url: string;
    };
}
export type RawChatContent = RawChatTextContent | RawChatImageContent;
export interface RawChatToolCall {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string;
    };
}
export interface RawChatMessage {
    role: RawChatRole;
    content: string | RawChatContent[];
    tool_call_id?: string;
    tool_calls?: RawChatToolCall[];
}
export interface RawChatTool {
    type: 'function';
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
    };
}
export interface TraeRawChatDraft {
    model: string;
    messages: RawChatMessage[];
    stream: true;
    tools?: RawChatTool[];
    max_tokens?: number;
    temperature?: number;
    reasoning_effort?: string;
    extra_info?: Record<string, unknown>;
}
/**
 * Evidence-bounded OpenAI-like draft inferred from Trae's LLMRaw* DTO symbols.
 * Pure/offline only: the upstream remains disabled until one controlled probe.
 */
export declare function buildTraeRawChatDraft(input: {
    model: string;
    messages: readonly RawChatMessage[];
    tools?: readonly RawChatTool[];
    maxTokens?: number;
    temperature?: number;
    reasoningEffort?: string;
    extraInfo?: Record<string, unknown>;
}): TraeRawChatDraft;
export type RawChatDelta = {
    type: 'text';
    text: string;
} | {
    type: 'reasoning';
    text: string;
} | {
    type: 'tool-call';
    index: number;
    id?: string;
    name?: string;
    arguments?: string;
} | {
    type: 'usage';
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    /** Cache-read tokens (`prompt_tokens_details.cached_tokens` / `cached_tokens`). */
    cacheReadTokens?: number;
    /** Cache-write tokens (`prompt_tokens_details.cache_write_tokens`). */
    cacheWriteTokens?: number;
} | {
    type: 'done';
    finishReason: string;
} | {
    type: 'unknown';
    value: unknown;
};
/** Decode OpenAI-like raw-chat chunks while preserving unknown structures. */
export declare function decodeRawChatChunk(value: unknown): RawChatDelta[];
