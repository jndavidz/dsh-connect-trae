import type { TraeCredential } from './credential.ts';
import type { TraeIdentity } from './identity.ts';
import { TRAE_SOLO_FUNCTION } from './model-order.ts';
import { type TraeActivityDiscount } from './promo.ts';
import { type TraeRegion } from './region.ts';
import { type TraeReasoningCapability } from './reasoning.ts';
import type { TraeChatResult, TraeSessionUsage } from './upstream.ts';
/**
 * Wire name of the default SOLO chat function.
 *
 * DEFINED in `model-order.ts` and re-exported here: that module is pure, so the
 * plugin card can import it to draw channel groups in the same order the wire
 * asks them. Keeping a second copy of these names in `solo.ts` would let the
 * display and the wire drift apart silently.
 */
export { TRAE_SOLO_FUNCTION };
/**
 * `llm_utils_chat` functions to union per region, in priority order.
 *
 * Trae spreads its callable roster across several SOLO-mode functions, and a
 * model is only usable through the one that lists it: `glm-5.3` is absent from
 * `solo_work_lite` but present in `solo_work_remote` (verified 2026-09-15 —
 * calling it through the former answers `4001 param is invalid`, through the
 * latter streams normally). Rather than betting on a single function, the
 * directory unions them; the first function to provide a config wins, so the
 * order below decides which wire name AND which function a model is called with.
 *
 * THIS LIST IS NOT "directory functions" — it is the set of functions
 * `llm_utils_chat` actually accepts, because ownership here is what the chat
 * call replays. `solo_agent` is deliberately ABSENT (measured 2026-10-01 on a
 * live SG credential, issue #19): it is a Remote-agent roster function, not a
 * chat function. Every model sent with `function: "solo_agent"` — `gpt-5.4`,
 * `gpt-5.6-sol`, `gpt-6-astra`, `glm-5.2`, `kimi-k2.7-code` — answered
 * `event:error {"code":4011}`, while the same model with the same body answered
 * normally under `solo_work_remote` / `solo_work_lite` / `solo_agent_remote`.
 * Issue #33 corrected the reading of that code: `4011` is Trae's rate limit on
 * the route that was asked (its own text says so, and issue #33's reporter hit
 * it on the CORRECT function), and the "this route does not serve that model"
 * condition is `4001` — measured on all 22 functions of a live CN credential.
 * The conclusion for this list is unchanged either way: a route that refuses
 * chat is not a chat route, so `solo_agent` stays out.
 *
 * Note `get_detail_param` DOES answer `solo_agent` with a 43-entry list, so
 * asking it looks helpful while making 8 of the 10 exposed ai-region models
 * uncallable: it won precedence and stamped its own name onto configs it
 * cannot serve. `solo_agent_remote` is the chat-callable half of that roster
 * (it answers `minimax-m3`, `gemini-3.1-pro`, … that no `solo_work_*` lists)
 * and therefore takes the last slot — after the two IDE functions that serve
 * their shared configs without the Remote plan gate.
 *
 * `chat_v3` is the widest chat roster of all (measured 2026-10-01 on live
 * credentials, issue #19 follow-up): its `get_detail_param` answers 40
 * config_names on `ai` — more than any other function except `solo_agent` (43,
 * which cannot serve chat). It lists models NO other chat function names, and
 * it is joined LAST so it only fills gaps: a config two functions list keeps
 * the earlier function, so no precedence is disturbed. The ai models it unlocks
 * were each verified callable end-to-end through the plugin's own
 * `prepareSoloBody` envelope:
 *
 *   ai (+6): kimi-k2.7-code, deepseek-v4-flash-0731, deepseek-v3.2,
 *            gemini-3-flash-premium, gemini_2.5_flash_premium, Dola-Seed-2.0-Code
 *
 * CN joins `chat_v3` and `solo_coder` too (2026-10-02). Both are callable there
 * — verified per model through `prepareSoloBody`, calling each model under a
 * function whose roster names it: `glm-5` / `glm-5.1` / `qwen-3.5` and
 * `deepseek-v4-pro` / `deepseek-v4-flash` under `solo_coder`, and
 * `doubao-seed-2.0-code` under `solo_coder` / `solo_work_remote` /
 * `solo_work_lite`. An earlier note here claimed those three answered `4001`
 * "under every function" — that was a measurement error, not an upstream
 * refusal: the probe had called them by display id while the chat endpoint needs
 * the config_name its owning function returned.
 *
 * This also corrects an older note that `Doubao-Seed-Code` "has no config_name
 * and must stay hidden" (docs/MODEL_MANAGEMENT_DESIGN.md): it does have one,
 * under `chat_v3`.
 *
 * A model in NO chat function's roster is still left to the merge: it ships
 * with no wire target and its call fails with a readable upstream message
 * rather than being hidden (see mergeTraeModelSources).
 *
 * The legacy discovery list is deliberately separate from the display priority
 * in {@link TRAE_CHANNEL_PRIORITY}: CN agent-v3 adds `solo_agent` for display,
 * while enterprise/international legacy discovery must keep the original five
 * (CN) / four (AI) `llm_utils_chat` functions.
 */
export declare const TRAE_DIRECTORY_FUNCTIONS: Readonly<Record<TraeRegion, readonly string[]>>;
export declare const TRAE_SOLO_CHAT_PATH = "/api/agent/v3/llm_utils_chat";
export declare const TRAE_SOLO_MODELS_PATH = "/api/ide/v1/get_detail_param";
/** Official main-chat roster used by the CN agent-v3 transport. */
export declare const TRAE_AGENT_V3_DIRECTORY_FUNCTIONS: readonly ["solo_agent"];
/**
 * Trae's commercial billing record for one SOLO request (issue #136).
 *
 * The SSE `token_usage` event is known to report `cache_read_input_tokens: 0`
 * while this record carries the real `extra_info.cache_read_token`. Only the
 * CN consumer route has been verified, so the lookup below stays off for the
 * enterprise and international routes.
 */
export declare const TRAE_SESSION_USAGE_PATH = "/api/v1/commercial/get_session_usage";
export declare function prepareSoloBody(source: string, defaultModel?: string, functionName?: string): string;
export interface TraeSoloModel {
    id: string;
    name: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: TraeReasoningCapability;
    /** Effective (post-discount) credit multiplier, as the Trae IDE shows it. */
    creditMultiplier?: number;
    /**
     * The row's `activity_discount` rule, read from `display_contact_config`.
     * Display data only: src/promo.ts decides at paint time whether a badge shows.
     */
    activityDiscount?: TraeActivityDiscount;
    /** The directory function that listed this config (replayed when calling it). */
    function?: string;
    /**
     * Upstream's `usage` for this config — `chat_completion` for a model,
     * `custom_model` for the account's own custom model, and one value per
     * built-in tool config. Absent means upstream did not say.
     *
     * The merge layer needs it to tell a MODEL from a TOOL (issue #46).
     */
    usage?: string;
    /**
     * Upstream's `config_source` — 1 for a Trae preset, 3 for the account's own
     * custom model. Absent means upstream did not say.
     */
    configSource?: number;
}
export interface TraeSoloClientOptions {
    credential(): Promise<TraeCredential>;
    /**
     * Device identity for the request. Receives the resolved credential so a
     * browser-signed-in account (which carries its own device) can be served
     * without a desktop installation.
     */
    identity(credential?: TraeCredential): Promise<TraeIdentity>;
    baseUrl?: string;
    /**
     * Which chat gateway this client is pinned to. Omitted = `solo`, the consumer
     * pool. `enterprise` targets the tenant-billed `console.enterprise` gateway
     * and stamps the per-call `session_id` it requires (see
     * {@link TRAE_ENTERPRISE_HOST}).
     *
     * Pinned per CLIENT, never chosen per call: a turn must not be able to drift
     * from the pool the user picked, so the route is fixed when the provider is
     * built and every request that client makes stays on it.
     */
    route?: TraeChatRoute;
    fetchImpl?: typeof fetch;
    log?: (message: string, detail?: unknown) => void;
    /** `exec_tools` result-envelope variant (`full` / `no-nested` / `minimal` / `off`); defaults to `TRAE_DESKTOP_EXEC_ENVELOPE`, then `full`. */
    execEnvelope?: string;
    /** Desktop tool compatibility switch (default on); `false` or `TRAE_DESKTOP_TOOL_COMPAT=off` restores the legacy behaviour. */
    toolCompat?: boolean;
    /** Mixed discovery-round closure switch (default on); `false` or `TRAE_MIXED_DISCOVERY=off` restores immediate delivery (issue #169 risk). */
    mixedDiscovery?: boolean;
    /** Empty tool-call turn guard/retry switch (default on); `false` or `TRAE_EMPTY_TOOL_CALL_GUARD=off` disables detection and retry. */
    emptyToolCallGuard?: boolean;
    /**
     * CN consumer panels use the official agent-v3 `create_agent_task` transport
     * for chat and its `solo_agent` model roster. Current-turn images are rejected
     * explicitly until the agent-v3 upload pipeline exists; the legacy
     * `llm_utils_chat` path remains for non-CN/enterprise routes.
     */
    agentV3?: boolean;
    /**
     * Standalone/adaptation hook: override the `get_detail_param` functions the
     * directory asks (defaults to the upstream per-route list). The NAS desktop
     * gateway profiles the desktop selector's `solo_agent_remote` roster.
     */
    directoryFunctions?: readonly string[];
}
/** Which chat pool a client is pinned to. */
export type TraeChatRoute = 'solo' | 'enterprise';
/**
 * Thrown by {@link TraeSoloUpstreamClient.fetchModels} when every requested
 * directory function answered HTTP 200 but with an EMPTY `config_info_list`
 * (no rows at all), so the aggregate roster is empty. This is issue #39's root
 * signal: the upstream has published NO SOLO function config for this account /
 * route. It is a server-side, usually transient gap — the reporter's roster
 * returned empty and later self-resolved with rows per function — NOT a local
 * credential, plugin or account fault, and not something to re-login for. The
 * caller can catch this type to tell "the upstream published no config" apart
 * from "all directory functions errored" (which surfaces as a generic failure).
 */
export declare class TraeEmptySoloDirectory extends Error {
    name: string;
    constructor();
}
export declare class TraeSoloUpstreamClient {
    private readonly options;
    private readonly fetchImpl;
    constructor(options: TraeSoloClientOptions);
    /**
     * Read the callable roster for this credential's region.
     *
     * Every function in {@link TRAE_DIRECTORY_FUNCTIONS} is asked, in order, and
     * their answers are unioned: the first function to list a `config_name` owns
     * it. Trae splits its roster across SOLO modes, and a model is only callable
     * through the function that lists it (glm-5.3 exists solely under
     * `solo_work_remote` on the CN gateway). Asking one function therefore
     * silently hides models that the other one serves. The remote directory
     * remains the merge skeleton, so agent-internal entries (search_agent_*,
     * paygo variants) never surface even though they appear here.
     */
    fetchModels(signal?: AbortSignal): Promise<TraeSoloModel[]>;
    /** Merge one function's config list into the shared catalogue (first wins). */
    private collectModels;
    chatStream(bodyJson: string, signal?: AbortSignal, functionName?: string): Promise<TraeChatResult>;
    /**
     * Read the billing-side cache counters for one completed request (issue #136).
     *
     * Measured on a CN consumer credential (synthetic numbers shown): SSE
     * `token_usage` reported `cache_read_input_tokens: 0` for a 5,120-token
     * prompt, while the same `session_id` in this endpoint reported
     * `cache_read_token: 4096`. The
     * caller must match `input_token` / `output_token` against the SSE usage
     * before trusting the cache number; this method only returns the raw record
     * when its shape is valid. Any failure returns `undefined` so the chat
     * stream keeps its original usage.
     *
     * Only the CN consumer route is supported: the enterprise gateway and the
     * international pay/chat hosts have not been verified for this endpoint.
     */
    sessionUsage(sessionId: string, signal?: AbortSignal): Promise<TraeSessionUsage | undefined>;
    /** Chat gateway for this client's pinned route. */
    private chatBaseOf;
}
