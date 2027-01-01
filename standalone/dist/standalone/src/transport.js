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
import { createHash } from 'node:crypto';
import { release } from 'node:os';
import { normalizeTraeUidFusionInfo, traeAccountId } from "../../src/credential.js";
import { refreshTraeCredential } from "../../src/refresh.js";
import { TraeSoloUpstreamClient } from "../../src/solo.js";
import { regionOfCredential } from "../../src/region.js";
function nonEmpty(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function timeToMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0)
        return value > 1e12 ? value : value * 1000;
    if (typeof value !== 'string' || value.trim() === '')
        return undefined;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0)
        return numeric > 1e12 ? numeric : numeric * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
function editionOf(zone, fingerprint, token, explicit) {
    const candidates = [explicit, fingerprint.edition, token.edition];
    for (const candidate of candidates) {
        if (candidate === 'cn' || candidate === 'sg' || candidate === 'solo' || candidate === 'solo-sg')
            return candidate;
    }
    const z = zone.trim().toLowerCase();
    if (z === 'solo')
        return 'solo';
    if (z === 'ai' || z === 'sg' || z === 'solo-sg' || z.includes('sg') || z.includes('global')) {
        return z.includes('solo') ? 'solo-sg' : 'sg';
    }
    return 'cn';
}
function nodePlatformOf(fingerprint) {
    const raw = `${fingerprint.platform ?? ''} ${fingerprint.deviceType ?? ''}`.toLowerCase();
    if (raw.includes('win'))
        return 'win32';
    if (raw.includes('mac') || raw.includes('darwin') || raw.includes('osx'))
        return 'darwin';
    if (raw.includes('linux'))
        return 'linux';
    return process.platform;
}
function deviceKeyPairOf(source) {
    const raw = source.deviceKeyPair;
    if (typeof raw !== 'object' || raw === null)
        return undefined;
    const record = raw;
    const privateKeyPEM = nonEmpty(record['privateKeyPEM']);
    const publicKeyPEM = nonEmpty(record['publicKeyPEM']);
    return privateKeyPEM === undefined || publicKeyPEM === undefined ? undefined : { privateKeyPEM, publicKeyPEM };
}
function normalizeIdentity(fingerprint, edition) {
    const platform = nodePlatformOf(fingerprint);
    const machineId = nonEmpty(fingerprint.machineId) ?? nonEmpty(fingerprint.devDeviceId) ?? nonEmpty(fingerprint.deviceId);
    if (machineId === undefined)
        throw new Error('fingerprint.machineId (or deviceId/devDeviceId) is required');
    const deviceId = nonEmpty(fingerprint.deviceId) ?? nonEmpty(fingerprint.devDeviceId)
        ?? createHash('sha256').update(machineId).digest('hex').slice(0, 32);
    const appVersion = nonEmpty(fingerprint.appVersion);
    const buildVersion = nonEmpty(fingerprint.buildVersion);
    const deviceBrand = nonEmpty(fingerprint.deviceBrand);
    const deviceCpu = nonEmpty(fingerprint.deviceCpu);
    const deviceName = nonEmpty(fingerprint.deviceName);
    const deviceModel = nonEmpty(fingerprint.deviceModel);
    const osVersion = nonEmpty(fingerprint.osVersion)
        ?? `${platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform} ${release()}`;
    const deviceKeyPair = deviceKeyPairOf(fingerprint);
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
    };
}
function normalizeCredential(token, fingerprint, edition) {
    if (typeof token === 'string') {
        const accessToken = token.trim();
        if (accessToken === '')
            throw new Error('token is required');
        const userRegion = nonEmpty(fingerprint.userRegion);
        const host = nonEmpty(fingerprint.host) ?? '';
        return {
            accessToken,
            userId: '',
            host,
            ...userRegion === undefined ? {} : { userRegion },
            expiresAtMs: 0,
            edition,
            source: 'cli',
        };
    }
    if (typeof token !== 'object' || token === null || Array.isArray(token))
        throw new Error('token must be a string or object');
    const accessToken = nonEmpty(token.accessToken) ?? nonEmpty(token.token);
    if (accessToken === undefined)
        throw new Error('token.accessToken (or token.token) is required');
    const userId = token.userId === undefined || token.userId === null ? '' : String(token.userId);
    const refreshToken = nonEmpty(token.refreshToken);
    const accountName = nonEmpty(token.accountName);
    const tenantId = token.tenantId === undefined || token.tenantId === null ? undefined : String(token.tenantId);
    const host = nonEmpty(token.host) ?? nonEmpty(fingerprint.host) ?? '';
    const userRegion = nonEmpty(token.userRegion) ?? nonEmpty(fingerprint.userRegion);
    const uidFusionInfo = normalizeTraeUidFusionInfo(token.uidFusionInfo);
    const expiresAtMs = timeToMs(token.expiresAtMs ?? token.expiredAt ?? token.expiresAt) ?? 0;
    const refreshExpiresAtMs = timeToMs(token.refreshExpiresAtMs ?? token.refreshExpiredAt ?? token.refreshExpiresAt);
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
    };
}
/**
 * Build the standalone transport. Pure in-memory: the caller owns token
 * storage, zone reloads and persistence of refreshed tokens.
 */
export function createTraeTransport(options) {
    const zone = String(options.zone ?? '').trim();
    if (zone === '')
        throw new Error('zone is required');
    if (typeof options.fingerprint !== 'object' || options.fingerprint === null)
        throw new Error('fingerprint is required');
    const tokenObject = typeof options.token === 'string' ? { token: options.token } : options.token;
    const edition = editionOf(zone, options.fingerprint, tokenObject, options.edition);
    const credential = normalizeCredential(options.token, options.fingerprint, edition);
    const identity = normalizeIdentity(options.fingerprint, edition);
    const region = regionOfCredential(credential) === 'ai' ? 'ai' : 'cn';
    const deviceKeyPair = deviceKeyPairOf(options.fingerprint) ?? deviceKeyPairOf(tokenObject);
    const catalogFunctions = options.catalogFunctions ?? (region === 'cn' ? ['solo_agent_remote'] : undefined);
    const fetchImpl = options.fetchImpl ?? fetch;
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
    });
    return {
        zone,
        edition,
        region,
        chatStream(openaiRequestBody, signal, functionName) {
            const bodyJson = typeof openaiRequestBody === 'string' ? openaiRequestBody : JSON.stringify(openaiRequestBody);
            return client.chatStream(bodyJson, signal, functionName);
        },
        catalog(signal) {
            return client.fetchModels(signal);
        },
        async refreshToken(signal) {
            const device = {
                deviceId: identity.deviceId,
                machineId: identity.machineId,
                ...identity.deviceName === undefined ? {} : { deviceName: identity.deviceName },
                ...identity.deviceModel === undefined ? {} : { deviceModel: identity.deviceModel },
                ...identity.deviceBrand === undefined ? {} : { deviceBrand: identity.deviceBrand },
                ...identity.deviceCpu === undefined ? {} : { deviceCpu: identity.deviceCpu },
                ...identity.osVersion === undefined ? {} : { osVersion: identity.osVersion },
                ...identity.appVersion === undefined ? {} : { appVersion: identity.appVersion },
                ...deviceKeyPair === undefined ? {} : { deviceKeyPair },
            };
            const outcome = await refreshTraeCredential(credential, signal, device);
            credential.accessToken = outcome.accessToken;
            if (outcome.refreshToken !== undefined)
                credential.refreshToken = outcome.refreshToken;
            credential.expiresAtMs = outcome.expiresAtMs;
            if (outcome.refreshExpiresAtMs !== undefined)
                credential.refreshExpiresAtMs = outcome.refreshExpiresAtMs;
            if (outcome.host !== undefined && outcome.host !== '')
                credential.host = outcome.host;
            return outcome;
        },
        credential: () => ({ ...credential }),
        identity: () => ({ ...identity }),
        accountId: () => traeAccountId(credential),
        sessionUsage(sessionId, signal) {
            return client.sessionUsage(sessionId, signal);
        },
    };
}
