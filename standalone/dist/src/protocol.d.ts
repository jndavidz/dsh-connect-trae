import type { TraeCredential } from './credential.ts';
import type { TraeIdentity } from './identity.ts';
import type { TraeEdition } from './paths.ts';
import type { TraeChatRoute } from './solo.ts';
export declare const TRAE_CN_AGENT_TASK_PATH = "/api/agent/v3/create_agent_task";
export declare const TRAE_CN_TITLE_PATH = "/api/agent/v3/llm_utils_chat";
export interface OpenAITextMessage {
    role: 'assistant' | 'system' | 'user';
    content: string;
}
export interface TraeAgentTaskBody {
    messages: {
        role: OpenAITextMessage['role'];
        content: {
            type: 'text';
            text: string;
        }[];
    }[];
    model: string;
    function: string;
    stream: true;
    request_id: string;
    session_id: string;
    max_tokens?: number;
}
/**
 * Evidence-bounded body draft. It is intentionally pure and offline; the
 * network client remains disabled until a controlled request validates it.
 */
export declare function buildTraeAgentTaskBody(messages: readonly OpenAITextMessage[], model: string, options?: {
    maxTokens?: number;
    requestId?: string;
    sessionId?: string;
}): TraeAgentTaskBody;
export type TraeHeaderProfile = 'agent-task' | 'model-detail' | 'raw-chat' | 'native-curl';
/**
 * Numeric version code sent when the persisted build version is not a plain
 * integer. The upstream binds `x-app-version-code` / `x-ide-version-code` as a
 * number: Trae stores `iCubeLastVersion` as a dotted build string (observed
 * `2.3.76922` on TRAE SOLO CN 0.1.56), which the server rejects with
 * `4001 ... expr_path=app_version_code, cause=parameter type does not match
 * binding data`. Verified 2026-08-29: with a numeric code the same request
 * returns HTTP 200 + `text/event-stream` on
 * `/api/agent/v3/llm_utils_chat` (`solo_work_lite`).
 *
 * Only the *format* of this field is normalised. Machine, device and app
 * version stay exactly as persisted — nothing here impersonates a device.
 *
 * The upstream also picks the model roster by this value, so it has to track
 * what the current IDE sends. Measured 2026-12-20 on the CN gateway
 * (`get_detail_param`, `function: solo_agent_remote`), same credential and
 * body, only the version code changed: `20260716` → 50 configs,
 * `20260820` → 77, `20261001` → 79, `20261123` → 79, `20261124` → 81.
 * `deepseek-v4.1-flash-1214` and `doubao-seed-2.2-turbo` appear only from
 * `20261124`; Trae CN 3.4.38 sends that value on both headers. The real value
 * cannot be read from disk: `product.json` has `20250325` and `iCubeLastVersion`
 * is the dotted build (`2.3.119685`); the IDE gets it from server config.
 *
 * The roster is per gateway. CN consumer and enterprise tenant pools now both
 * use the measured code; SG (international) keeps the old code until someone
 * repeats the comparison against that gateway. An enterprise credential carries
 * `edition: 'cn'`, so the route is still passed explicitly even though the CN
 * editions already select the new value.
 */
export declare const TRAE_VERSION_CODE_FALLBACK = "20261124";
/**
 * Keep a purely numeric build version; fall back per edition and route when it
 * cannot bind. The enterprise route uses the measured CN code; SG editions
 * keep their unmeasured fallback.
 */
export declare function normalizeTraeVersionCode(buildVersion: string | undefined, edition?: TraeEdition, route?: TraeChatRoute): string;
/**
 * Headers shared by every Trae edition. The same shape is accepted by both
 * gateways (verified read-only on the international gateway 2026-09-15,
 * docs/INTL_SG_EVIDENCE.md §2.3: identical `x-app-id`, identity headers, and
 * `Cloud-IDE-JWT` auth), so there is no per-edition branch any more — except
 * the version-code fallback, which follows `credential.edition` and the
 * request's `route` (see `normalizeTraeVersionCode`).
 */
export declare function buildTraeHeaders(credential: TraeCredential, identity: TraeIdentity, options?: {
    appId?: string;
    requestId?: string;
    profile?: TraeHeaderProfile;
    route?: TraeChatRoute | undefined;
}): Record<string, string>;
/** Backwards-compatible alias; the headers are no longer CN-specific. */
export declare const buildTraeCnHeaders: typeof buildTraeHeaders;
export declare function traeEndpoint(baseUrl: string, path: string): string;
