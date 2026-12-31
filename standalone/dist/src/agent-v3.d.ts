import { type TraeCredential } from './credential.ts';
import type { TraeIdentity } from './identity.ts';
import type { TraeChatResult, TraeUpstreamErrorKind } from './upstream.ts';
export declare class AgentV3ImageError extends Error {
    readonly status: number;
    readonly kind?: TraeUpstreamErrorKind | undefined;
    name: string;
    constructor(message: string, status?: number, kind?: TraeUpstreamErrorKind | undefined);
}
export interface AgentV3ImageSource {
    bytes?: Uint8Array;
    mime: string;
}
interface AgentV3ToolSpec {
    name: string;
    label: string;
    full_label: string;
    description: string;
    input_schema: string;
}
interface AgentV3ToolServer {
    server_name: string;
    server_label: string;
    defer_loading: boolean;
    defer_loading_server_name: string;
    tools: AgentV3ToolSpec[];
}
/** The tool declarations plus the names used to unwrap `run_mcp` calls. */
export interface AgentV3ToolInfo {
    servers: AgentV3ToolServer[];
    names: Record<string, string[]>;
    allowed: Set<string>;
    available: string[];
}
export interface AgentV3ClientOptions {
    credential(): Promise<TraeCredential>;
    identity(credential?: TraeCredential): Promise<TraeIdentity>;
    route?: 'solo' | 'enterprise';
    log?: (message: string, detail?: unknown) => void;
    /** `exec_tools` result-envelope variant (`full` / `no-nested` / `minimal` / `off`); defaults to `TRAE_DESKTOP_EXEC_ENVELOPE`, then `full`. */
    execEnvelope?: string;
    /** Desktop tool compatibility switch (default on); `false` or `TRAE_DESKTOP_TOOL_COMPAT=off` restores the legacy behaviour. */
    toolCompat?: boolean;
    /** Mixed discovery-round closure switch (default on); `false` or `TRAE_MIXED_DISCOVERY=off` restores immediate delivery (issue #169 risk). */
    mixedDiscovery?: boolean;
}
/** The slice of TraeSoloUpstreamClient this transport needs. */
export interface TraeAgentV3Client {
    options: AgentV3ClientOptions;
    fetchImpl: typeof fetch;
}
/** Only the trailing consecutive user-message segment belongs to this turn. */
export declare function currentTurnImages(messages: readonly unknown[]): AgentV3ImageSource[];
export declare function crc32Hex(bytes: Uint8Array): string;
export declare function uploadAgentV3Image(client: TraeAgentV3Client, credential: TraeCredential, identity: TraeIdentity, image: AgentV3ImageSource, signal?: AbortSignal): Promise<string>;
/**
 * Build the create_agent_task body for one OpenAI chat turn. The 5th argument
 * is optional so tests can construct a body without parsing the tools twice.
 */
export declare function buildAgentV3TaskBody(payload: Record<string, unknown>, modelKey: string, credential: TraeCredential, identity: TraeIdentity, toolInfo?: AgentV3ToolInfo, imageIds?: readonly string[]): Record<string, unknown>;
export declare function encryptAgentV3Body(plaintext: string): {
    body: string;
    pin: string;
    requestedAt: string;
};
export declare function buildAgentV3Headers(credential: TraeCredential, identity: TraeIdentity, pin: string, requestedAt: string, nowMs?: number): Record<string, string>;
/**
 * Translate agent-v3 SSE into the older Trae named-event SSE. TraeSoloBridge
 * then turns that into the OpenAI-compatible stream DSH consumes.
 */
export declare function translateAgentV3Response(response: Response, allowedNames: ReadonlySet<string>): Response;
/**
 * Run one agent-v3 chat turn. Returning `undefined` tells the caller to keep
 * the existing llm_utils_chat path for non-CN/enterprise credentials.
 */
export declare function runTraeAgentV3Chat(client: TraeAgentV3Client, bodyJson: string, signal?: AbortSignal, requestedModel?: string): Promise<TraeChatResult | undefined>;
export {};
