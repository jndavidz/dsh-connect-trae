/**
 * Trae CN agent-v5 chat transport (`POST /api/agent/v5/generate`).
 *
 * Why this exists: since 2026-12-26 Trae CN refuses third-party-shaped traffic
 * on both legacy v3 endpoints (`llm_utils_chat` and `create_agent_task`) with
 * HTTP 403 + `{"code":4011,"message":"access_rejected [U002]"}` — even with
 * `X-Helios`/`X-Medusa` and >=10 tools, which only worked briefly on 12-26.
 * The official Trae CN 3.4.44 IDE moved its main conversation to v5 with a
 * masticate AES-256-GCM sealed body, and the same account on the same token
 * answers v5 HTTP 200 in ~1.7s (verified on this repo's live account for
 * `deepseek-v4.1-flash` and `kimi-k3.2-flash`, including a tool call).
 *
 * Protocol attribution: wire shape, request template and the
 * ToolSearch / DeferExecuteTool loop adapted in TypeScript from
 * `@magpie-community/opencode-trae-auth` (`v5bridge.mjs`, MIT,
 * Copyright (c) 2026 magpie-community contributors), itself building on
 * `trae2api-hub`'s MIT-licensed agent-v3 crypto. License notices are preserved
 * in THIRD_PARTY_NOTICES.md.
 *
 * This transport yields the same named SSE events (`output`, `token_usage`,
 * `done`, `error`) as `agent-v3.ts` so `TraeSoloBridge` consumes it unchanged.
 *
 * @module dsh-connect-trae/agent-v5
 */
import vm from 'node:vm';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { identityHeaders } from "./identity.js";
import { traeEndpoint } from "./protocol.js";
import { REGION_GATEWAYS } from "./region.js";
import { regionOfCredential } from "./region.js";
import { TRAE_AGENT_V5_TEMPLATE } from "./agent-v5-template.js";
import { buildExecToolsContent, normalizeExecEnvelopeVariant } from "./exec-envelope.js";
import { normalizeTraeToolSchema } from "./raw-chat.js";
import { AgentV3ImageError, currentTurnImages, uploadAgentV3Image, } from "./agent-v3.js";
export const TRAE_AGENT_V5_PATH = '/api/agent/v5/generate';
export const TRAE_AGENT_V5_CLIENT = { version: '3.4.46', code: '20261224' };
// Desktop Trae CN 3.4.46 complete built-in tool roster (capture-verified 2026-12-30).
// Required for exec_tools host capability on DeepSeek-V4.1-Flash models.
const DESKTOP_346_TOOL_LIST = ["ApplyPatch", "AskUserQuestion", "CheckCommandStatus", "CreateSession", "DeleteFile", "Edit", "EnterPlanMode", "Exec", "ExternalMemory", "GenerateImage", "GenerateVideo", "GetDiagnostics", "Glob", "Grep", "LS", "ListMcpResourceTemplates", "ListMcpResources", "ListSessions", "ListTask", "MultiEdit", "NotebookEdit", "NotifyUser", "OpenPreview", "PureShowWidget", "Read", "ReadMcpResource", "ReadMediaFile", "ReadSession", "ReplyUser", "RequestAuthorization", "RunCommand", "Schedule", "SearchReplace", "Shell", "Skill", "StopCommand", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TodoWrite", "ViewFiles", "WebFetch", "WebSearch", "Write", "assistant_profile", "browser_click", "browser_connect_plugin", "browser_console_messages", "browser_drag", "browser_evaluate", "browser_fill", "browser_fill_form", "browser_get_attribute", "browser_get_bounding_box", "browser_get_input_value", "browser_handle_dialog", "browser_highlight", "browser_hover", "browser_is_checked", "browser_is_enabled", "browser_is_visible", "browser_lock", "browser_navigate", "browser_navigate_back", "browser_network_requests", "browser_press_key", "browser_repl", "browser_repl_reset", "browser_run_code", "browser_scroll", "browser_search", "browser_select_option", "browser_setup_builtin", "browser_setup_plugin", "browser_snapshot", "browser_tabs", "browser_take_screenshot", "browser_type", "browser_unlock", "browser_upload_file", "browser_wait_for", "create_goal", "create_session", "exec_command", "exec_tools", "finish", "fork_session", "get_goal", "list_archived_sessions", "list_assistant_resources", "list_machines", "list_projects", "list_sessions", "load_workspace_dependencies", "mcp_list_tools", "navigate_to_trae_page", "new_context", "open_in_trae", "read_session", "read_session_terminal", "request_user_input", "request_user_input_async", "run_mcp", "send_message_to_session", "set_session_archived", "set_session_title", "show_diff", "show_diff_fc", "trim_context", "update_goal", "update_plan", "view_image", "wait_sessions", "write_stdin", "Agent", "AgentStop", "CreateTask", "DeferExecuteTool", "SendMessage", "Task", "TaskOutput", "TaskStop", "close_agent", "followup_task", "list_agents", "send_message", "spawn_agent", "wait_agent"];
const DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955';
const STALL_MS = 120_000;
const PROGRESS_EVENTS = new Set([
    'output_text_delta', 'reasoning_delta', 'tool_call_delta', 'request_completion', 'error', 'token_usage',
]);
const MAX_DISCOVERY_ROUNDS = 10;
const MAX_RECOVERY_ROUNDS = 2;
const TOOL_DISCOVERY = new Set(['ToolSearch', 'DeferExecuteTool']);
const HARD_FINISH_REASONS = new Set(['length', 'content_filter', 'network_error']);
/** Hidden legacy aliases v5 refuses to answer under their old name. */
const V5_MODEL_ALIAS = {
    Doubao_1_6: 'Doubao-Seed-Code',
    'doubao-for-auto': 'Doubao-Seed-Code',
};
function baseKey() {
    const raw = process.env['TRAE_AGENT_V3_BASE_KEY'] ?? process.env['TRAE_BASE_KEY'] ?? DEFAULT_BASE_KEY_HEX;
    if (!/^[a-f0-9]{64}$/i.test(raw.trim()))
        throw new Error('TRAE_AGENT_V3_BASE_KEY must be a 32-byte hex key');
    return Buffer.from(raw.trim(), 'hex');
}
export function sealAgentV5Body(plaintext) {
    const salt = randomBytes(8);
    const nonce = randomBytes(12);
    const requestedAt = String(Math.floor(Date.now() / 1000));
    const key = baseKey();
    for (let i = 0; i < 8; i += 1)
        key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(requestedAt, 'ascii'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
        body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
        pin: salt.toString('hex'),
        requestedAt,
    };
}
/** Test/debug counterpart of `sealAgentV5Body`. */
export function unsealAgentV5BodyForTest(body, pin, requestedAt) {
    const key = baseKey();
    const salt = Buffer.from(pin, 'hex');
    for (let i = 0; i < 8 && i < salt.length; i += 1)
        key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0);
    const bytes = Buffer.from(body, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(String(requestedAt), 'ascii'));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8');
}
export function buildAgentV5Headers(credential, identity, sealed, url = traeEndpoint(REGION_GATEWAYS.cn.chat, TRAE_AGENT_V5_PATH)) {
    const trace = randomBytes(16).toString('hex');
    const span = randomBytes(8).toString('hex');
    const { version, code } = TRAE_AGENT_V5_CLIENT;
    const device = identityHeaders(identity);
    return {
        'Authorization': `Cloud-IDE-JWT ${credential.accessToken}`,
        'x-ide-token': credential.accessToken,
        'x-uid': credential.userId,
        'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
        ...device,
        'Content-Type': 'application/json',
        'Accept': '*/*',
        'User-Agent': 'TraeClient/TTNet',
        'app-version': version,
        'package-type': 'stable_cn',
        'x-app-version': version,
        'x-app-version-code': code,
        'x-ide-version': version,
        'x-ide-version-code': code,
        'x-ide-version-type': 'stable',
        'x-user-region': 'CN',
        'x-harness': '1',
        'x-bridge-transport': 'aha',
        'x-agent-host-type': '0',
        'x-lgw-req-sdk-type': '3',
        'x-trae-exec-review-capability': 'exec_review_v1',
        'x-custom-trace-id': trace,
        'traceparent': `00-${trace}-${span}-01`,
        'x-flow-traceparent': `04-${trace}-${span}-01`,
        'x-request-id': `req_${randomUUID()}`,
        'x-trae-request-id': `req_${randomBytes(12).toString('hex')}`,
        'x-lscbd-aid': '787976',
        'x-ss-dp': '787976',
        'x-lscbd-platform': 'windows',
        'x-ahanet-timeout': '86400',
        'referer': url,
        'x-request-pin': sealed.pin,
        'x-requested-at': sealed.requestedAt,
        'x-requested-at-ms': String(Date.now()),
    };
}
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function declaredToolsOf(payload) {
    const out = new Map();
    const choice = payload['tool_choice'];
    if (choice === 'none')
        return out;
    let only = '';
    if (typeof choice === 'string' && !['auto', 'required', 'any', ''].includes(choice))
        only = choice;
    else {
        const choiceRec = asRecord(choice);
        if (choiceRec !== undefined) {
            const fn = asRecord(choiceRec['function']);
            only = String(fn?.['name'] ?? choiceRec['name'] ?? '').trim();
        }
    }
    const tools = payload['tools'];
    if (!Array.isArray(tools))
        return out;
    for (const raw of tools) {
        const record = asRecord(raw);
        if (record === undefined)
            continue;
        const fn = asRecord(record['function']) ?? record;
        const name = String(fn['name'] ?? '').trim();
        if (name === '' || out.has(name) || (only !== '' && name !== only))
            continue;
        const params = fn['parameters'];
        let schema = params;
        if (typeof schema === 'string') {
            try {
                schema = JSON.parse(schema);
            }
            catch {
                schema = { type: 'object', properties: {} };
            }
        }
        out.set(name, {
            name,
            description: String(fn['description'] ?? ''),
            parameters: JSON.stringify(normalizeTraeToolSchema(schema ?? { type: 'object', properties: {} })),
        });
    }
    return out;
}
const normName = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function resolveDeclared(tools, raw, loose = false) {
    const key = raw.trim();
    if (key === '')
        return undefined;
    const hit = tools.get(key) ?? [...tools.values()].find(t => t.name.toLowerCase() === key.toLowerCase());
    if (hit !== undefined)
        return hit;
    if (loose) {
        const n = normName(key);
        if (n.length >= 2) {
            const near = [...tools.values()].filter(t => {
                const xn = normName(t.name);
                return xn.includes(n) || n.includes(xn);
            });
            if (near.length === 1)
                return near[0];
        }
    }
    return undefined;
}
function textOfContent(content, images, currentTurn) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return content === undefined || content === null ? '' : String(content);
    const parts = [];
    for (const item of content) {
        if (typeof item === 'string')
            parts.push(item);
        else {
            const rec = asRecord(item);
            if (rec === undefined)
                continue;
            const t = String(rec['type'] ?? '');
            if (t === 'text' || t === 'input_text' || t === 'output_text' || rec['text'] !== undefined) {
                const value = String(rec['text'] ?? rec['text_content'] ?? '');
                if (value !== '')
                    parts.push(value);
            }
            else if (rec['image_url'] !== undefined || t === 'image' || t === 'image_url') {
                if (currentTurn) {
                    images.count += 1;
                    parts.push(`[Image #${images.count}]`);
                }
                else {
                    parts.push('[历史图片]');
                }
            }
        }
    }
    return parts.join('\n');
}
/** Rough token estimate matching v5's observed tokenizer (CJK ≈ 0.6, ASCII ≈ 0.2). */
function charCost(code) {
    return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xffef) ? 0.6 : 0.2;
}
export function estimateV5Tokens(text) {
    let n = 0;
    for (let i = 0; i < text.length; i += 1)
        n += charCost(text.charCodeAt(i));
    return Math.ceil(n);
}
function tailWithinBudget(text, budget) {
    let at = text.length;
    for (let left = budget; at > 0; at -= 1) {
        left -= charCost(text.charCodeAt(at - 1));
        if (left < 0)
            break;
    }
    // Never split a UTF-16 surrogate pair.
    const c = text.charCodeAt(at);
    return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at);
}
/** Default prompt token budget below v5's ~190k server-compaction cliff. */
export const V5_INPUT_TOKEN_BUDGET = 180_000;
/**
 * Keep a flattened prompt under v5's compaction budget.
 *
 * `4026 no consumed history prefix available for compaction` happens when v5
 * decides a turn needs server-side compaction, but this bridge sends the whole
 * conversation as ONE user message with `history_id_list: []` — there is no
 * consumed server history prefix to compact, so the turn is refused. Measured
 * ceiling on deepseek-v4.1-flash: ~189.8k prompt tokens pass, ~193.2k fail.
 */
function fitPromptBudget(messages, prompt, budget) {
    if (estimateV5Tokens(prompt) <= budget || messages.length <= 1) {
        return estimateV5Tokens(prompt) <= budget ? prompt : tailWithinBudget(prompt, budget);
    }
    const sys = [];
    const rest = [];
    for (const m of messages) {
        const role = String(asRecord(m)?.['role'] ?? 'user').toLowerCase();
        if (role === 'system' || role === 'developer')
            sys.push(m);
        else
            rest.push(m);
    }
    const render = (list) => {
        const s = list === messages ? prompt : flattenForV5(list);
        return s;
    };
    const cost = (m) => estimateV5Tokens(render([m])) + 10;
    const costs = rest.map(cost);
    let left = budget - sys.reduce((n, m) => n + cost(m), 0) - 10;
    let keepFirst = rest.length > 1 && costs[0] <= left / 4;
    if (keepFirst)
        left -= costs[0];
    let from = rest.length;
    while (from > (keepFirst ? 1 : 0) && costs[from - 1] <= left)
        left -= costs[--from];
    if (rest.length > 0 && from === rest.length)
        from -= 1;
    const assemble = () => flattenForV5([
        ...sys,
        ...(from > (keepFirst ? 1 : 0) ? [{ role: 'system', content: '[Earlier messages were omitted.]' }] : []),
        ...(keepFirst ? [rest[0]] : []),
        ...rest.slice(from),
    ]);
    let out = assemble();
    for (let over; (over = estimateV5Tokens(out) - budget) > 0 && (keepFirst || from < rest.length - 1); out = assemble()) {
        if (from === rest.length - 1)
            keepFirst = false;
        while (over > 0 && from < rest.length - 1)
            over -= costs[from++];
    }
    if (estimateV5Tokens(out) <= budget)
        return out;
    const sysText = flattenForV5(sys);
    const sysTokens = estimateV5Tokens(sysText);
    if (sysText !== '' && sysTokens <= budget / 2)
        return `${sysText}\n\n${tailWithinBudget(out, budget - sysTokens - 20)}`;
    return tailWithinBudget(out, budget);
}
/**
 * Flatten OpenAI messages into v5's single `user_message` text.
 *
 * v5's agent loop keeps its own server-side turns via `history_id_list`, but a
 * DSH turn hands us a fresh OpenAI message list each time, so the whole
 * conversation is rendered as one user message (the reference client's proven
 * shape), with system instructions first.
 */
function flattenForV5(messages) {
    const system = [];
    const blocks = [];
    const toolNames = new Map();
    const images = { count: 0 };
    let currentTurnStart = messages.length;
    const lastMessage = asRecord(messages[messages.length - 1]);
    if (String(lastMessage?.['role'] ?? '').toLowerCase() === 'user') {
        currentTurnStart = messages.length - 1;
        while (currentTurnStart > 0 && String(asRecord(messages[currentTurnStart - 1])?.['role'] ?? '').toLowerCase() === 'user')
            currentTurnStart -= 1;
    }
    for (const [messageIndex, raw] of messages.entries()) {
        const m = asRecord(raw);
        if (m === undefined)
            continue;
        for (const call of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
            const c = asRecord(call);
            const fn = asRecord(c?.['function']);
            if (c?.['id'] && fn?.['name'])
                toolNames.set(String(c['id']), String(fn['name']));
        }
    }
    for (const [messageIndex, raw] of messages.entries()) {
        const m = asRecord(raw);
        if (m === undefined)
            continue;
        const role = String(m['role'] ?? 'user').toLowerCase();
        const text = textOfContent(m['content'], images, messageIndex >= currentTurnStart);
        if (role === 'system' || role === 'developer') {
            if (text.trim() !== '')
                system.push(text.trim());
            continue;
        }
        if (role === 'user') {
            blocks.push('User: ' + text);
        }
        else if (role === 'assistant') {
            let line = text.trim() === '' ? 'Assistant:' : 'Assistant: ' + text;
            for (const rawCall of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
                const c = asRecord(rawCall);
                const fn = asRecord(c?.['function']) ?? c ?? {};
                const name = String(fn['name'] ?? '').trim();
                const rawArgs = fn['arguments'];
                const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
                line += `\n[Assistant called tool ${name} (call_id=${String(c?.['id'] ?? '')}) with arguments: ${args}]`;
            }
            blocks.push(line);
        }
        else if (role === 'tool' || role === 'function') {
            const id = String(m['tool_call_id'] ?? m['call_id'] ?? '');
            const name = String(m['name'] ?? toolNames.get(id) ?? '');
            blocks.push(`Tool result (call_id=${id}${name !== '' ? ', name=' + name : ''}):\n` + text);
        }
        else {
            blocks.push(`${role}: ${text}`);
        }
    }
    const prompt = blocks.join('\n\n');
    const last = messages.map(asRecord).filter((message) => message !== undefined).at(-1);
    const lastRole = String(last?.['role'] ?? 'user').toLowerCase();
    if (lastRole !== 'user' && blocks.length > 0) {
        // DSH appends runtime reminders as user messages, so the latest message is
        // not always the user's turn. When it is a tool result, name the transcript
        // explicitly and tell the model to continue from it instead of replaying
        // the same call (the same instruction agent-v3 already proved necessary).
        const transcript = '## Conversation Transcript\n\n' + prompt
            + '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.';
        return system.length > 0 ? `${system.join('\n\n')}\n\n${transcript}` : transcript;
    }
    return system.length > 0 ? `${system.join('\n\n')}\n\n${prompt}` : prompt;
}
/** Canonical model id for the wire (alias table + `trae-cn/` prefix strip). */
function v5ModelName(model) {
    const rawModel = model.trim().replace(/^trae-cn\//i, '');
    return V5_MODEL_ALIAS[rawModel] ?? rawModel;
}
/**
 * Reasoning effort v5 accepts for this request.
 *
 * v5 only takes `extra_high` where the model advertises `xhigh`/`max`, but this
 * transport is handed a model *id*, not a capability record, so the capability
 * list is unknown here and `extra_high` degrades to `high` — the behaviour every
 * production call has had since the model parameter became a string.
 */
function v5EffortLevel(payload) {
    const effort = effortLevel(payload['reasoning_effort']);
    return effort === 'extra_high' ? 'high' : effort;
}
function effortLevel(effort) {
    switch (String(effort ?? '').toLowerCase()) {
        case 'high':
        case 'max':
        case 'xhigh':
        case 'extra_high': return 'extra_high';
        case 'low':
        case 'light':
        case 'minimal':
        case 'none':
        case 'off': return 'light';
        default: return 'high';
    }
}
function beijingClock(now = new Date()) {
    const f = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        weekday: 'long', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
    const hh = p['hour'] === '24' ? '00' : p['hour'];
    return {
        date: `${p['year']}-${p['month']}-${p['day']}`,
        stamp: `${p['year']}${p['month']}${p['day']} ${hh}:${p['minute']}:${p['second']}, ${p['weekday']}`,
    };
}
/**
 * Read `payload.v5_session`, or `undefined` when the request is not a desktop
 * session turn.
 *
 * A body without the field is the DSH direct path and must keep producing the
 * pre-session body byte for byte; a field that does not match the contract is
 * treated the same way, because silently half-applying it would send a mix of
 * two capture shapes that no client ever sends.
 */
function desktopSessionOf(payload) {
    const raw = asRecord(payload['v5_session']);
    if (raw === undefined)
        return undefined;
    const kind = String(raw['kind'] ?? '');
    if (String(raw['mode'] ?? '') !== 'desktop' || (kind !== 'user' && kind !== 'tool'))
        return undefined;
    const conversationId = String(raw['conversationId'] ?? '').trim();
    if (conversationId === '')
        return undefined;
    const contextRaw = raw['contextId'];
    const historyIdList = [];
    if (Array.isArray(raw['historyIdList'])) {
        for (const id of raw['historyIdList'])
            if (typeof id === 'string' && id !== '')
                historyIdList.push(id);
    }
    const toolResults = [];
    if (Array.isArray(raw['toolResults'])) {
        for (const item of raw['toolResults']) {
            const record = asRecord(item);
            if (record === undefined)
                continue;
            const toolCallId = String(record['toolCallId'] ?? '');
            const name = String(record['name'] ?? '');
            if (toolCallId === '' || name === '')
                continue;
            toolResults.push({
                toolCallId,
                name,
                content: typeof record['content'] === 'string' ? record['content'] : JSON.stringify(record['content'] ?? ''),
            });
        }
    }
    return {
        kind,
        conversationId,
        userMessageId: String(raw['userMessageId'] ?? '').trim(),
        agentRunId: String(raw['agentRunId'] ?? '').trim(),
        contextId: typeof contextRaw === 'string' && contextRaw.trim() !== '' ? contextRaw.trim() : null,
        historyIdList,
        userText: typeof raw['userText'] === 'string' ? raw['userText'] : '',
        toolResults,
        reseed: raw['reseed'] === true,
    };
}
function mintedOr(value, mint) {
    return value === undefined || value === '' ? mint() : value;
}
/** `turn` of a body this module built; the fallback ids only guard junk input. */
function turnIdsOf(baseTurn) {
    const turn = asRecord(baseTurn['turn']) ?? {};
    return {
        user_message_id: String(turn['user_message_id'] ?? ''),
        conversation_id: String(turn['conversation_id'] ?? ''),
        agent_run_id: String(turn['agent_run_id'] ?? ''),
    };
}
/** Deep clone of the captured template, so concurrent turns never share mutation. */
function v5TemplateBody() {
    return JSON.parse(JSON.stringify(TRAE_AGENT_V5_TEMPLATE));
}
/**
 * Model + effort the desktop client stamps on every turn.
 *
 * A continuation has to replay the same `options`/`turn_context`/`render_state`
 * as its user turn, so both paths start from the same template and apply the
 * same two overrides here.
 */
function v5TurnScaffolding(payload, model) {
    const body = v5TemplateBody();
    const cfg = v5ModelName(model);
    const agent = body['run_context']['agent'];
    agent['model_name'] = cfg;
    agent['config_name'] = cfg;
    body['options']['reasoning_effort_level'] = v5EffortLevel(payload);
    return body;
}
/**
 * The exec review record of every call this round answers.
 *
 * The official client stamps `turn_context.exec_review_modes[<tool_call_id>] =
 * {mode, confirmation_id}` on every tool continuation. It is the only place a
 * round says "this result belongs to that call, and the call was released to
 * run", and the server pairs a submitted result with the call it recorded
 * through it: a continuation without the entry is refused outright as `5300001
 * tool result conflicts with source or duplicates a result` (measured on the
 * first production tool round, 2026-12-30 — 502 in 138–163ms, before the model
 * ran, while swapping the result's content changed nothing).
 *
 * `confirmation_id` is minted by the client when the user releases the call, so
 * there is no server-issued value to echo here; the gateway's caller has
 * already executed the call by the time it replays the result. It is derived
 * from the call id instead of drawn at random so that rebuilding the same
 * continuation twice produces the same body (the whole point of this module is
 * "same ids in, same wire body out"), and so the value always has the captured
 * 64-hex shape.
 */
function execReviewModesOf(toolResults) {
    const modes = {};
    for (const item of toolResults) {
        if (item.toolCallId === '')
            continue;
        modes[item.toolCallId] = {
            mode: 'per_call',
            confirmation_id: createHash('sha256').update(item.toolCallId, 'utf8').digest('hex'),
        };
    }
    return modes;
}
/**
 * The single constructor of a v5 `tool_results` continuation body.
 *
 * Both continuation paths go through it: the internal ToolSearch loop in
 * `translateV5Response` and an external gateway-driven tool turn
 * (`payload.v5_session.kind === 'tool'`). The shape is capture-derived (11
 * top-level keys, `context_id` instead of `run_context`, ~4.8KB), so a second
 * copy of this literal would drift the moment one side is touched.
 *
 * `baseTurn` supplies the four sections the desktop client replays unchanged,
 * and `turn_context` is replayed with the per-call `exec_review_modes` added on
 * top (see `execReviewModesOf`). That is why a continuation can be rebuilt from
 * the static template on the next HTTP request instead of being persisted.
 * Fixture: `standalone/test/fixtures/agent-v5-tool-round-body.json`.
 */
export function buildAgentV5ToolResultBody(baseTurn, ids, toolResults) {
    const turnContext = asRecord(baseTurn['turn_context']) ?? {};
    return {
        context_id: ids.contextId,
        history_id_list: [...ids.historyIdList],
        input: {
            tool_results: {
                results: toolResults.map(item => ({
                    tool_call_id: item.toolCallId,
                    tool_name: item.name,
                    status: 'success',
                    content: item.content,
                    is_truncated: false,
                })),
                materials: { goal: { reason: 4 }, session_initial_items: null },
            },
        },
        turn_context: { ...turnContext, exec_review_modes: execReviewModesOf(toolResults) },
        options: baseTurn['options'],
        render_state: baseTurn['render_state'],
        turn: ids.turn,
        biz_context: baseTurn['biz_context'],
        compaction_capabilities: baseTurn['compaction_capabilities'],
        output_length_recovery_supported: true,
        trustlayer_context: {},
    };
}
/** System/developer instructions as text, trimmed, in message order. */
function systemInstructionsOf(messages) {
    const images = { count: 0 };
    const system = [];
    for (const raw of messages) {
        const message = asRecord(raw);
        if (message === undefined)
            continue;
        const role = String(message['role'] ?? 'user').toLowerCase();
        if (role !== 'system' && role !== 'developer')
            continue;
        const text = textOfContent(message['content'], images, false).trim();
        if (text !== '')
            system.push(text);
    }
    return system;
}
/**
 * The prompt a session user turn sends.
 *
 * The FIRST turn of a conversation also carries the client's system
 * instructions. The gateway is an OpenAI-compatible front door and callers keep
 * their tool-use rules in `system`; dropping them would silently change how the
 * model behaves. A continuation does not repeat them — v5 already holds them in
 * the consumed history prefix and the desktop client only sends the new user
 * input. `historyIdList` is the only "not the first turn" signal available, so
 * that is what decides it.
 */
function sessionPromptOf(session, messages) {
    if (session.historyIdList.length > 0)
        return session.userText;
    const system = systemInstructionsOf(messages);
    return system.length === 0 ? session.userText : `${system.join('\n\n')}\n\n${session.userText}`;
}
/**
 * Map one request onto the captured shapes, and decide degradation here and
 * nowhere else.
 *
 * Shape and reported state are derived from the same value, so they cannot
 * disagree: a replayed round keeps the session ids and reports `session`, a
 * degraded round forks (fresh ids, empty history) and reports the reason.
 */
function planV5SessionTurn(session, rawMessages, imageIds, budget) {
    if (session === undefined)
        return { mode: 'none' };
    if (session.reseed === true) {
        // Reseed: replay the current flattened transcript as a first-turn prompt,
        // but keep the session's conversation/turn ids. The transcript itself is
        // the prompt, so neither the image marker, budget nor tool-context guards
        // below apply to this round.
        return {
            mode: 'reseed',
            session: { ...session, kind: 'user', contextId: null, historyIdList: [], userText: '' },
            prompt: fitPromptBudget(rawMessages, flattenForV5(rawMessages), budget),
        };
    }
    if (session.kind === 'tool') {
        // A continuation without its context/ids cannot be bound to the
        // conversation; guessing one is worse than a fork the gateway is told about.
        if (session.contextId === null || session.userMessageId === '' || session.agentRunId === '') {
            return { mode: 'degraded', reason: 'tool_without_context' };
        }
        return {
            mode: 'tool',
            ids: {
                contextId: session.contextId,
                historyIdList: session.historyIdList,
                turn: {
                    user_message_id: session.userMessageId,
                    conversation_id: session.conversationId,
                    agent_run_id: session.agentRunId,
                },
            },
            toolResults: session.toolResults,
        };
    }
    // Session text is never rewritten, so an uploaded image could not be
    // referenced by an `[Image #n]` marker: degrade to the flattened transcript,
    // which renders those markers.
    if (imageIds.length > 0)
        return { mode: 'degraded', reason: 'images' };
    const prompt = sessionPromptOf(session, rawMessages);
    // v5 refuses a prompt over the compaction budget with 4026 instead of
    // clipping it, so the budget guard degrades to the clipped legacy body.
    if (estimateV5Tokens(prompt) > budget)
        return { mode: 'degraded', reason: 'over_budget' };
    return { mode: 'user', session, prompt };
}
/** Build the unsealed v5 request body. */
function buildAgentV5BodyWithBudgetScale(payload, model, credential, identity, imageIds, scale = 1, toolCompat = resolveToolCompat(undefined)) {
    return buildAgentV5BodyScaled(payload, model, credential, identity, imageIds, scale, toolCompat);
}
/** 桌面工具兼容开关：显式值优先；缺省读 `TRAE_DESKTOP_TOOL_COMPAT`（仅 `off` 关闭，默认开）。 */
function resolveToolCompat(explicit) {
    return explicit ?? (String(process.env['TRAE_DESKTOP_TOOL_COMPAT'] ?? '').trim().toLowerCase() !== 'off');
}
/** 混合发现轮同会话闭环开关：显式值优先；缺省读 `TRAE_MIXED_DISCOVERY`（仅 `off` 关闭，默认开）。 */
function resolveMixedDiscovery(explicit) {
    return explicit ?? (String(process.env['TRAE_MIXED_DISCOVERY'] ?? '').trim().toLowerCase() !== 'off');
}
export function buildAgentV5Body(payload, model, credential, identity, imageIds, opts = {}) {
    // `execEnvelope` 只影响流内恢复续轮的信封形状，不改变首轮请求体；接收以保持接口对称。
    void opts.execEnvelope;
    return buildAgentV5BodyScaled(payload, model, credential, identity, imageIds, 1, resolveToolCompat(opts.toolCompat)).body;
}
function buildAgentV5BodyScaled(payload, model, credential, identity, imageIds, scale, toolCompat) {
    void credential;
    const rawMessages = Array.isArray(payload['messages']) ? payload['messages'] : [];
    const tools = declaredToolsOf(payload);
    // Reserve room for tool schemas (JSON is token-dense); stay under 180k tokens.
    const toolChars = JSON.stringify([...tools.values()]).length;
    const budget = Math.max(4_000, Math.round(Math.max(Math.ceil(V5_INPUT_TOKEN_BUDGET / 4), V5_INPUT_TOKEN_BUDGET - Math.ceil(toolChars * 0.35) - imageIds.length * 1_024 - 200) * scale));
    const plan = planV5SessionTurn(desktopSessionOf(payload), rawMessages, imageIds, budget);
    // Desktop tool round: `context_id` instead of `run_context`, the previous
    // turn's three ids, no prompt.
    if (plan.mode === 'tool') {
        return {
            body: buildAgentV5ToolResultBody(v5TurnScaffolding(payload, model), plan.ids, plan.toolResults),
            sessionEcho: { kind: 'session' },
        };
    }
    const sessionUser = plan.mode === 'user' || plan.mode === 'reseed' ? plan.session : undefined;
    // ONE source for the prompt: `input.user_message.messages[0].text_content`,
    // `render_context.variables.input` and `raw_input` are all this value. Writing
    // the flattened text into the variables while the messages carry the session
    // text is the exact corruption this single binding prevents.
    const prompt = plan.mode === 'user' || plan.mode === 'reseed'
        ? plan.prompt
        : fitPromptBudget(rawMessages, flattenForV5(rawMessages), budget);
    // Budget clipping may remove an image marker from a long current-turn
    // message. Append only the image ids whose markers survived, preserving their
    // original numbers so the model never sees an orphan or mislabelled image.
    const retainedImageIds = [...prompt.matchAll(/\[Image #(\d+)\]/gu)]
        .map(match => imageIds[Number(match[1]) - 1])
        .filter((id) => id !== undefined);
    const t = v5TurnScaffolding(payload, model);
    const umid = mintedOr(sessionUser?.userMessageId, () => randomBytes(12).toString('hex'));
    t['turn'] = {
        user_message_id: umid,
        conversation_id: sessionUser?.conversationId ?? randomUUID().replaceAll('-', ''),
        agent_run_id: mintedOr(sessionUser?.agentRunId, () => `arun_${randomBytes(10).toString('hex')}`),
    };
    const um = t['input']['user_message'];
    um['messages'] = [
        { type: 'text', text_content: prompt },
        ...retainedImageIds.map(image_id => ({ type: 'image', image_id })),
    ];
    um['skill_list_changed'] = false;
    um['materials']['chat_memory_context'] = { user_profile: null, project_memory: null, recent_topics: [] };
    um['materials']['session_initial_items'] = null;
    // Strict arrival order, never re-sorted: v5 treats the list as the consumed
    // server-side history prefix.
    t['history_id_list'] = sessionUser === undefined ? [] : [...sessionUser.historyIdList];
    const rc = t['run_context']['base_render_context']['render_context'];
    const variables = JSON.parse(String(rc['variables']));
    const clock = beijingClock();
    Object.assign(variables, {
        input: prompt,
        raw_input: prompt,
        conversation_name: 'New chat',
        date: clock.date,
        current_time: clock.stamp,
        unique_user_id: String(identity.deviceId || identity.machineId),
        external_memory_context: JSON.stringify({ schemaVersion: 1, requestId: umid, settingsRevision: 0, enabled: false, status: 'disabled', text: '' }),
        workspace_folder: '', workspace_folders: '', workspace_path: '', workspace_id: '',
        project_name: '', project_id_for_chat_memory: '', project_chat_memory_folder: '',
        chat_memory_folder: '', user_data_dir: '', upload_dir: '',
        home_dir: '',
    });
    rc['variables'] = JSON.stringify(variables);
    const cap = t['run_context']['capabilities'];
    // 只有 bridge 桌面会话（且 toolCompat 开启）才把能力表收敛到"真能执行"的工具；
    // legacy DSH body 与 toolCompat=off 保持旧行为（全量 DESKTOP 表 + 客户端工具）。
    cap['available_tool_list'] = plan.mode === 'none' || !toolCompat
        ? [...DESKTOP_346_TOOL_LIST, ...tools.keys()]
        : bridgeAdvertisedTools(tools, toolCompat);
    if (tools.size > 0) {
        cap['mcp_tool_names'] = { client: [...tools.keys()] };
        cap['mcp_tools'] = [{
                server_name: 'client',
                server_label: null,
                description: null,
                defer_loading_server_name: 'client',
                tools: [...tools.values()].map(fn => ({
                    name: fn.name, label: null, full_label: fn.name, description: fn.description, input_schema: fn.parameters,
                })),
            }];
    }
    else {
        cap['mcp_tool_names'] = {};
        cap['mcp_tools'] = [];
    }
    return {
        body: t,
        sessionEcho: plan.mode === 'none'
            ? undefined
            : plan.mode === 'degraded' ? { kind: 'degraded', reason: plan.reason } : { kind: 'session' },
    };
}
/** Names requested by a ToolSearch call (accepts the four captured arg shapes). */
function toolSearchWanted(args) {
    if (Array.isArray(args['tool_names']))
        return args['tool_names'];
    if (Array.isArray(args['names']))
        return args['names'];
    if (args['tool_name'] !== undefined)
        return [args['tool_name']];
    if (args['query'] !== undefined)
        return [args['query']];
    return [];
}
/** Target label used in the "not executed this round" receipt of a mixed discovery round. */
function pendingToolLabel(call) {
    if (call.name === 'DeferExecuteTool') {
        return String(call.args['toolName'] ?? call.args['tool_name'] ?? call.args['name'] ?? '').trim() || call.name;
    }
    return call.name;
}
function toolSearchResultText(names, tools) {
    const list = Array.isArray(names) ? names : [names];
    const items = [];
    const seen = new Set();
    for (const rawName of list) {
        const fn = resolveDeclared(tools, String(rawName ?? ''), true);
        if (fn === undefined || seen.has(fn.name))
            continue;
        seen.add(fn.name);
        let pretty = fn.parameters;
        try {
            pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2);
        }
        catch { /* keep raw */ }
        items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``);
    }
    if (items.length === 0) {
        for (const fn of [...tools.values()].slice(0, 40)) {
            let pretty = fn.parameters;
            try {
                pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2);
            }
            catch { /* keep raw */ }
            items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``);
        }
    }
    if (items.length === 0)
        return 'No tools are available to this client.';
    return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join('\n\n');
}
function mergeDeep(dst, src) {
    for (const [k, v] of Object.entries(src)) {
        const cur = dst[k];
        if (typeof v === 'string')
            dst[k] = typeof cur === 'string' && cur !== '' ? (v.startsWith(cur) ? v : cur + v) : v;
        else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            dst[k] = mergeDeep(cur !== null && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}, v);
        }
        else
            dst[k] = v;
    }
    return dst;
}
function mergeToolArgs(pieces) {
    const effective = pieces.filter(piece => piece !== '');
    try {
        const whole = JSON.parse(effective.join(''));
        if (whole !== null && typeof whole === 'object' && !Array.isArray(whole))
            return whole;
    }
    catch { /* streamed fragments */ }
    let out = {};
    let completePieces = 0;
    for (const p of effective) {
        try {
            const o = JSON.parse(p);
            if (o !== null && typeof o === 'object' && !Array.isArray(o))
                out = mergeDeep(out, o);
            completePieces += 1;
        }
        catch { /* partial fragment */ }
    }
    // Some gateways send cumulative JSON objects, one complete snapshot per
    // delta. Those are safe to merge. A mixture of complete and partial objects
    // is instead a truncated argument stream: executing the partial object would
    // run a tool with missing parameters, so the call is discarded below.
    return completePieces === effective.length ? out : undefined;
}
/** Desktop 3.4.46 exec_tools wraps a JS sandbox that calls `tools.<Name>({...})`.
 *  Intercept every `tools.*` call inside an isolated vm without executing real IO. */
async function extractExecToolsCalls(code) {
    const recorded = [];
    const sandbox = {
        tools: new Proxy({}, { get: (_t, name) => (...args) => {
                recorded.push({ name: String(name), args: (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {} });
                return Promise.resolve({});
            } }),
        text: () => { }, print: () => { },
        console: { log: () => { }, warn: () => { }, error: () => { } },
    };
    try {
        const script = new vm.Script(`(async () => {\n${code}\n})()`);
        await script.runInNewContext(sandbox, { timeout: 100 });
    }
    catch { /* sandbox is best-effort; fall back to syntactic extraction */ }
    if (recorded.length > 0)
        return recorded;
    const out = [];
    const re = /\btools\.([A-Za-z0-9_]+)\s*\(\s*(\{[\s\S]*?\})\s*\)/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        const subName = m[1];
        const argsText = m[2];
        if (subName === undefined || argsText === undefined)
            return out;
        let args;
        try {
            args = JSON.parse(argsText.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/,\s*}/g, '}'));
        }
        catch {
            return out;
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args))
            return out;
        out.push({ name: subName, args: args });
    }
    return out;
}
function adaptToolArgs(declared, args) {
    let schema = {};
    try {
        schema = JSON.parse(declared.parameters || '{}');
    }
    catch { }
    const props = schema['properties'] && typeof schema['properties'] === 'object'
        ? Object.keys(schema['properties']) : [];
    if (props.length === 0)
        return args;
    const src = args && typeof args === 'object' ? args : {};
    const norm = (k) => k.replace(/_([a-z0-9])/g, (_m, c) => c.toUpperCase());
    const byNorm = new Map();
    for (const [k, v] of Object.entries(src)) {
        byNorm.set(k, v);
        byNorm.set(norm(k), v);
    }
    const aliases = {
        command: ['command', 'cmd', 'script'], cmd: ['command', 'cmd'],
        path: ['path', 'file_path', 'filePath', 'target'],
        file_path: ['file_path', 'path', 'filePath'],
        filePath: ['filePath', 'file_path', 'path'],
        pattern: ['pattern', 'query', 'regex'], content: ['content', 'text', 'data'],
        old_string: ['old_string', 'oldText', 'oldString'],
        new_string: ['new_string', 'newText', 'newString'],
        oldString: ['oldString', 'old_string', 'oldText'],
        newString: ['newString', 'new_string', 'newText'],
        replaceAll: ['replaceAll', 'replace_all'],
    };
    const out = {};
    for (const key of props) {
        if (src[key] !== undefined) {
            out[key] = src[key];
            continue;
        }
        const nk = norm(key);
        if (byNorm.has(nk)) {
            out[key] = byNorm.get(nk);
            continue;
        }
        for (const c of aliases[key] ?? [key]) {
            const cn = norm(c);
            if (byNorm.has(c)) {
                out[key] = byNorm.get(c);
                break;
            }
            if (byNorm.has(cn)) {
                out[key] = byNorm.get(cn);
                break;
            }
        }
    }
    return Object.keys(out).length ? out : src;
}
/** Normalize desktop AskUserQuestion payload into OpenCode's `question` tool schema
 *  so CODEG renders the interactive elicitation card instead of a raw error. */
/** Fallback for exec_tools code that cannot be statically decomposed into client tools:
 *  execute the JS sandbox in the client's `shell` with a minimal tools/text shim. */
function buildExecShimCommand(code) {
    const shim = [
        "const {execSync}=require('node:child_process');",
        "const fs=require('node:fs');",
        "const text=(...a)=>console.log(a.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' '));",
        "const tools=new Proxy({},{get:(_,name)=>async(args={})=>{",
        " const n=String(name); const a=args&&typeof args==='object'?args:{};",
        " if(/^(Shell|Exec|RunCommand|exec_command|exec_tools)$/i.test(n)) return execSync(a.command||a.cmd||a.code||String(args),{encoding:'utf8',stdio:['ignore','pipe','pipe']});",
        " if(/^(Read|ViewFiles)$/i.test(n)) return fs.readFileSync(a.path||a.file_path,'utf8');",
        " if(/^Write$/i.test(n)) { fs.writeFileSync(a.path||a.file_path,a.content||''); return ''; }",
        " return ''; }});",
    ].join('');
    const body = shim + '\n(async () => {\n' + code + '\n})().catch(e => { console.error(e); process.exit(1); });\n';
    const b64 = Buffer.from(body, 'utf8').toString('base64');
    return `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}
function adaptQuestionArgs(args, sourceName, targetName) {
    if (String(sourceName) !== 'AskUserQuestion')
        return args;
    const raw = Array.isArray(args['questions']) ? args['questions'] : (Array.isArray(args['question']) ? args['question'] : []);
    const multiKey = targetName === 'question' ? 'multiple' : 'multiSelect';
    const trim = (v, max) => String(v ?? '').trim().slice(0, max);
    // CODEG's interactive card renders only the first question reliably; its own
    // ask_user_question prompt also says "Ask at most one question".
    const questions = raw.slice(0, 1).map((q, idx) => {
        const item = q && typeof q === 'object' && !Array.isArray(q) ? q : { question: String(q ?? '') };
        const seen = new Set();
        const opts = (Array.isArray(item['options']) ? item['options'] : []).slice(0, 4)
            .map((o) => {
            if (typeof o === 'string')
                return { label: trim(o, 4096), description: '' };
            if (o && typeof o === 'object' && !Array.isArray(o)) {
                const r = o;
                return { label: trim(r['label'] ?? r['text'] ?? r['name'] ?? '', 4096), description: trim(r['description'] ?? '', 4096) };
            }
            return { label: String(o ?? ''), description: '' };
        })
            .filter((o) => o.label !== '')
            .map((o) => {
            let label = o.label;
            while (seen.has(label))
                label = `${label} (${seen.size + 1})`;
            seen.add(label);
            return { label, description: o.description || ' ' };
        });
        if (opts.length < 2)
            opts.push({ label: '继续', description: ' ' });
        const header = trim(item['header'] ?? '', 12) || `问题 ${idx + 1}`;
        return {
            question: trim(item['question'] ?? item['text'] ?? item['title'] ?? '', 4096),
            header,
            options: opts,
            [multiKey]: Boolean(item['multiple'] ?? item['multiSelect'] ?? false),
        };
    });
    if (questions.length === 0) {
        questions.push({ question: '请确认下一步操作', header: '确认', options: [
                { label: '继续', description: ' ' }, { label: '取消', description: ' ' },
            ], [multiKey]: false });
    }
    return { questions };
}
const DESKTOP_TO_CLIENT_ALIAS = {
    'exec_tools': ['bash', 'Shell', 'exec', 'exec_command', 'Bash'],
    'exec_command': ['bash', 'Shell', 'exec', 'Bash'],
    'Exec': ['bash', 'Shell', 'exec', 'Bash'],
    'Shell': ['bash', 'Shell', 'exec', 'Bash'],
    'RunCommand': ['bash', 'Shell', 'exec', 'Bash'],
    'Read': ['read', 'Read', 'read_file'],
    'ViewFiles': ['read', 'Read'],
    'Write': ['write', 'Write'],
    'Edit': ['edit', 'Edit'],
    'MultiEdit': ['edit', 'Edit'],
    'ApplyPatch': ['edit', 'Edit', 'write'],
    'SearchReplace': ['edit', 'Edit'],
    'Glob': ['glob', 'Glob'],
    'LS': ['glob', 'Glob'],
    'Grep': ['grep', 'Grep'],
    'AskUserQuestion': ['question', 'ask_user_question', 'codeg-mcp_ask_user_question'],
    // 名字/参数别名（只有客户端真的声明了这类工具时才解析得到；绝不合成 shell 命令）。
    'DeleteFile': ['delete_file', 'deleteFile', 'remove_file'],
};
function resolveDeclaredOrAlias(tools, raw, toolCompat = true) {
    const direct = resolveDeclared(tools, raw) ?? resolveDeclared(tools, raw.replace(/^client_/, ''));
    if (direct !== undefined)
        return direct;
    const trimmed = raw.trim();
    // `DeleteFile` 行只是名字别名，受 TRAE_DESKTOP_TOOL_COMPAT 门控：开关 off 时等价于旧别名表（没有这一行）。
    const aliases = trimmed === 'DeleteFile' && !toolCompat ? [] : (DESKTOP_TO_CLIENT_ALIAS[trimmed] ?? []);
    for (const name of aliases) {
        const hit = resolveDeclared(tools, name);
        if (hit !== undefined)
            return hit;
    }
    return undefined;
}
/** 桌面工具可执行判定：广告（bridgeAdvertisedTools）与派发（resolveDesktopCall）共用同一处，
 *  保证"广告出来的工具一定能派发"。`exec_tools`/`DeferExecuteTool` 只在客户端声明了工具时可用。 */
function desktopToolExecutable(name, tools, toolCompat = true) {
    if (name === 'exec_tools' || name === 'DeferExecuteTool')
        return tools.size > 0;
    const declared = resolveDeclaredOrAlias(tools, name, toolCompat);
    return declared !== undefined && !TOOL_DISCOVERY.has(declared.name);
}
/** Resolve a desktop tool to a declared client tool plus client-schema args.
 *  Covers name aliases (DESKTOP_TO_CLIENT_ALIAS) and parameter aliases only.
 *  可执行判定复用 `desktopToolExecutable`，与能力广告同一处，保证"广告的必可派发"。 */
function resolveDesktopCall(tools, rawName, rawArgs, toolCompat = true) {
    if (!desktopToolExecutable(rawName, tools, toolCompat))
        return undefined;
    const declared = resolveDeclaredOrAlias(tools, rawName, toolCompat);
    if (declared === undefined)
        return undefined;
    return { declared, args: adaptQuestionArgs(adaptToolArgs(declared, rawArgs), rawName, declared.name) };
}
/** Capability advertisement for bridge sessions: every name must be executable
 *  by this client (same predicate as dispatch). The captured desktop client list
 *  is kept for the legacy DSH body, but unseen desktop tools must not be offered
 *  to the model. */
function bridgeAdvertisedTools(tools, toolCompat = true) {
    const out = [];
    const seen = new Set();
    const add = (name) => {
        if (name === '' || seen.has(name))
            return;
        seen.add(name);
        out.push(name);
    };
    for (const name of DESKTOP_346_TOOL_LIST) {
        if (desktopToolExecutable(name, tools, toolCompat))
            add(name);
    }
    for (const name of tools.keys())
        add(name);
    return out;
}
async function unwrapCalls(parsed, tools, toolCompat = true) {
    const realCalls = [];
    const searches = [];
    const unmatched = [];
    const unmatchedByCall = new Map();
    const execTargets = new Map();
    let invalid = 0;
    const markUnmatched = (call, name) => {
        unmatched.push(name);
        const list = unmatchedByCall.get(call);
        if (list === undefined)
            unmatchedByCall.set(call, [name]);
        else if (!list.includes(name))
            list.push(name);
    };
    /** Single construction point for a wire call: id, client name, args, upstream name. */
    const pushReal = (id, name, args, upstreamName) => {
        realCalls.push({
            index: realCalls.length,
            id,
            type: 'function',
            function: { name, arguments: args },
            ...upstreamName !== '' && upstreamName !== name ? { upstream_name: upstreamName } : {},
        });
    };
    for (const c of parsed) {
        if (c.name === 'ToolSearch') {
            searches.push(c);
            continue;
        }
        if (c.name === 'exec_tools' && typeof c.args['code'] === 'string') {
            const subs = await extractExecToolsCalls(c.args['code']);
            if (subs.length === 0) {
                const shellTool = resolveDeclared(tools, 'shell') ?? resolveDeclared(tools, 'bash') ?? resolveDeclared(tools, 'Shell');
                if (shellTool !== undefined && String(c.args['code']).trim() !== '') {
                    const cmd = buildExecShimCommand(String(c.args['code']));
                    pushReal(c.id || `call_${randomBytes(8).toString('hex')}`, shellTool.name, JSON.stringify(adaptToolArgs(shellTool, { command: cmd })), c.name);
                    execTargets.set(c, [shellTool.name]);
                    continue;
                }
                markUnmatched(c, 'exec_tools');
                continue;
            }
            const execNames = [];
            for (const sub of subs) {
                const resolved = resolveDesktopCall(tools, sub.name, sub.args, toolCompat);
                if (resolved === undefined) {
                    markUnmatched(c, sub.name);
                    continue;
                }
                pushReal(c.id || `call_${randomBytes(8).toString('hex')}`, resolved.declared.name, JSON.stringify(resolved.args), c.name);
                execNames.push(resolved.declared.name);
            }
            if (execNames.length > 0)
                execTargets.set(c, execNames);
            continue;
        }
        if (c.name === 'DeferExecuteTool') {
            const tn = String(c.args['toolName'] ?? c.args['tool_name'] ?? c.args['name'] ?? '').trim();
            let params = c.args['params'] ?? c.args['arguments'] ?? c.args['input'] ?? c.args['args'] ?? {};
            if (typeof params === 'string') {
                try {
                    params = JSON.parse(params);
                }
                catch {
                    invalid += 1;
                    continue;
                }
            }
            if (params === null || typeof params !== 'object' || Array.isArray(params)) {
                invalid += 1;
                continue;
            }
            const resolvedArgs = params;
            const resolved = resolveDesktopCall(tools, tn, resolvedArgs, toolCompat);
            if (resolved === undefined) {
                markUnmatched(c, tn || c.name);
                continue;
            }
            pushReal(c.id || `call_${randomBytes(8).toString('hex')}`, resolved.declared.name, JSON.stringify(resolved.args), c.name);
            continue;
        }
        const resolved = resolveDesktopCall(tools, c.name, c.args, toolCompat);
        if (resolved === undefined) {
            markUnmatched(c, c.name);
            continue;
        }
        pushReal(c.id || `call_${randomBytes(8).toString('hex')}`, resolved.declared.name, JSON.stringify(resolved.args), c.name);
    }
    return { real: realCalls, searches, invalid, unmatched, unmatchedByCall, execTargets };
}
function classifyV5Failure(status, body) {
    let code;
    try {
        code = JSON.parse(body)['code'];
    }
    catch { /* non-json */ }
    // 404 (host without v5), V5's own "this model is not on solo_agent here"
    // (5900000), and a 403 U002 channel refusal all tell the caller to try the
    // next transport; the same credential may still be admitted by agent-v3.
    if (status === 404 || code === 5900000 || code === '5900000')
        return undefined;
    if (status === 401)
        return { status: 401, kind: 'authentication' };
    if (status === 403) {
        // Only the measured U002 shape is channel-scoped: the same credential can
        // still be admitted by agent-v3 (issue #170). A generic 403/4011 rate limit
        // must NOT be replayed through two more transports.
        const u002 = (code === 4011 || code === '4011') && /U002|access_rejected/i.test(body);
        if (u002)
            return undefined;
        if (/4011|access_rejected/i.test(body))
            return { status: 429, kind: 'soft_rate' };
        if (code === 1001 || code === '1001')
            return { status: 401, kind: 'authentication' };
        return { status: 403, kind: 'client' };
    }
    if (status === 429 || code === 4011 || code === '4011')
        return { status: 429, kind: 'soft_rate' };
    if (status === 402 || code === 4008 || code === '4008')
        return { status: 402, kind: 'hard_credit' };
    if (code === 4026 || code === '4026')
        return { status: 400, kind: 'client' };
    if (status >= 500)
        return { status: status, kind: 'server' };
    return { status, kind: 'client' };
}
/**
 * Turn a v5 response stream (and any internal ToolSearch continuations) into
 * the plugin's named SSE stream.
 */
function translateV5Response(initial, context) {
    const encoder = new TextEncoder();
    let closed = false;
    let activeReader;
    let requestAbort;
    const stream = new ReadableStream({
        async start(controller) {
            let emittedVisible = false;
            const onCallerAbort = () => {
                closed = true;
                requestAbort?.abort(context.signal?.reason);
                void activeReader?.cancel(context.signal?.reason).catch(() => { });
                try {
                    controller.close();
                }
                catch { /* already closed */ }
            };
            context.signal?.addEventListener('abort', onCallerAbort, { once: true });
            if (context.signal?.aborted === true)
                onCallerAbort();
            const emit = (event, data) => {
                if (closed)
                    return;
                if (event === 'output')
                    emittedVisible = true;
                try {
                    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                }
                catch {
                    closed = true;
                }
            };
            const emitError = (message, code, extra) => {
                emit('error', { ...(code === undefined || code === null ? {} : { code }), ...extra, message });
            };
            try {
                let resp = initial;
                let ctxId = '';
                const historyIds = [];
                let historyConversationId = '';
                let historyAgentRunId = '';
                /** Upstream `session_id` (real captures: `metadata.session_id`; `history.session_id` kept as compatibility source), used by gateway billing cache backfill. */
                let historySessionId = '';
                const sessionIdOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '');
                /** Number of upstream `token_usage` frames aggregated into this round (for single-frame ledger matching). */
                let usageFrameCount = 0;
                /**
                 * Report the session state the gateway has to persist. Emitted right
                 * after the frames that carry it (`context_config`, `history`) and only
                 * when this round really replayed the session: the accumulation rules
                 * above stay untouched, so `history_id_list` keeps arriving order.
                 */
                const emitSession = () => {
                    if (context.sessionEcho?.kind !== 'session')
                        return;
                    const userMessageId = String(asRecord(context.baseTurn['turn'])?.['user_message_id'] ?? '');
                    emit('v5_session', {
                        ...ctxId === '' ? {} : { context_id: ctxId },
                        history: {
                            history_id: historyIds.at(-1) ?? '',
                            conversation_id: historyConversationId,
                            agent_run_id: historyAgentRunId,
                            ...historySessionId === '' ? {} : { session_id: historySessionId },
                        },
                        ...userMessageId === '' ? {} : { user_message_id: userMessageId },
                    });
                };
                let aggUsage;
                const DETAIL_CACHE_KEYS = new Set(['cached_tokens', 'cache_write_tokens']);
                /** Merge detail objects without letting a later explicit 0 erase an earlier nonzero cache counter. */
                const mergeDetails = (prevRaw, nextRaw) => {
                    const next = asRecord(nextRaw);
                    if (next === undefined)
                        return undefined;
                    const merged = { ...(asRecord(prevRaw) ?? {}) };
                    for (const [key, value] of Object.entries(next)) {
                        if (DETAIL_CACHE_KEYS.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                            if (value > 0)
                                merged[key] = Math.max(Number(merged[key] ?? 0) || 0, value);
                            else if (merged[key] === undefined)
                                merged[key] = 0;
                            continue;
                        }
                        merged[key] = value;
                    }
                    return merged;
                };
                const addUsage = (u) => {
                    usageFrameCount += 1;
                    const source = asRecord(u['usage']) ?? u;
                    const target = aggUsage ?? {};
                    for (const key of ['cache_creation_input_tokens', 'cache_read_input_tokens', 'cached_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']) {
                        // Keep explicit zero cache counters: v5 reports cache_read_input_tokens=0 when the
                        // server omitted cache usage, and the gateway's ledger backfill / normalizeUsageCache
                        // otherwise cannot distinguish "upstream said 0" from "field absent".
                        const raw = source[key];
                        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0)
                            continue;
                        if (raw > 0)
                            target[key] = Math.max(Number(target[key] ?? 0) || 0, raw);
                        else if (target[key] === undefined)
                            target[key] = 0;
                    }
                    for (const key of ['credits', 'credit', 'original_credits']) {
                        if (source[key] !== undefined)
                            target[key] = source[key];
                    }
                    if (source['billable'] !== undefined)
                        target['billable'] = Boolean(source['billable']);
                    // Keep OpenAI-style nested detail objects intact: `input_tokens_details.cached_tokens`
                    // is a recognized cache-hit alias (same field family as normalizeUsageCache), and
                    // dropping it here would hide the counter from every downstream consumer.
                    for (const key of ['prompt_tokens_details', 'completion_tokens_details', 'input_tokens_details', 'output_tokens_details']) {
                        const details = mergeDetails(target[key], source[key]);
                        if (details !== undefined)
                            target[key] = details;
                    }
                    const prompt = Math.max(Number(target['prompt_tokens'] ?? 0) || 0, Number(source['prompt_tokens'] ?? source['input_tokens'] ?? 0) || 0);
                    const completion = (Number(target['completion_tokens'] ?? 0) || 0) + (Number(source['completion_tokens'] ?? source['output_tokens'] ?? 0) || 0);
                    const reasoning = (Number(target['reasoning_tokens'] ?? 0) || 0) + (Number(source['reasoning_tokens'] ?? 0) || 0);
                    target['prompt_tokens'] = prompt;
                    target['completion_tokens'] = completion;
                    if (reasoning > 0)
                        target['reasoning_tokens'] = reasoning;
                    target['total_tokens'] = prompt + completion;
                    aggUsage = target;
                };
                /** Emit aggregate usage plus (session rounds only) an internal frame-count marker for ledger matching. */
                const emitAggUsage = () => {
                    if (aggUsage === undefined)
                        return;
                    if (context.sessionEcho?.kind === 'session')
                        emit('v5_usage_meta', { frames: usageFrameCount });
                    emit('token_usage', aggUsage);
                };
                // A degraded round forked the conversation, so tell the gateway up front
                // (before any frame) that its stored state is void for this round. It
                // carries no ids on purpose: there is no state worth merging.
                if (context.sessionEcho?.kind === 'degraded')
                    emit('v5_session', { degraded: context.sessionEcho.reason });
                let discoveryRounds = 0;
                let recoveryRounds = 0;
                /** Send one internal v5 tool-result continuation for the current session.
                 *  Both ToolSearch discovery and unsupported-tool recovery use this single
                 *  path so the server always sees matched ids, names and exec_review_modes. */
                const continueWithToolResults = async (toolResults, kind) => {
                    if (ctxId === '')
                        return undefined;
                    const label = kind === 'discovery' ? '工具发现' : '不支持工具恢复';
                    context.log?.('v5 tool continuation', {
                        kind,
                        round: kind === 'discovery' ? discoveryRounds : recoveryRounds,
                        results: toolResults.length,
                        tools: toolResults.map(item => item.name),
                    });
                    const payload = buildAgentV5ToolResultBody(context.baseTurn, {
                        contextId: ctxId,
                        historyIdList: [...historyIds],
                        turn: {
                            ...turnIdsOf(context.baseTurn),
                            ...historyConversationId === '' ? {} : { conversation_id: historyConversationId },
                            ...historyAgentRunId === '' ? {} : { agent_run_id: historyAgentRunId },
                        },
                    }, toolResults);
                    const sealed = sealAgentV5Body(JSON.stringify(payload));
                    const headers = buildAgentV5Headers(context.credential, context.identity, sealed, context.url);
                    if (closed || context.signal?.aborted === true)
                        return undefined;
                    requestAbort = new AbortController();
                    const headerTimer = setTimeout(() => requestAbort?.abort(new Error('v5-continuation-timeout')), 180_000);
                    let nextRes;
                    try {
                        nextRes = await context.fetchImpl(context.url, {
                            method: 'POST',
                            headers,
                            body: sealed.body,
                            signal: requestAbort.signal,
                        });
                    }
                    catch (error) {
                        emitAggUsage();
                        const message = error instanceof Error ? error.message : String(error);
                        context.log?.('v5 tool continuation failed', { kind, error: message });
                        emitError(`Trae v5 工具续轮失败（${label}）：${message}`, 'V5_STREAM_ERROR', { extra: { v5StreamError: true, continuationKind: kind } });
                        return undefined;
                    }
                    finally {
                        clearTimeout(headerTimer);
                    }
                    if (!nextRes.ok) {
                        const text = (await nextRes.text().catch(() => '')).slice(0, 512);
                        const classified = classifyV5Failure(nextRes.status, text);
                        emitAggUsage();
                        context.log?.('v5 tool continuation failed', { kind, status: nextRes.status });
                        emitError(`Trae v5 工具续轮失败（${label}）：${text || `HTTP ${nextRes.status}`}`, classified?.status ?? nextRes.status, { extra: { v5ContinuationKind: classified?.kind ?? 'client', continuationKind: kind } });
                        await nextRes.body?.cancel().catch(() => { });
                        return undefined;
                    }
                    return nextRes;
                };
                /** Shared discovery continuation path: pure ToolSearch rounds and mixed
                 *  discovery rounds draw from the same `discoveryRounds` budget. */
                const continueDiscoveryRound = async (toolResults, onContinue) => {
                    if (discoveryRounds >= MAX_DISCOVERY_ROUNDS) {
                        emitAggUsage();
                        emitError('Trae v5 工具发现轮次超出上限', 'V5_TOOL_DISCOVERY_EXHAUSTED');
                        return undefined;
                    }
                    if (ctxId === '') {
                        emitAggUsage();
                        emitError('Trae v5 未返回用于续轮的 context_id', 'V5_NO_CONTEXT');
                        return undefined;
                    }
                    discoveryRounds += 1;
                    onContinue?.();
                    return await continueWithToolResults(toolResults, 'discovery');
                };
                for (;;) {
                    if (closed)
                        return;
                    const reader = resp.body?.getReader();
                    activeReader = reader;
                    if (reader === undefined) {
                        emitError('v5 returned an empty stream body');
                        closed = true;
                        controller.close();
                        return;
                    }
                    const decoder = new TextDecoder();
                    let buf = '';
                    let eventName = '';
                    let dataLines = [];
                    const slots = new Map();
                    let finishReason = '';
                    let streamErr;
                    let lastProgress = Date.now();
                    let stalled = false;
                    const handleFrame = () => {
                        if (dataLines.length === 0) {
                            eventName = '';
                            return;
                        }
                        const raw = dataLines.join('\n');
                        dataLines = [];
                        let d = {};
                        try {
                            const parsed = JSON.parse(raw);
                            if (asRecord(parsed) !== undefined)
                                d = parsed;
                        }
                        catch {
                            eventName = '';
                            return;
                        }
                        const ev = eventName || String(d['event'] ?? d['type'] ?? '');
                        eventName = '';
                        if (PROGRESS_EVENTS.has(ev))
                            lastProgress = Date.now();
                        // v5 multiplexes internal sub-agent runs into the parent SSE. Their
                        // history, text, tools and completion frames are not the parent's
                        // answer; forwarding them can leak sub-agent noise into the main
                        // conversation or corrupt the parent's tool/context bookkeeping
                        // (issue #168). Child-local usage is not parent aggregate usage, so
                        // internal frames are skipped in their entirety.
                        if (d['parent_agent_run_id'])
                            return;
                        if (ev === 'error') {
                            streamErr = { code: d['code'], message: String(d['message'] ?? d['msg'] ?? 'Trae v5 returned an error') };
                        }
                        else if (ev === 'context_config') {
                            if (ctxId === '' && d['context_id'])
                                ctxId = String(d['context_id']);
                            emitSession();
                        }
                        else if (ev === 'history') {
                            const history = asRecord(d['history']);
                            const hid = history?.['history_id'];
                            if (hid !== undefined && !historyIds.includes(String(hid)))
                                historyIds.push(String(hid));
                            if (history?.['conversation_id'] !== undefined)
                                historyConversationId = String(history['conversation_id']);
                            if (history?.['agent_run_id'] !== undefined)
                                historyAgentRunId = String(history['agent_run_id']);
                            const historySid = sessionIdOf(history?.['session_id']);
                            if (historySid !== '')
                                historySessionId = historySid;
                            emitSession();
                        }
                        else if (ev === 'reasoning_delta') {
                            const delta = String(d['delta'] ?? '');
                            if (delta !== '')
                                emit('output', { reasoning_content: delta });
                        }
                        else if (ev === 'output_text_delta') {
                            const delta = String(d['delta'] ?? '');
                            if (delta !== '')
                                emit('output', { response: delta });
                        }
                        else if (ev === 'tool_call_delta') {
                            const id = String(d['tool_call_id'] ?? d['id'] ?? '');
                            const name = String(d['tool_name'] ?? '');
                            const key = id || (d['index'] !== undefined ? `index:${String(d['index'])}` : name !== '' ? `name:${name}` : `anonymous:${String(slots.size)}`);
                            const slot = slots.get(key) ?? { id, name: '', pieces: [] };
                            slots.set(key, slot);
                            if (name !== '')
                                slot.name = name;
                            if (typeof d['arguments_delta'] === 'string')
                                slot.pieces.push(d['arguments_delta']);
                        }
                        else if (ev === 'token_usage') {
                            addUsage(d);
                        }
                        else if (ev === 'metadata' || ev === 'timing_cost') {
                            // The SOLO bridge uses metadata.session_id for authoritative
                            // cache-usage backfill; timing_cost is diagnostic only.
                            if (ev === 'metadata') {
                                const metaSid = sessionIdOf(d['session_id']);
                                if (metaSid !== '') {
                                    historySessionId = metaSid;
                                    emitSession();
                                }
                            }
                            emit(ev, d);
                        }
                        else if (ev === 'request_completion') {
                            const status = String(d['status'] ?? 'completed');
                            finishReason = String(d['finish_reason'] ?? d['stop_reason'] ?? (status === 'completed' ? 'stop' : ''));
                        }
                    };
                    const readStartedAt = Date.now();
                    let idleTimedOut = false;
                    try {
                        for (;;) {
                            if (closed)
                                break;
                            let timer;
                            const next = await Promise.race([
                                reader.read(),
                                new Promise((_, reject) => {
                                    timer = setTimeout(() => reject(new Error('v5-idle-timeout')), Math.max(1_000, STALL_MS - (Date.now() - lastProgress)));
                                }),
                            ]).finally(() => { if (timer !== undefined)
                                clearTimeout(timer); }).catch((error) => {
                                if (error instanceof Error && error.message === 'v5-idle-timeout') {
                                    idleTimedOut = true;
                                    return { done: true, value: undefined };
                                }
                                throw error;
                            });
                            if (next.done) {
                                stalled = finishReason === '' && streamErr === undefined;
                                break;
                            }
                            buf += decoder.decode(next.value, { stream: true });
                            let idx = buf.indexOf('\n');
                            while (idx >= 0) {
                                const line = buf.slice(0, idx).replace(/\r$/, '');
                                buf = buf.slice(idx + 1);
                                idx = buf.indexOf('\n');
                                if (line === '')
                                    handleFrame();
                                else if (!line.startsWith(':')) {
                                    if (line.startsWith('event:'))
                                        eventName = line.slice(6).trim();
                                    else if (line.startsWith('data:'))
                                        dataLines.push(line.slice(5).replace(/^ /, ''));
                                }
                            }
                            if (streamErr !== undefined)
                                break;
                        }
                        if (!stalled) {
                            handleFrame();
                        }
                    }
                    finally {
                        try {
                            await reader.cancel();
                        }
                        catch { /* already closed */ }
                    }
                    if (streamErr !== undefined) {
                        const is4026 = String(streamErr.code ?? '') === '4026';
                        if (is4026 && !emittedVisible && context.retrySmallerBudget !== undefined) {
                            const retryFn = context.retrySmallerBudget;
                            context.retrySmallerBudget = undefined;
                            const retried = await retryFn();
                            if (retried !== undefined && retried.response.ok) {
                                resp = retried.response;
                                context.baseTurn = retried.built.body;
                                // The 0.5x budget can change the degradation verdict, so the
                                // echo follows the body that is now in flight.
                                context.sessionEcho = retried.built.sessionEcho;
                                ctxId = '';
                                historyIds.length = 0;
                                historyConversationId = '';
                                historyAgentRunId = '';
                                historySessionId = '';
                                aggUsage = undefined;
                                usageFrameCount = 0;
                                continue; // restart outer loop without consuming a discovery/recovery round
                            }
                            if (retried !== undefined)
                                await retried.response.body?.cancel().catch(() => { });
                        }
                        emitError(streamErr.message, streamErr.code);
                        closed = true;
                        controller.close();
                        return;
                    }
                    if (stalled || finishReason === '') {
                        const stallReason = idleTimedOut ? 'idle_timeout' : 'eof_without_completion';
                        emitError(`Trae v5 模型未在限定时间内给出有效回复（${context.modelLabel}）`, 'V5_STALL', {
                            extra: {
                                v5Stall: true,
                                stallReason,
                                readElapsedMs: Date.now() - readStartedAt,
                                emittedOutput: emittedVisible,
                                finishReason: finishReason || '',
                            },
                        });
                        closed = true;
                        controller.close();
                        return;
                    }
                    const parsedCalls = [];
                    let incompleteCalls = 0;
                    for (const slot of slots.values()) {
                        if (slot.name === '')
                            continue;
                        const args = mergeToolArgs(slot.pieces);
                        if (args === undefined) {
                            incompleteCalls += 1;
                            continue;
                        }
                        parsedCalls.push({ id: slot.id, name: slot.name, args });
                    }
                    const { real, searches, invalid, unmatched, unmatchedByCall, execTargets } = await unwrapCalls(parsedCalls, context.tools, context.toolCompat);
                    if (incompleteCalls > 0 || invalid > 0) {
                        emitError('Trae v5 returned an incomplete tool call; it was not executed', 'V5_INCOMPLETE_TOOL_CALL');
                        closed = true;
                        controller.close();
                        return;
                    }
                    if (!context.toolCompat && finishReason === 'tool_calls' && parsedCalls.length > 0 && real.length === 0 && searches.length === 0) {
                        // 旧行为（TRAE_DESKTOP_TOOL_COMPAT=off）：把不支持的工具当最终文案拒绝，不续轮。
                        const names = unmatched.length > 0
                            ? [...new Set(unmatched)].join(', ')
                            : parsedCalls.map(c => c.name).filter(Boolean).join(', ');
                        emit('output', { response: `[当前客户端不支持桌面工具 ${names || 'unknown'}，请改用已声明工具或直接以文字回复。]` });
                        emitAggUsage();
                        emit('done', { finish_reason: 'stop' });
                        closed = true;
                        controller.close();
                        return;
                    }
                    if (context.toolCompat && !HARD_FINISH_REASONS.has(finishReason) && unmatched.length > 0 && parsedCalls.length > 0) {
                        if (recoveryRounds >= MAX_RECOVERY_ROUNDS) {
                            emitAggUsage();
                            emitError('Trae v5 工具错误恢复轮次超出上限', 'V5_TOOL_RECOVERY_EXHAUSTED');
                            closed = true;
                            controller.close();
                            return;
                        }
                        const names = [...new Set(unmatched)].join(', ');
                        // A tool this bridge cannot execute must be answered as a tool
                        // error on the same upstream turn, never surfaced as the final
                        // assistant text. Answering it lets the model recover and finish
                        // with a real summary. The whole round is answered as not executed
                        // (atomic) so every recorded call still gets a matching result.
                        if (ctxId === '') {
                            emitAggUsage();
                            emitError('Trae v5 未返回用于续轮的 context_id', 'V5_NO_CONTEXT');
                            closed = true;
                            controller.close();
                            return;
                        }
                        const clientTools = [...context.tools.keys()].slice(0, 40);
                        const allowed = clientTools.length > 0 ? clientTools.join(', ') : '（无）';
                        const unsupported = new Set(unmatched);
                        const failureResults = parsedCalls.map(c => {
                            const id = c.id || `call_${randomBytes(8).toString('hex')}`;
                            if (c.name === 'ToolSearch') {
                                return { toolCallId: id, name: 'ToolSearch', content: toolSearchResultText(toolSearchWanted(c.args), context.tools) };
                            }
                            if (c.name === 'exec_tools') {
                                const targets = unmatchedByCall.get(c) ?? ['exec_tools'];
                                const text = `工具不可用：桌面工具 ${names} 在当前 bridge 客户端不可用，本轮未执行。可用客户端工具：${allowed}。请改用已声明工具或直接以文字回复，不要再调用该桌面工具。`;
                                const variant = context.execEnvelopeVariant;
                                return {
                                    toolCallId: id,
                                    name: c.name,
                                    content: variant === 'off'
                                        ? text
                                        : buildExecToolsContent({
                                            parts: targets.map(name => ({ toolCallId: id, name, content: text })),
                                            wallTimeMs: 0,
                                            variant,
                                        }),
                                };
                            }
                            if (unsupported.has(c.name)) {
                                return {
                                    toolCallId: id,
                                    name: c.name,
                                    content: `工具不可用：桌面工具 ${names} 在当前 bridge 客户端不可用，本轮未执行。可用客户端工具：${allowed}。请改用已声明工具或直接以文字回复，不要再调用该桌面工具。`,
                                };
                            }
                            const target = c.name === 'DeferExecuteTool'
                                ? String(c.args['toolName'] ?? c.args['tool_name'] ?? c.args['name'] ?? '').trim() || c.name
                                : c.name;
                            return {
                                toolCallId: id,
                                name: c.name,
                                content: `工具未执行：这一轮包含当前客户端不支持的桌面工具 ${names}（目标 ${target}）。请改用已声明工具（${allowed}）重新发起，或直接以文字回复。`,
                            };
                        });
                        recoveryRounds += 1;
                        const nextRes = await continueWithToolResults(failureResults, 'recovery');
                        if (nextRes !== undefined) {
                            resp = nextRes;
                            continue;
                        }
                        closed = true;
                        controller.close();
                        return;
                    }
                    if (searches.length > 0 && real.length > 0) {
                        if (!context.mixedDiscovery) {
                            // Legacy behaviour (`TRAE_MIXED_DISCOVERY=off`): deliver the real
                            // tools immediately without answering the hidden ToolSearch call.
                            // The next tool continuation then hits 5300001 (issue #169).
                            context.log?.('issue #169: mixed v5 discovery round; mixedDiscovery off; delivering real tools without an extra discovery continuation', { searches: searches.length, tools: real.length });
                        }
                        else if (!HARD_FINISH_REASONS.has(finishReason)) {
                            // issue #169: ToolSearch is an internal discovery step and still
                            // needs a matching tool_result. When the model puts real client
                            // calls in the same round, do not deliver them yet: answer every
                            // source call in-place (ToolSearch with its discovery text, real
                            // calls as "not executed") and continue the same upstream session.
                            // The model then re-issues the real call; the client sees only that
                            // re-issued call and the next turn matches every source call once.
                            const pending = parsedCalls.map(c => {
                                const id = c.id || `call_${randomBytes(8).toString('hex')}`;
                                if (c.name === 'ToolSearch') {
                                    return { toolCallId: id, name: 'ToolSearch', content: toolSearchResultText(toolSearchWanted(c.args), context.tools) };
                                }
                                if (c.name === 'exec_tools') {
                                    const targets = execTargets.get(c) ?? ['exec_tools'];
                                    const variant = context.execEnvelopeVariant;
                                    const parts = targets.map(name => ({
                                        toolCallId: id,
                                        name,
                                        content: `这一轮包含工具发现，你的 ${name} 调用本轮未执行；工具定义已返回，请现在重新发起。`,
                                    }));
                                    return {
                                        toolCallId: id,
                                        name: c.name,
                                        content: variant === 'off'
                                            ? parts.map(part => part.content).join('\n')
                                            : buildExecToolsContent({ parts, wallTimeMs: 0, variant }),
                                    };
                                }
                                return {
                                    toolCallId: id,
                                    name: c.name,
                                    content: `这一轮包含工具发现，你的 ${pendingToolLabel(c)} 调用本轮未执行；工具定义已返回，请现在重新发起。`,
                                };
                            });
                            const nextRes = await continueDiscoveryRound(pending, () => {
                                context.log?.('issue #169: mixed v5 discovery round; answering all source calls and continuing for real tools', {
                                    searches: searches.length,
                                    tools: real.length,
                                    names: real.map(call => call.function.name),
                                    upstreamNames: parsedCalls.map(call => call.name),
                                    results: pending.length,
                                });
                            });
                            if (nextRes !== undefined) {
                                resp = nextRes;
                                continue;
                            }
                            closed = true;
                            controller.close();
                            return;
                        }
                    }
                    if (!HARD_FINISH_REASONS.has(finishReason) && searches.length > 0 && real.length === 0) {
                        const discoveries = searches.map(c => ({
                            toolCallId: c.id || `call_${randomBytes(8).toString('hex')}`,
                            name: 'ToolSearch',
                            content: toolSearchResultText(toolSearchWanted(c.args), context.tools),
                        }));
                        const nextRes = await continueDiscoveryRound(discoveries);
                        if (nextRes !== undefined) {
                            resp = nextRes;
                            continue;
                        }
                        closed = true;
                        controller.close();
                        return;
                    }
                    if (real.length > 0 && !HARD_FINISH_REASONS.has(finishReason)) {
                        emit('output', { tool_calls: real });
                        emitAggUsage();
                        emit('done', { finish_reason: 'tool_calls' });
                    }
                    else {
                        emitAggUsage();
                        emit('done', { finish_reason: finishReason || 'stop' });
                    }
                    closed = true;
                    controller.close();
                    return;
                }
            }
            catch (error) {
                emitError(`Trae v5 流读取错误：${error instanceof Error ? error.message : String(error)}`, 'V5_STREAM_ERROR', { extra: { v5StreamError: true } });
            }
            finally {
                context.signal?.removeEventListener('abort', onCallerAbort);
                if (!closed) {
                    closed = true;
                    try {
                        controller.close();
                    }
                    catch { /* closed */ }
                }
            }
        },
        cancel(reason) {
            closed = true;
            requestAbort?.abort(reason);
            return activeReader?.cancel(reason).catch(() => { }) ?? Promise.resolve();
        },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
export async function runTraeAgentV5Chat(client, bodyJson, signal, requestedModel) {
    const options = client.options;
    if (options.route === 'enterprise')
        return undefined;
    let credential;
    try {
        credential = await options.credential();
    }
    catch (error) {
        return { ok: false, status: 503, kind: 'unconfigured', message: error instanceof Error ? error.message : String(error) };
    }
    if (regionOfCredential(credential) !== 'cn')
        return undefined;
    let identity;
    try {
        identity = await options.identity(credential);
    }
    catch (error) {
        return { ok: false, status: 503, kind: 'unconfigured', message: error instanceof Error ? error.message : String(error) };
    }
    let payload;
    try {
        payload = asRecord(JSON.parse(bodyJson)) ?? {};
    }
    catch {
        return { ok: false, status: 400, kind: 'client', message: 'invalid JSON request' };
    }
    const requested = (requestedModel ?? '').trim() || String(payload['model'] ?? '').trim();
    if (requested === '')
        return { ok: false, status: 400, kind: 'client', message: 'request has no model' };
    const messages = Array.isArray(payload['messages']) ? payload['messages'] : [];
    const imageIds = [];
    try {
        for (const image of currentTurnImages(messages)) {
            imageIds.push(await uploadAgentV3Image(client, credential, identity, image, signal));
        }
    }
    catch (error) {
        return {
            ok: false,
            status: error instanceof AgentV3ImageError ? error.status : 502,
            kind: error instanceof AgentV3ImageError ? error.kind ?? (error.status >= 500 ? 'server' : 'client') : 'server',
            message: `image upload failed: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    const url = traeEndpoint(REGION_GATEWAYS.cn.chat, TRAE_AGENT_V5_PATH);
    const toolCompat = resolveToolCompat(options.toolCompat);
    const mixedDiscovery = resolveMixedDiscovery(options.mixedDiscovery);
    const execEnvelopeVariant = normalizeExecEnvelopeVariant(options.execEnvelope ?? process.env['TRAE_DESKTOP_EXEC_ENVELOPE']).variant;
    const sendWithBudgetScale = async (scale) => {
        const built = buildAgentV5BodyWithBudgetScale(payload, requested, credential, identity, imageIds, scale, toolCompat);
        const enc = sealAgentV5Body(JSON.stringify(built.body));
        const response = await client.fetchImpl(url, {
            method: 'POST',
            headers: buildAgentV5Headers(credential, identity, enc, url),
            body: enc.body,
            signal: signal ?? AbortSignal.timeout(180_000),
        });
        return { response, built };
    };
    let response;
    let sent;
    try {
        const initial = await sendWithBudgetScale(1);
        response = initial.response;
        sent = initial.built;
    }
    catch (error) {
        return { ok: false, status: 0, kind: 'server', message: `transport error: ${String(error)}` };
    }
    if (!response.ok) {
        const text = (await response.text().catch(() => '')).slice(0, 1024);
        options.log?.('dsh-connect-trae: agent-v5 generate rejected', { status: response.status, model: requested, body: text });
        if (/\b4026\b/.test(text) || /"code"\s*:\s*"?4026"?/.test(text)) {
            try {
                const retried = await sendWithBudgetScale(0.5);
                if (retried.response.ok) {
                    response = retried.response;
                    sent = retried.built;
                }
                else {
                    const retryText = (await retried.response.text().catch(() => '')).slice(0, 1024);
                    await retried.response.body?.cancel().catch(() => { });
                    const classified = classifyV5Failure(retried.response.status, retryText);
                    return { ok: false, status: 400, kind: classified?.kind ?? 'client', message: retryText || text || 'Trae v5 输入超出模型当前压缩预算，请精简上下文后重试' };
                }
            }
            catch {
                const classified = classifyV5Failure(response.status, text);
                return { ok: false, status: 400, kind: classified?.kind ?? 'client', message: text || 'Trae v5 输入超出模型当前压缩预算，请精简上下文后重试' };
            }
        }
        else {
            const classified = classifyV5Failure(response.status, text);
            if (classified === undefined)
                return undefined;
            return { ok: false, status: classified.status, kind: classified.kind, message: text || `Trae v5 returned HTTP ${response.status}` };
        }
    }
    return {
        ok: true,
        response: translateV5Response(response, {
            url,
            credential,
            identity,
            tools: declaredToolsOf(payload),
            baseTurn: sent.body,
            signal,
            fetchImpl: client.fetchImpl,
            ...(options.log === undefined ? {} : { log: options.log }),
            execEnvelopeVariant,
            toolCompat,
            mixedDiscovery,
            modelLabel: requested,
            // Derived from the body that was actually sent, not from "v5_session is
            // present": a forked (degraded) round must not report session state.
            ...(sent.sessionEcho === undefined ? {} : { sessionEcho: sent.sessionEcho }),
            retrySmallerBudget: async () => {
                try {
                    return await sendWithBudgetScale(0.5);
                }
                catch {
                    return undefined;
                }
            },
        }),
    };
}
