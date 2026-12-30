/**
 * Host-neutral credential types and pure account-id helpers.
 *
 * Split out of `auth.ts` so the protocol core (agent-v3 / agent-v5 / solo /
 * refresh / protocol) compiles and runs WITHOUT the DSH plugin host packages
 * (`@deepseek-ai/dsh-atomic-write`, `@deepseek-ai/dsh-home-paths`). `auth.ts`
 * re-exports every symbol from here, so existing plugin code and tests keep
 * importing from `./auth.ts` unchanged.
 *
 * Adapted from dsh-connect-trae 4.20.7 (commit 7eda820).
 */
import { createHash } from 'node:crypto'
import type { TraeEdition } from './paths.ts'

export interface TraeCredential {
  accessToken: string
  refreshToken?: string
  userId: string
  accountName?: string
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
  tenantId?: string
  host: string
  /**
   * Region claim from the decrypted storage document (`userRegion.region`,
   * 'CN' | 'SG', possibly lowercase). Drives the routing bucket together with
   * `host`; see `regionOfCredential`.
   */
  userRegion?: string
  /** Trae CN account fusion metadata; old/new UID logins are one account. */
  uidFusionInfo?: TraeUidFusionInfo
  expiresAtMs: number
  refreshExpiresAtMs?: number
  edition: TraeEdition
  source: 'desktop' | 'dsh' | 'cli'
}

export interface TraeUidFusionInfo {
  businessUid?: string
  oldUid?: string
  newUid?: string
  businessStatus?: number
}

export interface TraeRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  host?: string
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function normalizeTraeUidFusionInfo(value: unknown): TraeUidFusionInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const businessUid = optionalString(record['businessUid'])
  const oldUid = optionalString(record['oldUid'])
  const newUid = optionalString(record['newUid'])
  const businessStatus = typeof record['businessStatus'] === 'number' && Number.isFinite(record['businessStatus'])
    ? record['businessStatus']
    : undefined
  if (businessUid === undefined && oldUid === undefined && newUid === undefined && businessStatus === undefined) return undefined
  return {
    ...businessUid === undefined ? {} : { businessUid },
    ...oldUid === undefined ? {} : { oldUid },
    ...newUid === undefined ? {} : { newUid },
    ...businessStatus === undefined ? {} : { businessStatus },
  }
}

/**
 * Whether this account belongs to a Trae tenant, i.e. may bill the enterprise
 * pool.
 *
 * Evidence (2026-10-17, live): the tenant's own account carries
 * `account.tenant_id` / `tenant_name` and `scope: 'saas'`; the personal SOLO
 * account carries neither and reports `scope: 'marscode'`. Only the tenant one
 * streams on the enterprise gateway — the other answers `4019` risk control.
 */
export function isEnterpriseAccount(credential: Pick<TraeCredential, 'tenantId'> | undefined): boolean {
  return credential?.tenantId !== undefined && credential.tenantId.trim() !== ''
}

export function traeAccountId(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>): string {
  const canonicalUserId = credential.uidFusionInfo?.newUid
    || credential.uidFusionInfo?.businessUid
    || credential.userId
    || credential.accountName
    || 'unknown'
  const stable = `${credential.edition}\0${canonicalUserId}`
  return createHash('sha256').update(stable).digest('hex').slice(0, 24)
}

/** Canonical id plus the pre-fusion id, so old settings keep resolving. */
export function traeAccountIds(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>): string[] {
  const canonical = traeAccountId(credential)
  const ids = new Set<string>([canonical])
  const addLegacy = (userId: string | undefined): void => {
    if ((userId === undefined || userId === '') && credential.userId !== '') return
    const stable = userId || credential.accountName
    if (stable === undefined || stable === '') return
    ids.add(createHash('sha256').update(`${credential.edition}\0${stable}`).digest('hex').slice(0, 24))
  }
  addLegacy(credential.userId)
  addLegacy(credential.uidFusionInfo?.oldUid)
  addLegacy(credential.uidFusionInfo?.businessUid)
  return [...ids]
}

/** Whether a saved id names this account, including a pre-fusion legacy id. */
export function traeAccountIdMatches(
  credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>,
  accountId: string,
): boolean {
  return traeAccountIds(credential).includes(accountId)
}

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
export const TRAE_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/

/** Whether a request-supplied value is a well-formed Trae account id. */
export function isTraeAccountId(value: unknown): value is string {
  return typeof value === 'string' && TRAE_ACCOUNT_ID_RE.test(value)
}