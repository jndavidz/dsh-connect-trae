import type { TraeCredential } from './credential.ts';
import type { TraeIdentity } from './identity.ts';
import type { TraeChatResult } from './upstream.ts';
import { type TraeAgentV3Client } from './agent-v3.ts';
export declare const TRAE_AGENT_V5_PATH = "/api/agent/v5/generate";
export declare const TRAE_AGENT_V5_CLIENT: {
    readonly version: "3.4.44";
    readonly code: "20261222";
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
export declare function buildAgentV5Body(payload: Record<string, unknown>, model: string, credential: TraeCredential, identity: TraeIdentity, imageIds: readonly string[]): Record<string, unknown>;
export declare function runTraeAgentV5Chat(client: TraeAgentV3Client, bodyJson: string, signal?: AbortSignal, requestedModel?: string): Promise<TraeChatResult | undefined>;
export {};
