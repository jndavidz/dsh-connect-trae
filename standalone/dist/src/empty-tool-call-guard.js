import { SseDecoder } from "./sse.js";
/**
 * Error code returned when an upstream turn ends with a tool-call finish
 * reason but no tool calls, even after the single allowed retry.
 */
export const EMPTY_TOOL_CALLS_AFTER_RETRY = 'EMPTY_TOOL_CALLS_AFTER_RETRY';
/**
 * Error event code used when the empty tool-call defect is only discovered
 * after visible output has already been released to the client (so the turn
 * can no longer be retried without duplicating streamed output).
 */
export const EMPTY_TOOL_CALLS_STREAMED = 'EMPTY_TOOL_CALLS';
/**
 * Whether a finish reason promises tool calls. Include the common upstream
 * aliases (`tool_use`, `function_call`, `tool_call`) in addition to OpenAI's
 * `tool_calls`.
 */
export function isToolCallFinishReason(value) {
    const reason = String(value ?? '').trim().toLowerCase();
    return reason === 'tool_calls' || reason === 'tool_call' || reason === 'tool_use' || reason === 'function_call';
}
function guardEventMessage(detail) {
    const head = `Trae returned finish_reason=${detail.finishReason} with no tool_calls`;
    if (detail.branch === 'discard_retry')
        return `${head}; retrying the same request once`;
    if (detail.branch === 'retry_exhausted')
        return `${head} again after one retry`;
    if (detail.branch === 'streamed_error')
        return `${head} after output was already streamed`;
    return `${head} and the single retry failed${detail.failure ? ` (${detail.failure})` : ''}`;
}
function makeGuardReporter(options) {
    return (detail) => {
        try {
            options.log?.(guardEventMessage(detail), {
                event: 'empty_tool_call_guard',
                route: options.route,
                ...detail,
            });
        }
        catch {
            /* 日志异常绝不能影响响应/重试流程 */
        }
    };
}
function jsonObjectOf(data) {
    try {
        const parsed = JSON.parse(data);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
            return undefined;
        return parsed;
    }
    catch {
        return undefined;
    }
}
function classifySseEvent(event, state) {
    const name = event.event ?? '';
    if (name === 'error') {
        const record = jsonObjectOf(event.data);
        const extraRaw = record?.['extra'];
        const extra = typeof extraRaw === 'object' && extraRaw !== null && !Array.isArray(extraRaw)
            ? extraRaw
            : undefined;
        // agent-v3's translator reports a no-content terminal as an incomplete
        // error instead of `done`. Recognize the tool-call shaped one as the same
        // empty tool-call defect so the shared guard covers the v3 fallback path.
        if (extra?.['agentV3Incomplete'] === true && isToolCallFinishReason(extra['finish_reason']) && !state.sawToolCall) {
            return { kind: 'empty', finishReason: String(extra['finish_reason']) };
        }
        return { kind: 'release' };
    }
    if (name === 'done' || name === 'turn_completion' || name === 'chat_done') {
        const record = jsonObjectOf(event.data);
        const rawReason = record?.['finish_reason'] ?? record?.['stop_reason'];
        const reason = typeof rawReason === 'string' && rawReason !== ''
            ? rawReason
            : event.data === '[DONE]' ? 'stop' : '';
        if (isToolCallFinishReason(reason) && !state.sawToolCall) {
            return { kind: 'empty', finishReason: reason };
        }
        return { kind: 'release' };
    }
    if (name === '' && event.data === '[DONE]')
        return { kind: 'release' };
    if (name === 'tool_call') {
        if (jsonObjectOf(event.data) !== undefined) {
            state.sawToolCall = true;
            return { kind: 'release' };
        }
        return { kind: 'continue' };
    }
    if (name === 'output' || name === 'message' || name === 'thought') {
        const record = jsonObjectOf(event.data);
        if (record === undefined)
            return { kind: 'continue' };
        const toolCalls = record['tool_calls'];
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
            state.sawToolCall = true;
            return { kind: 'release' };
        }
        for (const key of ['response', 'content', 'message', 'thought']) {
            const value = record[key];
            if (typeof value === 'string' && value !== '') {
                return { kind: 'release' };
            }
        }
        return { kind: 'continue' };
    }
    return { kind: 'continue' };
}
function isAborted(signal) {
    return signal?.aborted === true;
}
function encodeSseEvent(event) {
    const lines = [];
    if (event.event !== undefined && event.event !== '')
        lines.push(`event: ${event.event}`);
    for (const line of event.data.split('\n'))
        lines.push(`data: ${line}`);
    return `${lines.join('\n')}\n\n`;
}
function erroredResponseLike(response, error) {
    const stream = new ReadableStream({
        start(controller) {
            controller.error(error);
        },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}
function isUsageEvent(event) {
    const name = event.event ?? '';
    return name === 'token_usage' || name === 'v5_usage_meta';
}
function isTerminalEvent(event) {
    const name = event.event ?? '';
    return name === 'done' || name === 'turn_completion' || name === 'chat_done' || (name === '' && event.data === '[DONE]');
}
/**
 * Build a replay stream once the prefix looks safe to forward. It still
 * watches the rest for a terminal `tool_calls` without any tool call: if one
 * appears after visible output has already gone out, replace the terminal with
 * an explicit error event instead of letting the client mistake it for a
 * normal empty finish. Usage frames are held until the terminal is known so an
 * error/anomaly turn never forwards usage for a turn it did not complete.
 */
function guardedResponse(source, heldEvents, pendingEvents, reader, decoder, sse, state, report, attempt) {
    const encoder = new TextEncoder();
    let cancelled = false;
    let reportedEmpty = false;
    const stream = new ReadableStream({
        async start(controller) {
            const pendingUsage = [];
            let dropUsage = false;
            const emit = (event) => {
                controller.enqueue(encoder.encode(encodeSseEvent(event)));
            };
            const flushPendingUsage = () => {
                for (const event of pendingUsage.splice(0))
                    emit(event);
            };
            const dropPendingUsage = () => {
                pendingUsage.length = 0;
                dropUsage = true;
            };
            const emitEmptyAfterOutput = (reason) => {
                if (!reportedEmpty) {
                    reportedEmpty = true;
                    report({
                        branch: 'streamed_error',
                        finishReason: reason,
                        visibleOutput: true,
                        errorCode: EMPTY_TOOL_CALLS_STREAMED,
                        upstreamStatus: source.status,
                        attempt,
                    });
                }
                dropPendingUsage();
                emit({
                    event: 'error',
                    data: JSON.stringify({
                        code: EMPTY_TOOL_CALLS_STREAMED,
                        message: `Trae returned finish_reason=${reason} with no tool_calls after output was already streamed`,
                        extra: { finish_reason: reason },
                    }),
                });
            };
            const transmit = async (event) => {
                const action = classifySseEvent(event, state);
                if (action.kind === 'empty') {
                    emitEmptyAfterOutput(action.finishReason);
                    return false;
                }
                if (isUsageEvent(event)) {
                    if (!dropUsage)
                        pendingUsage.push(event);
                    return true;
                }
                if ((event.event ?? '') === 'error') {
                    dropPendingUsage();
                    emit(event);
                    return true;
                }
                if (isTerminalEvent(event))
                    flushPendingUsage();
                emit(event);
                return true;
            };
            const finish = async (cancelReader) => {
                if (cancelReader)
                    await reader.cancel().catch(() => { });
                if (!dropUsage)
                    flushPendingUsage();
                if (!cancelled)
                    controller.close();
            };
            try {
                for (const event of heldEvents) {
                    if (cancelled)
                        return;
                    if (!await transmit(event)) {
                        await finish(true);
                        return;
                    }
                }
                for (const event of pendingEvents) {
                    if (cancelled)
                        return;
                    if (!await transmit(event)) {
                        await finish(true);
                        return;
                    }
                }
                while (!cancelled) {
                    const next = await reader.read();
                    if (next.done) {
                        const tailText = decoder.decode();
                        const tailEvents = tailText === '' ? [] : sse.push(tailText);
                        tailEvents.push(...sse.finish());
                        for (const event of tailEvents) {
                            if (!await transmit(event)) {
                                await finish(true);
                                return;
                            }
                        }
                        await finish(false);
                        return;
                    }
                    const text = decoder.decode(next.value, { stream: true });
                    for (const event of sse.push(text)) {
                        if (!await transmit(event)) {
                            await finish(true);
                            return;
                        }
                    }
                }
            }
            catch (error) {
                if (!cancelled)
                    controller.error(error);
            }
        },
        cancel(reason) {
            cancelled = true;
            return reader.cancel(reason).catch(() => { });
        },
    });
    return new Response(stream, { status: source.status, statusText: source.statusText, headers: source.headers });
}
/**
 * Race one stream read against the caller's abort signal so an aborted
 * request is reported as CLIENT_ABORTED instead of being mistaken for a clean
 * empty stream (which would trigger an extra retry and double the wait).
 */
function readWithAbort(reader, signal) {
    if (signal === undefined) {
        return reader.read().then(result => ({ aborted: false, result }));
    }
    if (signal.aborted)
        return Promise.resolve({ aborted: true });
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => { signal.removeEventListener('abort', onAbort); };
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve({ aborted: true });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        reader.read().then((result) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve({ aborted: false, result });
        }, (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error);
        });
    });
}
/**
 * Read only until the stream produces something the client can act on (visible
 * text, a tool call, or an error) or reaches its terminal event. Reasoning-only
 * prefixes and internal `v5_session` events are held in memory: that is what
 * lets a discarded empty tool-call turn avoid advancing the gateway's session
 * state. Normal answers release as soon as visible text or a tool call arrives,
 * so streaming is preserved.
 */
async function inspectResponse(response, signal, report, attempt) {
    if (isAborted(signal)) {
        await response.body?.cancel().catch(() => { });
        return { kind: 'aborted' };
    }
    const body = response.body;
    if (body === null)
        return { kind: 'normal', response };
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    const state = { sawToolCall: false };
    const heldEvents = [];
    const inspectEvents = (events) => {
        for (let index = 0; index < events.length; index += 1) {
            const event = events[index];
            if (event === undefined)
                continue;
            const action = classifySseEvent(event, state);
            if (action.kind === 'empty') {
                return { kind: 'empty', finishReason: action.finishReason };
            }
            heldEvents.push(event);
            if (action.kind === 'release') {
                const pending = events.slice(index + 1);
                return {
                    kind: 'normal',
                    response: guardedResponse(response, heldEvents, pending, reader, decoder, sse, state, report, attempt),
                };
            }
        }
        return undefined;
    };
    try {
        while (true) {
            const outcome = await readWithAbort(reader, signal);
            if (outcome.aborted || isAborted(signal)) {
                await reader.cancel().catch(() => { });
                return { kind: 'aborted' };
            }
            const next = outcome.result;
            if (next.done) {
                const tailText = decoder.decode();
                const tailEvents = tailText === '' ? [] : sse.push(tailText);
                tailEvents.push(...sse.finish());
                const inspected = inspectEvents(tailEvents);
                if (isAborted(signal)) {
                    if (inspected?.kind === 'normal')
                        await inspected.response.body?.cancel().catch(() => { });
                    await reader.cancel().catch(() => { });
                    return { kind: 'aborted' };
                }
                if (inspected !== undefined) {
                    if (inspected.kind === 'empty')
                        await reader.cancel().catch(() => { });
                    return inspected;
                }
                return {
                    kind: 'normal',
                    response: guardedResponse(response, heldEvents, [], reader, decoder, sse, state, report, attempt),
                };
            }
            const text = decoder.decode(next.value, { stream: true });
            const inspected = inspectEvents(sse.push(text));
            if (isAborted(signal)) {
                if (inspected?.kind === 'normal')
                    await inspected.response.body?.cancel().catch(() => { });
                await reader.cancel().catch(() => { });
                return { kind: 'aborted' };
            }
            if (inspected !== undefined) {
                if (inspected.kind === 'empty')
                    await reader.cancel().catch(() => { });
                return inspected;
            }
        }
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        if (isAborted(signal))
            return { kind: 'aborted' };
        return { kind: 'normal', response: erroredResponseLike(response, error) };
    }
}
function abortedResult() {
    return { ok: false, status: 499, kind: 'client', code: 'CLIENT_ABORTED', message: 'request aborted' };
}
function emptyAfterRetry(finishReason) {
    return {
        ok: false,
        status: 502,
        kind: 'server',
        code: EMPTY_TOOL_CALLS_AFTER_RETRY,
        message: `Trae returned finish_reason=${finishReason} with no tool_calls after one retry (EMPTY_TOOL_CALLS_AFTER_RETRY)`,
    };
}
/**
 * Guard an upstream turn against the empty tool-call defect: finish reason
 * promises tools, but no tool call was emitted. Retry the same request exactly
 * once; a second empty turn becomes an explicit server error. Never fabricates
 * a tool call and never forwards the discarded attempt's events (including
 * `v5_session`), so the caller's session state is not polluted.
 */
export async function guardEmptyToolCallTurn(first, options) {
    if (!first.ok || first.response.body === null)
        return first;
    const report = makeGuardReporter(options);
    const firstCheck = await inspectResponse(first.response, options.signal, report, 1);
    if (firstCheck.kind === 'aborted' || isAborted(options.signal)) {
        if (firstCheck.kind === 'normal')
            await firstCheck.response.body?.cancel().catch(() => { });
        return abortedResult();
    }
    if (firstCheck.kind === 'normal')
        return { ...first, response: firstCheck.response };
    report({
        branch: 'discard_retry',
        finishReason: firstCheck.finishReason,
        visibleOutput: false,
        upstreamStatus: first.response.status,
        attempt: 1,
    });
    let second;
    try {
        second = await options.retry();
    }
    catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        report({
            branch: 'retry_failed',
            finishReason: firstCheck.finishReason,
            visibleOutput: false,
            errorCode: EMPTY_TOOL_CALLS_AFTER_RETRY,
            attempt: 2,
            failure: 'exception',
        });
        return {
            ok: false,
            status: 502,
            kind: 'server',
            code: EMPTY_TOOL_CALLS_AFTER_RETRY,
            message: `Trae returned finish_reason=${firstCheck.finishReason} with no tool_calls and the single retry failed: ${detail}`,
        };
    }
    if (isAborted(options.signal))
        return abortedResult();
    if (second === undefined) {
        report({
            branch: 'retry_failed',
            finishReason: firstCheck.finishReason,
            visibleOutput: false,
            errorCode: EMPTY_TOOL_CALLS_AFTER_RETRY,
            attempt: 2,
            failure: 'no_response',
        });
        return {
            ok: false,
            status: 502,
            kind: 'server',
            code: EMPTY_TOOL_CALLS_AFTER_RETRY,
            message: `Trae returned finish_reason=${firstCheck.finishReason} with no tool_calls and the single retry returned no response`,
        };
    }
    if (!second.ok) {
        report({
            branch: 'retry_failed',
            finishReason: firstCheck.finishReason,
            visibleOutput: false,
            errorCode: second.code === undefined ? 'UPSTREAM_ERROR' : String(second.code),
            upstreamStatus: second.status,
            attempt: 2,
            failure: 'upstream_error',
        });
        return second;
    }
    if (second.response.body === null) {
        report({
            branch: 'retry_failed',
            finishReason: firstCheck.finishReason,
            visibleOutput: false,
            errorCode: 'EMPTY_RESPONSE_BODY',
            upstreamStatus: second.response.status,
            attempt: 2,
            failure: 'empty_body',
        });
        return second;
    }
    const secondCheck = await inspectResponse(second.response, options.signal, report, 2);
    if (secondCheck.kind === 'aborted' || isAborted(options.signal)) {
        if (secondCheck.kind === 'normal')
            await secondCheck.response.body?.cancel().catch(() => { });
        return abortedResult();
    }
    if (secondCheck.kind === 'empty') {
        report({
            branch: 'retry_exhausted',
            finishReason: secondCheck.finishReason,
            visibleOutput: false,
            errorCode: EMPTY_TOOL_CALLS_AFTER_RETRY,
            upstreamStatus: second.response.status,
            attempt: 2,
        });
        return emptyAfterRetry(secondCheck.finishReason);
    }
    return { ...second, response: secondCheck.response };
}
