import type { TraeCredential, TraeRefreshOutcome } from './credential.ts';
import type { TraeEdition } from './paths.ts';
/**
 * Per-edition refresh contracts (docs/INTL_SG_EVIDENCE.md §2.2; re-verified
 * 2026-10-11 against the shipped 3.4.2 / 3.6.2 clients AND their own request
 * logs).
 *
 * History matters here, because the contract has MOVED:
 *
 *   - The pre-3.x clients (and every plugin release up to 3.0.1) refreshed on
 *     `/cloudide/api/v3/trae/oauth/ExchangeToken` with no proof. That shape is
 *     still answered with HTTP 200 today for ALL FOUR editions — but only when
 *     the ClientID matches the credential's own OAuth client (see below), so it
 *     is kept as the fallback.
 *   - The current clients refresh on `/trae/api/v3/oauth/ExchangeToken` and
 *     attach a `DeviceProof`: an ECDSA P-256 signature made with the per-install
 *     keypair stored in the same `storage.json`. Sending the new path without
 *     that proof is refused with `20405 Device proof required`, and sending it
 *     with a proof from a different key is refused with `20403 Token device not
 *     match` — so the proof is both required and verified, and the keypair is
 *     not optional.
 *
 * The refresh contract is the ONE contract that forks by edition rather than by
 * region. Every request hangs off the credential's own host, never a hardcoded
 * base.
 *
 * Verified matrix (all four editions answered HTTP 200 on BOTH contracts):
 *
 *   | edition | ClientID         | PlatformCode |
 *   |---------|------------------|--------------|
 *   | cn      | ono9krqynydwx5   | IDE_PC       |
 *   | sg      | ono9krqynydwx5   | IDE_PC       |
 *   | solo    | en1oxy7wnw8j9n   | SOLO_PC      |
 *   | solo-sg | en1oxy7wnw8j9n   | SOLO_PC      |
 *
 * The ClientID split follows the official client's own branch exactly: every
 * SOLO package (CN and international alike) takes the SOLO ClientID and
 * `SOLO_PC`, and everything else takes the desktop one and `IDE_PC`.
 *
 * That split is enforced by the OAuth CLIENT rather than by the endpoint, so it
 * applies on the LEGACY path too: a SOLO refresh token is refused by the desktop
 * client on either path with `10101 refresh token is not matched to the client`.
 * Both contracts therefore read `CURRENT_CONTRACT[edition].clientId`.
 */
interface TraeRefreshContract {
    readonly path: string;
    readonly clientId: string;
    /** Value the official client sends as `PlatformCode`. */
    readonly platformCode: string;
}
/** Path of the current token-exchange endpoint, relative to the credential host. */
export declare const TRAE_EXCHANGE_TOKEN_PATH = "/trae/api/v3/oauth/ExchangeToken";
/** Path of the superseded endpoint; only reachable as the fallback. */
export declare const TRAE_LEGACY_EXCHANGE_TOKEN_PATH = "/cloudide/api/v3/trae/oauth/ExchangeToken";
/**
 * Stable device identity for the DeviceInfo body, sourced from the app's own
 * storage. Every field except `deviceId`/`machineId` is optional: the server
 * requires `DeviceID`, `PlatformCode` and `DeviceType` (verified: dropping
 * `DeviceType` yields `20403`, dropping `MachineID` does not), so a machine that
 * cannot read the cosmetic fields must still be able to refresh.
 */
export interface TraeRefreshDevice {
    deviceId: string;
    machineId: string;
    deviceName?: string;
    deviceModel?: string;
    deviceBrand?: string;
    deviceCpu?: string;
    osVersion?: string;
    appVersion?: string;
    /**
     * The install's registered keypair, read from `storage.json`. Its presence is
     * exactly what decides whether the CURRENT contract can be attempted: without
     * it there is no proof to sign, and the server would answer `20405`.
     */
    deviceKeyPair?: {
        privateKeyPEM: string;
        publicKeyPEM: string;
    };
}
/** The ClientID the official client uses for one edition. */
export declare function refreshClientIdOf(edition: TraeEdition): string;
/**
 * The `PlatformCode` the official client sends for one edition. Exported so the
 * settings card and diagnostics can describe the same table the refresh uses.
 */
export declare function refreshPlatformCodeOf(edition: TraeEdition): string;
/**
 * Build the exact string the official client signs.
 *
 * The separator is a NEWLINE, not a space: the shipped bundle joins the six
 * fields with `.join("\n")`. This is load-bearing rather than cosmetic — a
 * space-joined message of identical fields is rejected with `20403 Token device
 * not match`, which is indistinguishable from a wrong key and sends debugging
 * in entirely the wrong direction.
 */
export declare function traeDeviceProofMessage(input: {
    path: string;
    clientId: string;
    refreshToken: string;
    timestamp: number;
    nonce: string;
}): string;
/**
 * Sign a device proof with the install's own private key.
 *
 * `timestamp`/`nonce` are injectable so tests can pin a deterministic signature;
 * the defaults are the whole-second timestamp and 16 random bytes the official
 * client uses.
 */
export declare function signTraeDeviceProof(input: {
    path: string;
    clientId: string;
    refreshToken: string;
    privateKeyPEM: string;
    timestamp?: number;
    nonce?: string;
}): {
    Signature: string;
    Timestamp: number;
    Nonce: string;
};
/** The `DeviceInfo` block the current contract sends. */
export declare function traeDeviceInfoBody(contract: TraeRefreshContract, device: TraeRefreshDevice, platform?: NodeJS.Platform): Record<string, unknown>;
/**
 * Exchange a refresh token for a fresh access token.
 *
 * The CURRENT contract is attempted first whenever it is possible at all — it is
 * what the shipped clients use. It needs the install's device keypair; without
 * one there is nothing to sign, so the request is skipped rather than sent to be
 * rejected with `20405`.
 *
 * The SUPERSEDED contract is then tried as a fallback, which is what keeps older
 * installs and CLI-only machines working; it carries no device block but the
 * SAME per-edition ClientID, because that split belongs to the OAuth client
 * rather than to the endpoint (see {@link legacyBody}). When both are impossible
 * or both fail, the error names every attempt so a "sign in again" verdict is
 * diagnosable rather than mysterious.
 */
export declare function refreshTraeCredential(credential: TraeCredential, signal?: AbortSignal, device?: TraeRefreshDevice): Promise<TraeRefreshOutcome>;
export {};
