/**
 * Trae's own model promotions ("活动优惠"), parsed and judged — never invented.
 *
 * Trae publishes a discount RULE next to the model, not a badge: the same
 * `activity_discount` document arrives in two places, and this module is the
 * only thing that reads it.
 *
 *  - `features` on a Remote `/api/remote/v1/models` row (a JSON *string*);
 *  - `display_contact_config` on a `get_detail_param` wire row (also a JSON
 *    string, next to the post-discount `consumption_rate`).
 *
 * The wire roster is the richer of the two (54 rows / 8 carrying a discount
 * here vs the Remote directory's 4), so `mergeTraeModelSources` takes the wire
 * value first and falls back to the Remote one — the same precedence the credit
 * multiplier already uses.
 *
 * ## Why the verdict is taken at render time, not at parse time
 *
 * A parsed discount is a *rule*, not a fact about right now. `off_peak` carries
 * weekday + minute windows in a NAMED time zone (`time_zone`), e.g. 00:00–09:00
 * on weekdays — if we froze "闲时 5 折" into the badge while parsing, the badge
 * would still be there at noon the next day. So the parser keeps the rule whole
 * and {@link selectTraePromoBadge} answers "is this model discounted *at this
 * instant*, and by how much" when the card paints.
 *
 * ## Precedence (deliberately timid)
 *
 *  1. `data.current` — upstream's own verdict. `discount_type: "none"` means
 *     "not in a promotion right now"; anything else with a lower rate than the
 *     before-rate means the discount is live. Trusting upstream first is what
 *     keeps a cached/lagging server clock from making us argue with the vendor.
 *  2. only when `current` says "none", evaluate `off_peak.time_windows` against
 *     the local clock in the model's OWN declared zone.
 *  3. otherwise NO badge. We never infer one from `creditMultiplier < 1`: that
 *     figure is also the plain price of a cheap model, and painting a promotion
 *     on a model that simply costs little is the kind of lie this plugin avoids.
 *
 * Only `current` and `off_peak` can produce a badge. `data.member` is a
 * subscription-price comparison with no "running now" flag of its own, so it is
 * parsed (the hover line quotes it) but never decides that a badge exists.
 *
 * ## The member branch is a SECOND PATH, not a second discount
 *
 * `off_peak_member_discount_18_9` is one campaign with two entitlement paths to
 * the same price: members pay 0.06 all day, free users pay 0.06 only inside the
 * off-peak windows (measured 2026-10-23 on a live CN account: `member` and
 * `off_peak` both read `0.12 → 0.06, discount 50`). The branches are NOT
 * cumulative, so quoting `member` beside a live 0.06 as "another 5 折" would
 * claim a 0.03 that upstream never sells. The hover therefore carries the
 * member price only when it is genuinely LOWER than the rate the badge already
 * shows — {@link TraePromoBadge.memberRate} is that comparison, and it is absent
 * whenever the two paths land on the same number.
 *
 * ## What this module does NOT have
 *
 * Trae publishes no label, no colour and no hover sentence — unlike WorkBuddy's
 * `badge.label / badge.color / hover.text` (see docs/PROMO_BADGE.md).
 * The wording therefore is plugin copy keyed by {@link TraePromoKind}, and the
 * colours are plugin CSS: neither claims to be the vendor's words.
 *
 * ## Where it shows
 *
 * The international (`ai`) gateway serves subscription models with no
 * `consumption_rate` at all, hence no `activity_discount`: the same code path
 * simply finds nothing. This is data absence, not a region check.
 */
/** Which kind of promotion a badge reports. Derived from upstream's `subKey`. */
export type TraePromoKind = 'limited' | 'subsidy' | 'offPeak';
/** One price pair, as upstream published it. Rates are credits per Mtoken. */
export interface TraePromoPrice {
    /** Undiscounted rate. */
    beforeRate?: number;
    /** Discounted rate, when upstream stated one for this branch. */
    rate?: number;
    /**
     * Pay ratio in percent, straight from `discount`: 100 = full price, 50 = 五折,
     * 25 = 二五折. NOT a 0–1 multiplier — read literally, the way it is written.
     */
    discountPercent?: number;
}
/** One `off_peak` window: ISO weekdays 1(Monday)–7(Sunday), minutes 0–1440. */
export interface TraePromoWindow {
    weekdays: number[];
    /** Inclusive. */
    startMinute: number;
    /** Exclusive; 1440 is upstream's way of writing "end of day". */
    endMinute: number;
}
/** The whole `activity_discount` document, kept unflattened on purpose. */
export interface TraeActivityDiscount {
    /** Upstream's machine name for the campaign, e.g. `subsidy_member_discount`. */
    subKey?: string;
    /** Upstream's own "right now" verdict. */
    current?: TraePromoPrice & {
        discountType?: string;
    };
    /** Subscription price — hover material only, see the module note. */
    member?: TraePromoPrice;
    /** Recurring cheap hours, judged locally against each model's own zone. */
    offPeak?: TraePromoPrice & {
        timeZone?: string;
        windows: TraePromoWindow[];
    };
    /** Subsidy branch, when upstream names it separately from `current`. */
    subsidy?: TraePromoPrice;
}
/** A promotion that is live at the instant the card painted. */
export interface TraePromoBadge {
    kind: TraePromoKind;
    /** Pay ratio in percent (50 = 五折). */
    discountPercent: number;
    /** `100 - discountPercent`, for locales that phrase it as "X% off". */
    percentOff: number;
    beforeRate?: number;
    rate?: number;
    /**
     * The subscription price, ONLY when it is cheaper than {@link rate}.
     *
     * `undefined` also covers the very common case where both paths land on the
     * same figure (see the module note): there is no second discount to quote.
     */
    memberDiscountPercent?: number;
    /** The member price itself, `after_consumption_rate`, when it is cheaper. */
    memberRate?: number;
    /**
     * The cheap window that produced the badge — wall clocks in {@link timeZone},
     * "HH:MM" (an end of "24:00" is upstream's end-of-day).
     */
    fromClock?: string;
    untilClock?: string;
    timeZone?: string;
}
/** Zone used when upstream omits `off_peak.time_zone` (CN accounts). */
export declare const TRAE_PROMO_DEFAULT_TIME_ZONE = "Asia/Shanghai";
/**
 * Parse one `activity_discount` document.
 *
 * `value` may be the already-parsed object (both call sites hand us the parent
 * object) or the raw JSON string; anything without `enable: true` reads as "no
 * promotion" rather than as a rule we might later misjudge.
 */
export declare function parseTraeActivityDiscount(value: unknown): TraeActivityDiscount | undefined;
/** Wall clock in one named zone: ISO weekday (1–7) plus minutes since midnight. */
export declare function zonedClock(now: Date, timeZone: string): {
    isoWeekday: number;
    minutes: number;
} | undefined;
/**
 * Decide the one badge (if any) a model shows right now.
 *
 * `now` is injected so the verdict is testable and so the card, which re-renders
 * on its own poll, always judges against the current clock. `defaultTimeZone` is
 * the account's zone, used only when upstream omits `off_peak.time_zone`.
 */
export declare function selectTraePromoBadge(discount: TraeActivityDiscount | undefined, now: Date, defaultTimeZone?: string): TraePromoBadge | undefined;
