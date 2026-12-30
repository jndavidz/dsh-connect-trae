import { hostname } from 'node:os';
import { randomBytes, sign } from 'node:crypto';
/** Path of the current token-exchange endpoint, relative to the credential host. */
export const TRAE_EXCHANGE_TOKEN_PATH = '/trae/api/v3/oauth/ExchangeToken';
/** Path of the superseded endpoint; only reachable as the fallback. */
export const TRAE_LEGACY_EXCHANGE_TOKEN_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken';
/** Shared desktop ClientID; the current contract also uses it for `cn` / `sg`. */
const DESKTOP_CLIENT_ID = 'ono9krqynydwx5';
/** SOLO ClientID; every SOLO package uses it, CN and international alike. */
const SOLO_CLIENT_ID = 'en1oxy7wnw8j9n';
/** The current contract: `/trae/api/v3`, per-edition ClientID, always proofed. */
const CURRENT_CONTRACT = {
    cn: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: DESKTOP_CLIENT_ID, platformCode: 'IDE_PC' },
    sg: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: DESKTOP_CLIENT_ID, platformCode: 'IDE_PC' },
    solo: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: SOLO_CLIENT_ID, platformCode: 'SOLO_PC' },
    'solo-sg': { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: SOLO_CLIENT_ID, platformCode: 'SOLO_PC' },
};
/**
 * The OAuth host each edition's ExchangeToken actually answers on, when the
 * credential itself does not name one (issue #115).
 *
 * ONLY entries backed by a measurement are listed. The reporter probed every
 * candidate host with a deliberately invalid refresh token (no real credential
 * spent) and got:
 *
 *   api.trae.cn                 -> 401 `20101 refresh token is invalid` (endpoint EXISTS)
 *   console.enterprise.trae.cn  -> 404 Not Found                       (no endpoint)
 *   work.enterprise.trae.cn     -> 405
 *   trae-api-cn.mchost.guru     -> 404
 *
 * So the CN install's OAuth endpoint is `api.trae.cn` REGARDLESS of which
 * gateway its chat requests go through — an enterprise account whose chat bills
 * through `console.enterprise.trae.cn` still refreshes here. That is why this
 * table keys on the EDITION, not on the credential's chat host.
 *
 * `sg` / `solo-sg` are deliberately absent: their OAuth host is not verified in
 * `docs/INTL_SG_EVIDENCE.md`, and guessing one would replace an honest "host is
 * missing" with a request to a host that may not exist. An edition missing from
 * this table keeps failing loudly.
 */
const DEFAULT_REFRESH_HOST = {
    cn: 'https://api.trae.cn',
    solo: 'https://api.trae.cn',
};
/**
 * The host to exchange a token on: the credential's own when it names one, else
 * the measured default for its edition.
 *
 * A credential saved before the client stopped writing `host` (issue #115) has
 * `host: ''` on disk. Without this fallback it could never refresh again — and
 * the reporter had 17 such copies, all dead until re-signed-in.
 */
function refreshHostOf(credential) {
    const claimed = typeof credential.host === 'string' ? credential.host.trim() : '';
    if (claimed !== '')
        return claimed;
    const fallback = DEFAULT_REFRESH_HOST[credential.edition];
    if (fallback === undefined)
        throw new Error('Trae refresh host is missing');
    return fallback;
}
/** The ClientID the official client uses for one edition. */
export function refreshClientIdOf(edition) {
    return CURRENT_CONTRACT[edition].clientId;
}
/**
 * The `PlatformCode` the official client sends for one edition. Exported so the
 * settings card and diagnostics can describe the same table the refresh uses.
 */
export function refreshPlatformCodeOf(edition) {
    return CURRENT_CONTRACT[edition].platformCode;
}
function normalizeHost(host) {
    const value = host.trim();
    if (value === '')
        throw new Error('Trae refresh host is missing');
    return value.replace(/\/$/, '');
}
/** `OSInfo` value the official client sends (a bare platform word). */
function osInfo(platform = process.platform) {
    return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform;
}
/**
 * Build the exact string the official client signs.
 *
 * The separator is a NEWLINE, not a space: the shipped bundle joins the six
 * fields with `.join("\n")`. This is load-bearing rather than cosmetic — a
 * space-joined message of identical fields is rejected with `20403 Token device
 * not match`, which is indistinguishable from a wrong key and sends debugging
 * in entirely the wrong direction.
 */
export function traeDeviceProofMessage(input) {
    return ['POST', input.path, input.clientId, input.refreshToken, String(input.timestamp), input.nonce].join('\n');
}
/**
 * Sign a device proof with the install's own private key.
 *
 * `timestamp`/`nonce` are injectable so tests can pin a deterministic signature;
 * the defaults are the whole-second timestamp and 16 random bytes the official
 * client uses.
 */
export function signTraeDeviceProof(input) {
    const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
    const nonce = input.nonce ?? randomBytes(16).toString('hex');
    const message = traeDeviceProofMessage({
        path: input.path, clientId: input.clientId, refreshToken: input.refreshToken, timestamp, nonce,
    });
    const Signature = sign('sha256', Buffer.from(message), input.privateKeyPEM).toString('base64');
    return { Signature, Timestamp: timestamp, Nonce: nonce };
}
/** The `DeviceInfo` block the current contract sends. */
export function traeDeviceInfoBody(contract, device, platform) {
    const os = osInfo(platform);
    return {
        DeviceID: device.deviceId,
        MachineID: device.machineId,
        PlatformCode: contract.platformCode,
        DeviceType: 'PC',
        ...device.deviceName === undefined ? {} : { DeviceName: device.deviceName },
        ...device.deviceModel === undefined ? {} : { DeviceModel: device.deviceModel },
        ...device.appVersion === undefined ? {} : { ClientVersion: device.appVersion },
        ...device.deviceKeyPair === undefined ? {} : { DevicePublicKey: device.deviceKeyPair.publicKeyPEM },
        ...device.deviceBrand === undefined ? {} : { DeviceBrand: device.deviceBrand },
        ...device.deviceCpu === undefined ? {} : { DeviceCPU: device.deviceCpu },
        OSInfo: os,
        OSVersion: device.osVersion ?? `${os} ${hostname()}`,
    };
}
/** The current contract's complete request body. */
function currentBody(credential, contract, device) {
    return {
        ClientID: contract.clientId,
        ClientSecret: '',
        RefreshToken: credential.refreshToken,
        DeviceInfo: traeDeviceInfoBody(contract, device),
        DeviceProof: signTraeDeviceProof({
            path: contract.path,
            clientId: contract.clientId,
            refreshToken: credential.refreshToken ?? '',
            privateKeyPEM: device.deviceKeyPair.privateKeyPEM,
        }),
        ...device.appVersion === undefined ? {} : { IDEVersion: device.appVersion },
    };
}
/**
 * The superseded shape, kept as a fallback for installs the current contract
 * cannot serve: a machine whose `storage.json` carries no device keypair (an
 * older install that has never refreshed on the new contract, or a CLI-only
 * home) has nothing to sign a proof with.
 *
 * The ClientID split is the SAME one the current contract uses, and that is not
 * a coincidence — it is enforced by the OAuth CLIENT, not by the endpoint: a
 * SOLO-package refresh token is refused by the DESKTOP client with `10101
 * refresh token is not matched to the client`, and vice versa, on this path
 * exactly as on the current one. Verified 2026-10-11 across all four editions:
 * each answers 200 here with its own ClientID and 400 with the other one.
 *
 * The pre-3.1.0 code hardcoded the desktop ClientID on this path, which is why
 * an international SOLO account had no working fallback at all.
 */
function legacyBody(credential, clientId) {
    return {
        ClientID: clientId,
        ClientSecret: '-',
        RefreshToken: credential.refreshToken,
        UserID: credential.userId,
    };
}
/** Parse one ExchangeToken response into an outcome, or throw with the reason. */
function outcomeOf(payload, label) {
    const result = payload.Result;
    const accessToken = typeof result?.['Token'] === 'string' ? result['Token'] : '';
    if (accessToken === '')
        throw new Error(`${label} returned no token`);
    const expiry = result?.['TokenExpireAt'];
    const expiresAtMs = typeof expiry === 'number' ? expiry : typeof expiry === 'string' ? Date.parse(expiry) : Number.NaN;
    if (!Number.isFinite(expiresAtMs))
        throw new Error(`${label} returned an invalid expiry`);
    const refreshToken = typeof result?.['RefreshToken'] === 'string' && result['RefreshToken'] !== '' ? result['RefreshToken'] : undefined;
    // The current contract also reports when the REFRESH token dies. Recording it
    // is what lets the store know a refresh is impossible before asking again,
    // instead of surfacing the same 401 forever.
    const refreshExpiry = result?.['RefreshExpireAt'];
    const parsedRefreshExpiry = typeof refreshExpiry === 'string' ? Date.parse(refreshExpiry) : Number.NaN;
    const refreshExpiresAtMs = typeof refreshExpiry === 'number' && Number.isFinite(refreshExpiry) && refreshExpiry > 0
        ? refreshExpiry
        : Number.isFinite(parsedRefreshExpiry) ? parsedRefreshExpiry : undefined;
    return {
        accessToken,
        ...refreshToken === undefined ? {} : { refreshToken },
        expiresAtMs,
        ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    };
}
/** POST one refresh body and parse it, labelling failures with the path tried. */
async function postExchangeToken(host, path, body, signal, label) {
    const response = await fetch(`${normalizeHost(host)}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!response.ok)
        throw new Error(`${label} failed (http ${response.status})`);
    return outcomeOf(await response.json(), label);
}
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
export async function refreshTraeCredential(credential, signal, device) {
    const contract = CURRENT_CONTRACT[credential.edition];
    if (contract === undefined)
        throw new Error(`Trae ${credential.edition} refresh contract is not verified`);
    if (credential.refreshToken === undefined)
        throw new Error('Trae refresh token is missing');
    const attempts = [];
    // --- Current contract: needs a registered device keypair to sign with. ---
    if (device?.deviceKeyPair === undefined) {
        attempts.push(`${contract.path}: no device keypair in this install's storage`);
    }
    else {
        try {
            return await postExchangeToken(refreshHostOf(credential), contract.path, currentBody(credential, contract, device), signal, 'Trae token refresh');
        }
        catch (error) {
            attempts.push(`${contract.path}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // --- Superseded contract: no device block, but the same ClientID split. ---
    try {
        return await postExchangeToken(refreshHostOf(credential), TRAE_LEGACY_EXCHANGE_TOKEN_PATH, legacyBody(credential, contract.clientId), signal, 'Trae token refresh (legacy)');
    }
    catch (error) {
        attempts.push(`${TRAE_LEGACY_EXCHANGE_TOKEN_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw new Error(`Trae token refresh failed — ${attempts.join('; ')}`);
}
