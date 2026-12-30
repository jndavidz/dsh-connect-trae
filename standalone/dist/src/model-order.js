/**
 * Wire name of the default SOLO chat function.
 *
 * Lives here rather than in `solo.ts` so this module stays importable from the
 * client; `solo.ts` re-exports it, so there is still exactly one definition.
 */
export const TRAE_SOLO_FUNCTION = 'solo_work_lite';
/**
 * The chat functions of one region, in PRIORITY order.
 *
 * The card draws groups in this order. Legacy wire discovery has its own list
 * in `solo.ts`: CN agent-v3 adds `solo_agent` for display without making it a
 * callable `llm_utils_chat` function for enterprise/international.
 */
export const TRAE_CHANNEL_PRIORITY = {
    cn: ['solo_agent', 'solo_work_remote', TRAE_SOLO_FUNCTION, 'solo_agent_remote', 'chat_v3', 'solo_coder'],
    ai: ['solo_work_remote', TRAE_SOLO_FUNCTION, 'solo_agent_remote', 'chat_v3'],
};
/**
 * Rank of one channel inside the region's priority list.
 *
 * Three cases, and the order between them is deliberate:
 *
 *  - a known chat channel: its index in the priority list;
 *  - an UNKNOWN channel name (a function the region does not call through —
 *    `withChatCallableFunctions` clears those, so this is a defensive branch):
 *    after every known channel, then alphabetically among themselves;
 *  - NO channel at all (a row demoted to the default chat function): last. Such
 *    a row is the one the resolver knows least about, so it must not push a
 *    properly attributed row down the list.
 */
function channelRank(channel, priority) {
    if (channel === undefined || channel === '')
        return priority.length + 1;
    const known = priority.indexOf(channel);
    return known === -1 ? priority.length : known;
}
/**
 * Compare two display names the way a person reading a model list expects:
 * case-insensitively, with embedded numbers compared as NUMBERS, so `GLM-5.10`
 * sorts after `GLM-5.9`. Plain text comparison puts `5.10` first, which reads as
 * a bug to anyone who sees the version numbers.
 */
function compareNames(left, right) {
    const byName = left.trim().localeCompare(right.trim(), undefined, { numeric: true, sensitivity: 'base' });
    return byName !== 0 ? byName : left.localeCompare(right);
}
/**
 * The catalog in display order: channel priority first, then name.
 *
 * Total and stable — ties fall through to `id`, so two rows with the same name
 * in the same channel still get one fixed order rather than the order they
 * arrived in.
 */
export function orderTraeModels(rows, region = 'cn') {
    const priority = TRAE_CHANNEL_PRIORITY[region] ?? TRAE_CHANNEL_PRIORITY.cn;
    return [...rows].sort((left, right) => {
        const byRank = channelRank(left.wireFunction, priority) - channelRank(right.wireFunction, priority);
        if (byRank !== 0)
            return byRank;
        // Same rank but different names (the unknown-channel bucket): alpha by
        // channel, so a stray function still groups together instead of scattering.
        if (left.wireFunction !== right.wireFunction) {
            return (left.wireFunction ?? '').localeCompare(right.wireFunction ?? '');
        }
        const byName = compareNames(left.name, right.name);
        return byName !== 0 ? byName : left.id.localeCompare(right.id);
    });
}
/**
 * Split rows into channel groups, in display order.
 *
 * Ordering is re-applied here rather than trusted from the caller: a group list
 * built from an unsorted input would put the groups in arrival order, which is
 * the exact instability this module exists to remove.
 */
export function groupTraeModels(rows, region = 'cn') {
    const groups = [];
    const byChannel = new Map();
    for (const row of orderTraeModels(rows, region)) {
        const channel = row.wireFunction === '' ? undefined : row.wireFunction;
        const key = channel ?? '\u0000default';
        const existing = byChannel.get(key);
        if (existing !== undefined) {
            existing.rows.push(row);
            continue;
        }
        const group = { channel, rows: [row] };
        byChannel.set(key, group);
        groups.push(group);
    }
    return groups;
}
/**
 * Does one row match a search query?
 *
 * Matches the display name, the display id and the WIRE config name — the last
 * one because a user debugging a `4001 config_name rejected` arrives with the
 * upstream name in hand, and the two differ exactly on the rows that carry a
 * suffix (`DeepSeek-V4-Flash` vs `DeepSeek-V4-Flash-Official`).
 */
export function traeModelMatchesQuery(model, query) {
    const needle = query.trim().toLowerCase();
    if (needle === '')
        return true;
    if (model.name.toLowerCase().includes(needle))
        return true;
    if (model.id.toLowerCase().includes(needle))
        return true;
    return (model.wireConfigName ?? '').toLowerCase().includes(needle);
}
/** Filter by {@link traeModelMatchesQuery}, preserving order. */
export function filterTraeModels(rows, query) {
    if (query.trim() === '')
        return [...rows];
    return rows.filter(row => traeModelMatchesQuery(row, query));
}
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
export const TRAE_COMMON_FUNCTIONS = {
    // CN consumer chat is agent-v3 / solo_agent; enterprise still uses the legacy
    // remote/lite channels, so keep those in the common view as well.
    cn: ['solo_agent', 'solo_work_remote', TRAE_SOLO_FUNCTION],
    ai: ['solo_work_remote', TRAE_SOLO_FUNCTION],
};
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
export function traeModelCallChannel(model) {
    const channel = model.wireFunction;
    return channel === undefined || channel === '' ? TRAE_SOLO_FUNCTION : channel;
}
/**
 * Does this row belong to the view?
 *
 * Judged on {@link traeModelCallChannel}, never on `wireFunction` directly:
 * otherwise the one row without a function (`doubao_1_8`, measured 2026-10-23)
 * would fall OUT of the common view while being called through exactly the
 * common channel it belongs to.
 */
export function traeModelInView(model, view, region = 'cn') {
    if (view === 'all')
        return true;
    const common = TRAE_COMMON_FUNCTIONS[region] ?? TRAE_COMMON_FUNCTIONS.cn;
    return common.includes(traeModelCallChannel(model));
}
/** Keep the rows a view asks for, preserving order. */
export function scopeTraeModels(rows, view, region = 'cn') {
    if (view === 'all')
        return [...rows];
    return rows.filter(row => traeModelInView(row, view, region));
}
