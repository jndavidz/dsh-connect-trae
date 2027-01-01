/**
 * Standalone Trae protocol transport for NAS / plain Node (20 / 24) use.
 *
 * Adaptation of dsh-connect-trae 4.20.7 (upstream commit 7eda820). It wires the
 * upstream protocol modules (agent-v5 -> agent-v3 -> legacy llm_utils_chat,
 * real-time `get_detail_param` catalog, DeviceProof refresh) behind one
 * DSH-free contract:
 *
 *   createTraeTransport({ token, fingerprint, zone }) => {
 *     chatStream(openaiRequestBody, signal),
 *     catalog(),
 *     refreshToken(),
 *   }
 *
 * No React, no cordis, no `@deepseek-ai/*` packages, no filesystem access.
 * Token material is only held in memory and never logged here.
 */
import { createHash } from 'node:crypto'
import { release } from 'node:os'
import type { TraeCredential, TraeRefreshOutcome, TraeUidFusionInfo } from '../../src/credential.ts'
import { normalizeTraeUidFusionInfo, traeAccountId } from '../../src/credential.ts'
import type { TraeDeviceKeyPair, TraeIdentity } from '../../src/identity.ts'
import type { TraeEdition } from '../../src/paths.ts'
import { refreshTraeCredential, type TraeRefreshDevice } from '../../src/refresh.ts'
import { TraeSoloUpstreamClient, type TraeChatRoute, type TraeSoloModel } from '../../src/solo.ts'
import type { TraeChatResult, TraeSessionUsage } from '../../src/upstream.ts'
import { regionOfCredential } from '../../src/region.ts'

/**
 * Desktop fingerprint / device identity, as produced by the PC sync script
 * (`fingerprint.json`). Only `machineId` + `deviceId` (or `devDeviceId`) are
 * required; every other field falls back to the same defaults the upstream
 * identity reader derives from a real install.
 */
export interface TraeFingerprint {
  zone?: string
  machineId?: string
  deviceId?: string
  devDeviceId?: string
  appVersion?: string
  appVersionCode?: string
  buildVersion?: string
  osVersion?: string
  deviceBrand?: string
  deviceCpu?: string
  deviceName?: string
  deviceModel?: string
  /** `windows` / `mac` / `linux` (or a Node `process.platform` value). */
  platform?: string
  deviceType?: string
  userRegion?: string
  host?: string
  edition?: TraeEdition
  deviceKeyPair?: TraeDeviceKeyPair
  [key: string]: unknown
}

/** `token.json` shape (flat) OR the trimmed object handed to the transport. */
export interface TraeTokenObject {
  token?: string
  accessToken?: string
  userId?: string | number
  accountName?: string
  refreshToken?: string
  host?: string
  userRegion?: string
  uidFusionInfo?: unknown
  tenantId?: string | number
  expiredAt?: string | number
  expiresAt?: string | number
  expiresAtMs?: number
  refreshExpiredAt?: string | number
  refreshExpiresAt?: string | number
  refreshExpiresAtMs?: number
  edition?: TraeEdition
  deviceKeyPair?: TraeDeviceKeyPair
  [key: string]: unknown
}

export type TraeTokenInput = string | TraeTokenObject

export interface TraeTransportOptions {
  /** Bare access token, or a `token.json`-shaped object. */
  token: TraeTokenInput
  /** Desktop fingerprint (`fingerprint.json`). */
  fingerprint: TraeFingerprint
  /** Logical zone name (`home` / `office` / ...); selects CN vs ai edition. */
  zone: string
  /** Force edition (`cn` | `sg` | `solo` | `solo-sg`); default inferred from zone. */
  edition?: TraeEdition
  /** Chat pool: `solo` (consumer, default) or `enterprise` (tenant gateway). */
  route?: TraeChatRoute
  /** Override the CN chat gateway base URL (tests / proxy). */
  baseUrl?: string
  /**
   * `get_detail_param` functions used by `catalog()`. Default on CN is
   * `['solo_agent_remote']` (the desktop model-selector roster measured by the
   * NAS gateway profile); `['solo_agent']` matches the 4.20.7 CN agent-v3
   * panel. ai keeps the upstream per-region list unless overridden.
   */
  catalogFunctions?: readonly string[]
  /** Injectable fetch (tests / proxies). Defaults to global `fetch`. */
  fetchImpl?: typeof fetch
  /**
   * `exec_tools` result-envelope variant (`full` / `no-nested` / `minimal` / `off`).
   * Defaults to `TRAE_DESKTOP_EXEC_ENVELOPE`, then `full`.
   */
  execEnvelope?: string
  /**
   * Desktop tool compatibility switch (default on). `false` (or
   * `TRAE_DESKTOP_TOOL_COMPAT=off`) restores the legacy full tool advertisement
   * and the legacy text-only rejection of unsupported tools.
   */
  toolCompat?: boolean
  /**
   * Mixed discovery-round closure switch (default on). `false` (or
   * `TRAE_MIXED_DISCOVERY=off`) restores immediate delivery of real tools in a
   * mixed ToolSearch round (legacy issue #169 behaviour for rollback).
   */
  mixedDiscovery?: boolean
  /**
   * Empty tool-call turn guard/retry switch (default on). `false` (or
   * `TRAE_EMPTY_TOOL_CALL_GUARD=off`) restores the legacy behaviour of ending
   * the turn silently when the upstream reports `tool_calls` with none.
   */
  emptyToolCallGuard?: boolean
  /** Optional diagnostic hook. Never receives token material from this module. */
  log?: (message: string, detail?: unknown) => void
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
  chatStream(
    openaiRequestBody: string | Record<string, unknown>,
    signal?: AbortSignal,
    functionName?: string,
  ): Promise<TraeChatResult>
  /** Live model catalog via `POST /api/ide/v1/get_detail_param`. */
  catalog(signal?: AbortSignal): Promise<TraeSoloModel[]>
  /**
   * Renew the access token with the DeviceProof contract (falling back to the
   * superseded ExchangeToken contract when no device keypair is present).
   * Updates the in-memory credential used by later `chatStream` calls.
   */
  refreshToken(signal?: AbortSignal): Promise<TraeRefreshOutcome>
  /** Snapshot of the current (possibly refreshed) credential. */
  credential(): TraeCredential
  /** Normalised device identity used for request headers. */
  identity(): TraeIdentity
  /** Stable 24-hex account id (upstream `traeAccountId`). */
  accountId(): string
  /**
   * Read-only billing record lookup for one completed request's cache counters
   * (`POST /api/v1/commercial/get_session_usage`). Fails open: any transport,
   * timeout, malformed or unknown record returns `undefined` so callers can keep
   * the SSE usage untouched. Never consumed as a chat request / quota.
   */
  sessionUsage(sessionId: string, signal?: AbortSignal): Promise<TraeSessionUsage | undefined>
  readonly zone: string
  readonly edition: TraeEdition
  readonly region: 'cn' | 'ai'
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function timeToMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function editionOf(zone: string, fingerprint: TraeFingerprint, token: TraeTokenObject, explicit?: TraeEdition): TraeEdition {
  const candidates = [explicit, fingerprint.edition, token.edition]
  for (const candidate of candidates) {
    if (candidate === 'cn' || candidate === 'sg' || candidate === 'solo' || candidate === 'solo-sg') return candidate
  }
  const z = zone.trim().toLowerCase()
  if (z === 'solo') return 'solo'
  if (z === 'ai' || z === 'sg' || z === 'solo-sg' || z.includes('sg') || z.includes('global')) {
    return z.includes('solo') ? 'solo-sg' : 'sg'
  }
  return 'cn'
}

function nodePlatformOf(fingerprint: TraeFingerprint): NodeJS.Platform {
  const raw = `${fingerprint.platform ?? ''} ${fingerprint.deviceType ?? ''}`.toLowerCase()
  if (raw.includes('win')) return 'win32'
  if (raw.includes('mac') || raw.includes('darwin') || raw.includes('osx')) return 'darwin'
  if (raw.includes('linux')) return 'linux'
  return process.platform
}

function deviceKeyPairOf(source: { deviceKeyPair?: unknown }): TraeDeviceKeyPair | undefined {
  const raw = source.deviceKeyPair
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const privateKeyPEM = nonEmpty(record['privateKeyPEM'])
  const publicKeyPEM = nonEmpty(record['publicKeyPEM'])
  return privateKeyPEM === undefined || publicKeyPEM === undefined ? undefined : { privateKeyPEM, publicKeyPEM }
}

function normalizeIdentity(fingerprint: TraeFingerprint, edition: TraeEdition): TraeIdentity {
  const platform = nodePlatformOf(fingerprint)
  const machineId = nonEmpty(fingerprint.machineId) ?? nonEmpty(fingerprint.devDeviceId) ?? nonEmpty(fingerprint.deviceId)
  if (machineId === undefined) throw new Error('fingerprint.machineId (or deviceId/devDeviceId) is required')
  const deviceId = nonEmpty(fingerprint.deviceId) ?? nonEmpty(fingerprint.devDeviceId)
    ?? createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  const appVersion = nonEmpty(fingerprint.appVersion)
  const buildVersion = nonEmpty(fingerprint.buildVersion)
  const deviceBrand = nonEmpty(fingerprint.deviceBrand)
  const deviceCpu = nonEmpty(fingerprint.deviceCpu)
  const deviceName = nonEmpty(fingerprint.deviceName)
  const deviceModel = nonEmpty(fingerprint.deviceModel)
  const osVersion = nonEmpty(fingerprint.osVersion)
    ?? `${platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform} ${release()}`
  const deviceKeyPair = deviceKeyPairOf(fingerprint)
  return {
    edition,
    machineId,
    deviceId,
    ...appVersion === undefined ? {} : { appVersion },
    ...buildVersion === undefined ? {} : { buildVersion },
    ...deviceBrand === undefined ? {} : { deviceBrand },
    ...deviceCpu === undefined ? {} : { deviceCpu },
    ...deviceName === undefined ? {} : { deviceName },
    ...deviceModel === undefined ? {} : { deviceModel },
    ...deviceKeyPair === undefined ? {} : { deviceKeyPair },
    osVersion,
    platform,
  }
}

function normalizeCredential(
  token: TraeTokenInput,
  fingerprint: TraeFingerprint,
  edition: TraeEdition,
): TraeCredential {
  if (typeof token === 'string') {
    const accessToken = token.trim()
    if (accessToken === '') throw new Error('token is required')
    const userRegion = nonEmpty(fingerprint.userRegion)
    const host = nonEmpty(fingerprint.host) ?? ''
    return {
      accessToken,
      userId: '',
      host,
      ...userRegion === undefined ? {} : { userRegion },
      expiresAtMs: 0,
      edition,
      source: 'cli',
    }
  }
  if (typeof token !== 'object' || token === null || Array.isArray(token)) throw new Error('token must be a string or object')
  const accessToken = nonEmpty(token.accessToken) ?? nonEmpty(token.token)
  if (accessToken === undefined) throw new Error('token.accessToken (or token.token) is required')
  const userId = token.userId === undefined || token.userId === null ? '' : String(token.userId)
  const refreshToken = nonEmpty(token.refreshToken)
  const accountName = nonEmpty(token.accountName)
  const tenantId = token.tenantId === undefined || token.tenantId === null ? undefined : String(token.tenantId)
  const host = nonEmpty(token.host) ?? nonEmpty(fingerprint.host) ?? ''
  const userRegion = nonEmpty(token.userRegion) ?? nonEmpty(fingerprint.userRegion)
  const uidFusionInfo: TraeUidFusionInfo | undefined = normalizeTraeUidFusionInfo(token.uidFusionInfo)
  const expiresAtMs = timeToMs(token.expiresAtMs ?? token.expiredAt ?? token.expiresAt) ?? 0
  const refreshExpiresAtMs = timeToMs(token.refreshExpiresAtMs ?? token.refreshExpiredAt ?? token.refreshExpiresAt)
  return {
    accessToken,
    ...refreshToken === undefined ? {} : { refreshToken },
    userId,
    ...accountName === undefined ? {} : { accountName },
    ...tenantId === undefined ? {} : { tenantId },
    host,
    ...userRegion === undefined ? {} : { userRegion },
    ...uidFusionInfo === undefined ? {} : { uidFusionInfo },
    expiresAtMs,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    edition,
    source: 'desktop',
  }
}

/**
 * Build the standalone transport. Pure in-memory: the caller owns token
 * storage, zone reloads and persistence of refreshed tokens.
 */
export function createTraeTransport(options: TraeTransportOptions): TraeTransport {
  const zone = String(options.zone ?? '').trim()
  if (zone === '') throw new Error('zone is required')
  if (typeof options.fingerprint !== 'object' || options.fingerprint === null) throw new Error('fingerprint is required')
  const tokenObject: TraeTokenObject = typeof options.token === 'string' ? { token: options.token } : options.token
  const edition = editionOf(zone, options.fingerprint, tokenObject, options.edition)
  const credential = normalizeCredential(options.token, options.fingerprint, edition)
  const identity = normalizeIdentity(options.fingerprint, edition)
  const region = regionOfCredential(credential) === 'ai' ? 'ai' : 'cn'
  const deviceKeyPair = deviceKeyPairOf(options.fingerprint) ?? deviceKeyPairOf(tokenObject)
  const catalogFunctions = options.catalogFunctions ?? (region === 'cn' ? ['solo_agent_remote'] : undefined)
  const fetchImpl = options.fetchImpl ?? fetch
  const client = new TraeSoloUpstreamClient({
    credential: async () => credential,
    identity: async () => identity,
    route: options.route ?? 'solo',
    ...options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl },
    fetchImpl,
    ...options.log === undefined ? {} : { log: options.log },
    ...options.execEnvelope === undefined ? {} : { execEnvelope: options.execEnvelope },
    ...options.toolCompat === undefined ? {} : { toolCompat: options.toolCompat },
    ...options.mixedDiscovery === undefined ? {} : { mixedDiscovery: options.mixedDiscovery },
    ...options.emptyToolCallGuard === undefined ? {} : { emptyToolCallGuard: options.emptyToolCallGuard },
    // Always enable the CN chain (v5 -> v3 -> legacy) for the standalone core.
    agentV3: true,
    ...catalogFunctions === undefined ? {} : { directoryFunctions: catalogFunctions },
  })

  return {
    zone,
    edition,
    region,
    chatStream(openaiRequestBody, signal, functionName) {
      const bodyJson = typeof openaiRequestBody === 'string' ? openaiRequestBody : JSON.stringify(openaiRequestBody)
      return client.chatStream(bodyJson, signal, functionName)
    },
    catalog(signal) {
      return client.fetchModels(signal)
    },
    async refreshToken(signal) {
      const device: TraeRefreshDevice = {
        deviceId: identity.deviceId,
        machineId: identity.machineId,
        ...identity.deviceName === undefined ? {} : { deviceName: identity.deviceName },
        ...identity.deviceModel === undefined ? {} : { deviceModel: identity.deviceModel },
        ...identity.deviceBrand === undefined ? {} : { deviceBrand: identity.deviceBrand },
        ...identity.deviceCpu === undefined ? {} : { deviceCpu: identity.deviceCpu },
        ...identity.osVersion === undefined ? {} : { osVersion: identity.osVersion },
        ...identity.appVersion === undefined ? {} : { appVersion: identity.appVersion },
        ...deviceKeyPair === undefined ? {} : { deviceKeyPair },
      }
      const outcome = await refreshTraeCredential(credential, signal, device)
      credential.accessToken = outcome.accessToken
      if (outcome.refreshToken !== undefined) credential.refreshToken = outcome.refreshToken
      credential.expiresAtMs = outcome.expiresAtMs
      if (outcome.refreshExpiresAtMs !== undefined) credential.refreshExpiresAtMs = outcome.refreshExpiresAtMs
      if (outcome.host !== undefined && outcome.host !== '') credential.host = outcome.host
      return outcome
    },
    credential: () => ({ ...credential }),
    identity: () => ({ ...identity }),
    accountId: () => traeAccountId(credential),
    sessionUsage(sessionId, signal) {
      return client.sessionUsage(sessionId, signal)
    },
  }
}