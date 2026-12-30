import type { TraeEdition } from './paths.ts';
export interface TraeCredential {
    accessToken: string;
    refreshToken?: string;
    userId: string;
    accountName?: string;
    /**
     * Trae tenant this account belongs to (`account.tenant_id`, e.g. `272193024`
     * for a `tob_online` enterprise), absent for a personal account.
     *
     * This is what decides whether the ENTERPRISE pool can serve the account at
     * all. The tenant gateway accepts any CN token for its DIRECTORY read — a
     * personal account gets the full 49-model roster back — so "the roster
     * loaded" proves nothing about billing rights. Its chat endpoint is what
     * refuses: a personal account answers `4019` (risk control), a tenant account
     * streams normally. Because the two are indistinguishable from the roster,
     * the account list itself has to carry the flag.
     */
    tenantId?: string;
    host: string;
    /**
     * Region claim from the decrypted storage document (`userRegion.region`,
     * 'CN' | 'SG', possibly lowercase). Drives the routing bucket together with
     * `host`; see `regionOfCredential`.
     */
    userRegion?: string;
    /** Trae CN account fusion metadata; old/new UID logins are one account. */
    uidFusionInfo?: TraeUidFusionInfo;
    expiresAtMs: number;
    refreshExpiresAtMs?: number;
    edition: TraeEdition;
    source: 'desktop' | 'dsh' | 'cli';
}
export interface TraeUidFusionInfo {
    businessUid?: string;
    oldUid?: string;
    newUid?: string;
    businessStatus?: number;
}
export interface TraeRefreshOutcome {
    accessToken: string;
    refreshToken?: string;
    expiresAtMs: number;
    refreshExpiresAtMs?: number;
    host?: string;
}
export declare function normalizeTraeUidFusionInfo(value: unknown): TraeUidFusionInfo | undefined;
/**
 * Whether this account belongs to a Trae tenant, i.e. may bill the enterprise
 * pool.
 *
 * Evidence (2026-10-17, live): the tenant's own account carries
 * `account.tenant_id` / `tenant_name` and `scope: 'saas'`; the personal SOLO
 * account carries neither and reports `scope: 'marscode'`. Only the tenant one
 * streams on the enterprise gateway — the other answers `4019` risk control.
 */
export declare function isEnterpriseAccount(credential: Pick<TraeCredential, 'tenantId'> | undefined): boolean;
export declare function traeAccountId(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>): string;
/** Canonical id plus the pre-fusion id, so old settings keep resolving. */
export declare function traeAccountIds(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>): string[];
/** Whether a saved id names this account, including a pre-fusion legacy id. */
export declare function traeAccountIdMatches(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>, accountId: string): boolean;
/**
 * The exact shape of an account id — sha256 hex sliced to 24 characters, which is
 * what {@link traeAccountId} emits and therefore the only string a request may
 * legitimately name.
 *
 * This regex is a traversal guard as much as a validator: an id becomes part of a
 * path (`$DSH_HOME/.trae-pool.<panel>.json` uses it as a key, and a credential
 * lookup receives one), so `../../etc/passwd` has to fail here rather than fail
 * somewhere closer to the filesystem. Exported so an HTTP route can answer a bad
 * id with 400 instead of letting an exception surface as a 500.
 */
export declare const TRAE_ACCOUNT_ID_RE: RegExp;
/** Whether a request-supplied value is a well-formed Trae account id. */
export declare function isTraeAccountId(value: unknown): value is string;
