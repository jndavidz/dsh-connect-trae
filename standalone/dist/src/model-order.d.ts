/**
 * Order, group and search the model catalog (issue #52, P0).
 *
 * WHY THIS FILE EXISTS. Before it, the card rendered the catalog in the order
 * the merge happened to produce, and that order was not stable: the Remote
 * directory is grouped by function and `src/solo-remote.ts` documents that
 * "group order varies between calls", so two refreshes of the same account could
 * list the same 46 models in two different orders. The reporter's complaint
 * ("the list is a mess of historical models") had two halves, and P1 took the
 * first one away — twelve configs no chat function offers any more are retired
 * at discovery. This half is the ORDER: a row now lands in the group named by
 * the function it will actually be called through, groups follow the region's
 * own channel priority, and rows inside a group are sorted by display name.
 *
 * WHAT THIS IS NOT. It does not claim to reproduce the vendor's ranking. Trae's
 * own per-mode order exists (its picker is ordered), but it is not part of any
 * documented field we read, and the ONE ordering signal we did measure at group
 * level turned out to be unstable. Alphabetical inside a group is predictable
 * and re-derivable; a "smart" order we cannot verify would just be the same
 * guess with more code. Because the sort is total (channel, name, then id), the
 * output is a pure function of the SET of rows — never of their arrival order.
 *
 * PURE ON PURPOSE: the card bundle imports this module directly (see
 * `src/client/TraeUsageCard.tsx`), so it may not reach for `fetch`, `node:` or
 * anything in `solo.ts` — which is exactly why the channel priority lives HERE
 * and `solo.ts` re-exports it. Two copies of that list would eventually
 * disagree, and the disagreement would be invisible: the wire would ask channels
 * in one order while the card drew them in another.
 *
 * IT ALSO OWNS THE VIEW SCOPE (`scopeTraeModels`), the last piece of issue #52:
 * which rows a "normal chat" view shows and which are specialist-channel rows a
 * user has to widen to. Scoping lives here, next to the grouping, because both
 * answer the same question — "where will this turn actually go" — and a view
 * that disagreed with the group headers would be lying in the one place a user
 * goes to debug a `4001`.
 */
import type { TraeRegion } from './region.ts';
/**
 * Wire name of the default SOLO chat function.
 *
 * Lives here rather than in `solo.ts` so this module stays importable from the
 * client; `solo.ts` re-exports it, so there is still exactly one definition.
 */
export declare const TRAE_SOLO_FUNCTION = "solo_work_lite";
/**
 * The chat functions of one region, in PRIORITY order.
 *
 * The card draws groups in this order. Legacy wire discovery has its own list
 * in `solo.ts`: CN agent-v3 adds `solo_agent` for display without making it a
 * callable `llm_utils_chat` function for enterprise/international.
 */
export declare const TRAE_CHANNEL_PRIORITY: Readonly<Record<TraeRegion, readonly string[]>>;
/** The subset of a catalog row this module needs. */
export interface TraeOrderableModel {
    id: string;
    name: string;
    /** The directory function the row will be called through; absent = default. */
    wireFunction?: string;
    /** The `config_name` to actually send; absent means `id` is the wire id. */
    wireConfigName?: string;
}
/**
 * The catalog in display order: channel priority first, then name.
 *
 * Total and stable — ties fall through to `id`, so two rows with the same name
 * in the same channel still get one fixed order rather than the order they
 * arrived in.
 */
export declare function orderTraeModels<T extends TraeOrderableModel>(rows: readonly T[], region?: TraeRegion): T[];
/** One rendered group: the channel and the rows attributed to it. */
export interface TraeModelGroup<T> {
    /** `undefined` for rows whose call function is unknown (they use the default). */
    channel: string | undefined;
    rows: T[];
}
/**
 * Split rows into channel groups, in display order.
 *
 * Ordering is re-applied here rather than trusted from the caller: a group list
 * built from an unsorted input would put the groups in arrival order, which is
 * the exact instability this module exists to remove.
 */
export declare function groupTraeModels<T extends TraeOrderableModel>(rows: readonly T[], region?: TraeRegion): TraeModelGroup<T>[];
/**
 * Does one row match a search query?
 *
 * Matches the display name, the display id and the WIRE config name — the last
 * one because a user debugging a `4001 config_name rejected` arrives with the
 * upstream name in hand, and the two differ exactly on the rows that carry a
 * suffix (`DeepSeek-V4-Flash` vs `DeepSeek-V4-Flash-Official`).
 */
export declare function traeModelMatchesQuery(model: TraeOrderableModel, query: string): boolean;
/** Filter by {@link traeModelMatchesQuery}, preserving order. */
export declare function filterTraeModels<T extends TraeOrderableModel>(rows: readonly T[], query: string): T[];
/**
 * The channels a NORMAL Trae chat session actually runs on: the `solo_work_*`
 * family, i.e. the panel's own chat modes.
 *
 * Deliberately not "every channel we can call". After issue #52 P1 the catalog
 * is 34 rows and 10 of them are reachable only through a SPECIALIST channel:
 * `solo_coder` (7: `Doubao-Seed-2.0-Code`, `glm-5.1`, `glm-5v-turbo`,
 * `kimi-k2.5`, `minimax-m2.7`, `qwen-3.5`, `qwen-3.6-plus`), `chat_v3` (2:
 * `kimi-k2.8-preview`, `qwen3.8-flash`) and `solo_agent_remote` (1:
 * `Doubao-Seed-Code`). Measured 2026-10-23 on a live CN account. Those rows work
 * — that is why P1 kept them — but they are not what Trae's main chat offers,
 * and mixing them into the default view is exactly the "a code model answering a
 * solo request" shape issue #52 asked about.
 */
export declare const TRAE_COMMON_FUNCTIONS: Readonly<Record<TraeRegion, readonly string[]>>;
/**
 * The function a request for this row will NAME.
 *
 * A row with no `wireFunction` is not "unknown to the wire": the bridge sends
 * the region default (`TRAE_SOLO_FUNCTION`), so for every question about where
 * the turn goes, the default is the answer. The distinction still matters for
 * DISPLAY (`groupTraeModels` keeps these in their own group, because their
 * provenance — which directory group advertised them — really is unknown), but
 * not for scope: a `solo_work_lite` turn is a normal chat turn either way.
 */
export declare function traeModelCallChannel(model: TraeOrderableModel): string;
/** Which slice of the catalog a view asks for. */
export type TraeModelView = 
/** Rows a normal chat turn can reach: {@link TRAE_COMMON_FUNCTIONS}. */
'common'
/** Every callable row, specialist channels included. */
 | 'all';
/**
 * Does this row belong to the view?
 *
 * Judged on {@link traeModelCallChannel}, never on `wireFunction` directly:
 * otherwise the one row without a function (`doubao_1_8`, measured 2026-10-23)
 * would fall OUT of the common view while being called through exactly the
 * common channel it belongs to.
 */
export declare function traeModelInView(model: TraeOrderableModel, view: TraeModelView, region?: TraeRegion): boolean;
/** Keep the rows a view asks for, preserving order. */
export declare function scopeTraeModels<T extends TraeOrderableModel>(rows: readonly T[], view: TraeModelView, region?: TraeRegion): T[];
