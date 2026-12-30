import type { TraeEdition, TraeStorageCandidate } from './paths.ts';
/**
 * The per-install ECDSA P-256 keypair the official client registers with the
 * device, and signs its token-refresh proof with.
 *
 * It lives in the same `storage.json` as the credential, under
 * `iCubeAuthInfo://icube-dc:<deviceId>`, encrypted with the same codec — so the
 * key that PROVES a device is the key stored beside the login it protects.
 * Without it the new refresh contract cannot be satisfied at all (the server
 * rejects a proof signed by any other key with `20403 Token device not match`).
 */
export interface TraeDeviceKeyPair {
    privateKeyPEM: string;
    publicKeyPEM: string;
}
export interface TraeIdentity {
    edition: TraeEdition;
    machineId: string;
    deviceId: string;
    appVersion?: string;
    buildVersion?: string;
    deviceBrand?: string;
    deviceCpu?: string;
    osVersion?: string;
    /**
     * Device display name; the official client sends the OS account's full name.
     * Optional because the new refresh contract does not read it.
     */
    deviceName?: string;
    /** Device model, e.g. `MacBookPro18,2`. Optional; not required by the server. */
    deviceModel?: string;
    /** The install's registered device keypair, when `storage.json` carries one. */
    deviceKeyPair?: TraeDeviceKeyPair;
    platform: NodeJS.Platform;
}
interface DeviceCenterEntry {
    /** Full storage key, whose VALUE holds this device's registration/keypair. */
    key: string;
    /** The numeric did/rdid suffix — the value upstream keys check-in on. */
    deviceId: string;
}
/**
 * Read the install's device keypair out of `storage.json`.
 *
 * Tolerant on purpose: an older install (or one that has never refreshed on the
 * new contract) simply has no keypair, and the caller must still be able to
 * resolve an identity for the chat/usage paths — only a refresh then degrades.
 * A malformed entry is treated as absent rather than failing the read.
 */
export declare function deviceKeyPairOf(storage: Record<string, unknown>, resolved?: DeviceCenterEntry): TraeDeviceKeyPair | undefined;
export interface TraeIdentityReadOptions {
    /** Platform override for testing; defaults to process.platform. */
    platform?: NodeJS.Platform;
    /** Home-directory override for testing; defaults to homedir(). */
    home?: string;
    /** Environment override for testing; defaults to process.env. */
    env?: NodeJS.ProcessEnv;
}
/** Read stable identity from Trae-owned files without generating impersonated IDs. */
export declare function readTraeIdentity(candidate: TraeStorageCandidate, options?: TraeIdentityReadOptions): Promise<TraeIdentity>;
/**
 * Try candidates in order and return the first that yields a valid identity;
 * fail hard only when none do. Mirrors the credential store's skip-missing
 * semantics so a machine with only SOLO (no CN install) resolves correctly
 * instead of pinning the first candidate and throwing on a missing file.
 * When every candidate is absent from disk the error names all tried paths;
 * a candidate that exists but fails to parse still surfaces its own error.
 */
export declare function pickTraeStorageIdentity(candidates: readonly TraeStorageCandidate[], options?: TraeIdentityReadOptions): Promise<TraeIdentity>;
/**
 * Deterministic identity for a machine that only has the Trae CLI (`traecli`).
 *
 * A CLI-only machine has no desktop `storage.json`, so the desktop identity
 * reader has nothing to read — yet the request headers still need stable
 * machine/device ids. Everything here comes from identifiers the CLI itself
 * persists (never a per-request random value):
 *
 *   - `argv.json`'s `crash-reporter-id` — a stable per-install UUID the CLI
 *     writes on first run; used directly as the device id.
 *   - `builtin/ide_version.json`'s `version` — the CLI build, sent as
 *     `x-app-version` (the desktop reader gets this from `product.json`).
 *   - a SHA-256 over the device id, host name and user name for `machineId`,
 *     matching the 64-char hex shape the official clients send.
 *
 * When `crash-reporter-id` is absent the device id falls back to the same
 * hash (still deterministic). A machine with no CLI home at all keeps failing
 * loudly — a fabricated identity is worse than a visible "not signed in".
 */
export declare function readTraeCliIdentity(edition: TraeEdition, options?: TraeIdentityReadOptions): Promise<TraeIdentity>;
/**
 * Resolve the request identity for one region: the desktop storage identity
 * when any desktop install exists, otherwise the CLI home's deterministic
 * identity (see {@link readTraeCliIdentity}).
 *
 * This is the seam the WSL2 / CLI-only case needs: `traecli` writes its token
 * to `~/.trae-cn/trae-jwt-token` and no `storage.json` exists anywhere, so
 * desktop-only resolution used to fail every directory refresh and chat
 * request even though the account itself was found.
 */
export declare function resolveTraeIdentity(candidates: readonly TraeStorageCandidate[], edition: TraeEdition, options?: TraeIdentityReadOptions): Promise<TraeIdentity>;
/**
 * Per-account check-in device id (opt-in, `pool.perAccountCheckinDevice`).
 *
 * Trae keys the daily check-in slot on `x-device-id`, and that id is a property
 * of the INSTALLATION, so a machine with several accounts in the pool pays only
 * the first one per day: the rest get business code `9095` (see
 * `src/account-pool-run.ts`). The fix users can opt into is to send a
 * per-account id derived from the real machine id and the account id, so each
 * account presents its own slot.
 *
 * Derived, never stored or random: an id that changed between runs would look
 * like a brand new device every day, and an id that ignored the machine id
 * would collide across machines. The encoding matches the real desktop id's 16
 * numeric digits (issue #106), NOT the CLI fallback's 32-hex shape, and it is
 * not the value used by the chat path — only the two check-in routes get it.
 */
export declare function checkinDeviceIdOf(base: Pick<TraeIdentity, 'deviceId'>, accountId: string): string;
/**
 * The id a RETRY of one account's check-in presents after a busy refusal (9074).
 *
 * `9074`「当前参与用户太多」is transient load, but measured behaviour is that the
 * exact id it just refused stays refused for the rest of the day: the same derived
 * id failed 20 times at 5s intervals, while a different id succeeded on the next
 * call. So a retry needs a different id — still derived from the machine id and
 * account id (cross-machine collisions stay impossible, nothing is stored), salted
 * with the attempt number so it is reproducible within the run.
 *
 * `round` is why this parameter exists. Salting with `attempt` ALONE made the id
 * a function of the machine, the account and the attempt — so every round of a day
 * produced the same `attempt 1` and `attempt 2` ids. The automatic check-in runs a
 * round every 30 minutes, so after one bad round (three ids refused) every later
 * round re-sent exactly those three refused ids: the retry only postponed the
 * original "structurally impossible" by one round. The round number is the day's
 * count of completed batches, which makes each round present ids upstream has not
 * seen. It is NOT a timestamp — a restart re-reads the same count from state, so
 * the ids stay reproducible within a round.
 *
 * Every retry uses the same 16-digit numeric encoding as `checkinDeviceIdOf`:
 * issue #106 showed that rotating the salt while retaining the old 32-hex shape
 * could never make this path work.
 *
 * `attempt` must be >= 1. Attempt 0 is always `checkinDeviceIdOf`, so the first
 * request of a day carries the same stable id it carried before this existed.
 * `round` 0 is byte-identical to the round-less form, so a day that never meets
 * `9074` twice behaves exactly as it did before rounds existed.
 */
export declare function checkinRetryDeviceIdOf(base: Pick<TraeIdentity, 'deviceId'>, accountId: string, attempt: number, round?: number): string;
/** Headers derived from actual persisted identity, never a new random identity per request. */
export declare function identityHeaders(identity: TraeIdentity): Record<string, string>;
export {};
