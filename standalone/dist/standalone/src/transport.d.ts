import type { TraeCredential, TraeRefreshOutcome } from '../../src/credential.ts';
import type { TraeDeviceKeyPair, TraeIdentity } from '../../src/identity.ts';
import type { TraeEdition } from '../../src/paths.ts';
import { type TraeChatRoute, type TraeSoloModel } from '../../src/solo.ts';
import type { TraeChatResult, TraeSessionUsage } from '../../src/upstream.ts';
/**
 * Desktop fingerprint / device identity, as produced by the PC sync script
 * (`fingerprint.json`). Only `machineId` + `deviceId` (or `devDeviceId`) are
 * required; every other field falls back to the same defaults the upstream
 * identity reader derives from a real install.
 */
export interface TraeFingerprint {
    zone?: string;
    machineId?: string;
    deviceId?: string;
    devDeviceId?: string;
    appVersion?: string;
    appVersionCode?: string;
    buildVersion?: string;
    osVersion?: string;
    deviceBrand?: string;
    deviceCpu?: string;
    deviceName?: string;
    deviceModel?: string;
    /** `windows` / `mac` / `linux` (or a Node `process.platform` value). */
    platform?: string;
    deviceType?: string;
    userRegion?: string;
    host?: string;
    edition?: TraeEdition;
    deviceKeyPair?: TraeDeviceKeyPair;
    [key: string]: unknown;
}
/** `token.json` shape (flat) OR the trimmed object handed to the transport. */
export interface TraeTokenObject {
    token?: string;
    accessToken?: string;
    userId?: string | number;
    accountName?: string;
    refreshToken?: string;
    host?: string;
    userRegion?: string;
    uidFusionInfo?: unknown;
    tenantId?: string | number;
    expiredAt?: string | number;
    expiresAt?: string | number;
    expiresAtMs?: number;
    refreshExpiredAt?: string | number;
    refreshExpiresAt?: string | number;
    refreshExpiresAtMs?: number;
    edition?: TraeEdition;
    deviceKeyPair?: TraeDeviceKeyPair;
    [key: string]: unknown;
}
export type TraeTokenInput = string | TraeTokenObject;
export interface TraeTransportOptions {
    /** Bare access token, or a `token.json`-shaped object. */
    token: TraeTokenInput;
    /** Desktop fingerprint (`fingerprint.json`). */
    fingerprint: TraeFingerprint;
    /** Logical zone name (`home` / `office` / ...); selects CN vs ai edition. */
    zone: string;
    /** Force edition (`cn` | `sg` | `solo` | `solo-sg`); default inferred from zone. */
    edition?: TraeEdition;
    /** Chat pool: `solo` (consumer, default) or `enterprise` (tenant gateway). */
    route?: TraeChatRoute;
    /** Override the CN chat gateway base URL (tests / proxy). */
    baseUrl?: string;
    /**
     * `get_detail_param` functions used by `catalog()`. Default on CN is
     * `['solo_agent_remote']` (the desktop model-selector roster measured by the
     * NAS gateway profile); `['solo_agent']` matches the 4.20.7 CN agent-v3
     * panel. ai keeps the upstream per-region list unless overridden.
     */
    catalogFunctions?: readonly string[];
    /** Injectable fetch (tests / proxies). Defaults to global `fetch`. */
    fetchImpl?: typeof fetch;
    /**
     * `exec_tools` result-envelope variant (`full` / `no-nested` / `minimal` / `off`).
     * Defaults to `TRAE_DESKTOP_EXEC_ENVELOPE`, then `full`.
     */
    execEnvelope?: string;
    /**
     * Desktop tool compatibility switch (default on). `false` (or
     * `TRAE_DESKTOP_TOOL_COMPAT=off`) restores the legacy full tool advertisement
     * and the legacy text-only rejection of unsupported tools.
     */
    toolCompat?: boolean;
    /**
     * Mixed discovery-round closure switch (default on). `false` (or
     * `TRAE_MIXED_DISCOVERY=off`) restores immediate delivery of real tools in a
     * mixed ToolSearch round (legacy issue #169 behaviour for rollback).
     */
    mixedDiscovery?: boolean;
    /**
     * Empty tool-call turn guard/retry switch (default on). `false` (or
     * `TRAE_EMPTY_TOOL_CALL_GUARD=off`) restores the legacy behaviour of ending
     * the turn silently when the upstream reports `tool_calls` with none.
     */
    emptyToolCallGuard?: boolean;
    /** Optional diagnostic hook. Never receives token material from this module. */
    log?: (message: string, detail?: unknown) => void;
}
export interface TraeTransport {
    /**
     * One chat turn. `openaiRequestBody` is an OpenAI Chat Completions body
     * (object or JSON string). Returns the upstream result:
     *   - `{ ok: true, response }`: `response.body` is a named SSE stream
     *     (`output` / `token_usage` / `done` / `error`), identical to upstream.
     *   - `{ ok: false, status, kind, message }`: classified failure.
     * Chain: v5 `/api/agent/v5/generate` -> (403 4011 U002, 404, 5900000, or
     * v5 endpoint unavailable) agent-v3 `/api/agent/v3/create_agent_task` ->
     * (403 4011 U002) legacy `llm_utils_chat`.
     */
    chatStream(openaiRequestBody: string | Record<string, unknown>, signal?: AbortSignal, functionName?: string): Promise<TraeChatResult>;
    /** Live model catalog via `POST /api/ide/v1/get_detail_param`. */
    catalog(signal?: AbortSignal): Promise<TraeSoloModel[]>;
    /**
     * Renew the access token with the DeviceProof contract (falling back to the
     * superseded ExchangeToken contract when no device keypair is present).
     * Updates the in-memory credential used by later `chatStream` calls.
     */
    refreshToken(signal?: AbortSignal): Promise<TraeRefreshOutcome>;
    /** Snapshot of the current (possibly refreshed) credential. */
    credential(): TraeCredential;
    /** Normalised device identity used for request headers. */
    identity(): TraeIdentity;
    /** Stable 24-hex account id (upstream `traeAccountId`). */
    accountId(): string;
    /**
     * Read-only billing record lookup for one completed request's cache counters
     * (`POST /api/v1/commercial/get_session_usage`). Fails open: any transport,
     * timeout, malformed or unknown record returns `undefined` so callers can keep
     * the SSE usage untouched. Never consumed as a chat request / quota.
     */
    sessionUsage(sessionId: string, signal?: AbortSignal): Promise<TraeSessionUsage | undefined>;
    readonly zone: string;
    readonly edition: TraeEdition;
    readonly region: 'cn' | 'ai';
}
/**
 * Build the standalone transport. Pure in-memory: the caller owns token
 * storage, zone reloads and persistence of refreshed tokens.
 */
export declare function createTraeTransport(options: TraeTransportOptions): TraeTransport;
