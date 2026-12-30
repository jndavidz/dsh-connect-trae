/** Independently implemented from the field-compatibility approach in wild-work.
 * Keep explicit zero, reject invalid counters, and preserve the original usage.
 * A missing counter is not evidence that the request was billed without caching.
 */
/**
 * Normalize cache accounting into the OpenAI spelling pi-ai reads.
 *
 * @param usage - the `token_usage` payload exactly as upstream sent it. Typed
 * `unknown` rather than `Record<string, unknown>` on purpose: the caller has
 * only just parsed JSON, and a payload of `null` / an array / a scalar is a
 * shape this function must survive rather than a type the caller guarantees.
 */
export declare function normalizeUsageCache(usage: unknown): Record<string, unknown>;
