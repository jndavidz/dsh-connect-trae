import type { TraeCredential } from './credential.ts';
import type { TraeIdentity } from './identity.ts';
import type { TraeChatResult } from './upstream.ts';
import { type TraeAgentV3Client } from './agent-v3.ts';
export declare const TRAE_AGENT_V5_PATH = "/api/agent/v5/generate";
export declare const TRAE_AGENT_V5_CLIENT: {
    readonly version: "3.4.46";
    readonly code: "20261224";
};
interface SealedV5 {
    body: string;
    pin: string;
    requestedAt: string;
}
export declare function sealAgentV5Body(plaintext: string): SealedV5;
/** Test/debug counterpart of `sealAgentV5Body`. */
export declare function unsealAgentV5BodyForTest(body: string, pin: string, requestedAt: string): string;
export declare function buildAgentV5Headers(credential: TraeCredential, identity: TraeIdentity, sealed: SealedV5, url?: string): Record<string, string>;
export declare function estimateV5Tokens(text: string): number;
/** Default prompt token budget below v5's ~190k server-compaction cliff. */
export declare const V5_INPUT_TOKEN_BUDGET = 180000;
/** One tool execution result replayed to v5 in a `tool_results` round. */
export interface V5ToolResultItem {
    toolCallId: string;
    name: string;
    content: string;
}
/** The three turn ids a v5 continuation must echo to stay in one conversation. */
export interface V5TurnIds {
    user_message_id: string;
    conversation_id: string;
    agent_run_id: string;
}
/** Everything a `tool_results` round carries besides the results themselves. */
export interface V5ContinuationIds {
    contextId: string;
    historyIdList: readonly string[];
    turn: V5TurnIds;
}
/**
 * The single constructor of a v5 `tool_results` continuation body.
 *
 * Both continuation paths go through it: the internal ToolSearch loop in
 * `translateV5Response` and an external gateway-driven tool turn
 * (`payload.v5_session.kind === 'tool'`). The shape is capture-derived (11
 * top-level keys, `context_id` instead of `run_context`, ~4.8KB), so a second
 * copy of this literal would drift the moment one side is touched.
 *
 * `baseTurn` supplies the four sections the desktop client replays unchanged,
 * and `turn_context` is replayed with the per-call `exec_review_modes` added on
 * top (see `execReviewModesOf`). That is why a continuation can be rebuilt from
 * the static template on the next HTTP request instead of being persisted.
 * Fixture: `standalone/test/fixtures/agent-v5-tool-round-body.json`.
 */
export declare function buildAgentV5ToolResultBody(baseTurn: Record<string, unknown>, ids: V5ContinuationIds, toolResults: readonly V5ToolResultItem[]): Record<string, unknown>;
export declare function buildAgentV5Body(payload: Record<string, unknown>, model: string, credential: TraeCredential, identity: TraeIdentity, imageIds: readonly string[], opts?: {
    toolCompat?: boolean;
    execEnvelope?: string;
}): Record<string, unknown>;
export declare function runTraeAgentV5Chat(client: TraeAgentV3Client, bodyJson: string, signal?: AbortSignal, requestedModel?: string): Promise<TraeChatResult | undefined>;
export {};
