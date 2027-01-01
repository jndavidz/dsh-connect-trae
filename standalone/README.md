# trae-protocol-core（独立协议核心 / DSH 宿主剥离版）

从 [`dingminhua/dsh-connect-trae`](https://github.com/dingminhua/dsh-connect-trae) **4.20.7（commit `7eda820`）** 派生的 NAS 网关专用协议核心，去掉了 DSH 插件宿主依赖（React 客户端、cordis、`@deepseek-ai/*` 包、DSH 存储），只保留可在 **Node 20/24（纯 ESM）** 独立运行的 Trae 协议层。

- 上游仓库：<https://github.com/dingminhua/dsh-connect-trae>（base `7eda820`）
- 本 fork：<https://github.com/jndavidz/dsh-connect-trae>（分支 `adapt/nas-gateway`）
- 许可证：MIT（`Copyright (c) 2026 LaoDing`，见 `LICENSE`；本目录随附副本）
- 第三方归属：`THIRD_PARTY_NOTICES.md`（`trae2api-hub` agent-v3 适配、`@magpie-community/opencode-trae-auth` agent-v5 适配，均为 MIT；上游版权与许可文本随包保留）

## 统一契约

```js
import { createTraeTransport } from 'trae-protocol-core' // 或 ./standalone/dist/standalone/src/index.js

const transport = createTraeTransport({
  token,        // 裸 access token 字符串，或 token.json 形态对象 { token/accessToken, userId, refreshToken?, expiredAt, host?, ... }
  fingerprint,  // 桌面指纹（fingerprint.json）：machineId + deviceId(或 devDeviceId) 必填，其余字段可选
  zone,         // 逻辑区名（home / office / ...）；决定 CN(默认) 或 ai 版；也可用 edition 显式覆盖
  // 可选：edition, route('solo'|'enterprise'), baseUrl, catalogFunctions, fetchImpl, log
})

await transport.chatStream(openaiRequestBody, signal) // -> TraeChatResult（见下）
await transport.catalog(signal)                       // -> TraeSoloModel[]（实时 get_detail_param）
await transport.refreshToken(signal)                  // -> TraeRefreshOutcome（DeviceProof 续期）
await transport.sessionUsage(sessionId, signal)       // -> TraeSessionUsage | undefined（只读计费账本查询，失败开放）
```

### `chatStream(openaiRequestBody, signal, functionName?)`

- 入参：OpenAI Chat Completions 请求体（对象或 JSON 字符串）；`createTraeTransport({ token, fingerprint, zone, emptyToolCallGuard? })` 可显式关闭空工具调用防护（默认开启，对应网关 `TRAE_EMPTY_TOOL_CALL_GUARD=off`）。
- 返回：`{ ok: true, response }`，`response.body` 为命名 SSE 流（`output` / `token_usage` / `done` / `error`，与上游一致）；失败为 `{ ok: false, status, kind, code?, message }`。
- 通道路由（完整保留 4.20.7 逻辑）：
  1. **v5 主通道** `POST /api/agent/v5/generate`（客户端头 `3.4.46` / version code `20261222`；AES-256-GCM `x-request-pin` + `x-requested-at` AAD 密封请求体；`run_context` 模板；ToolSearch / DeferExecuteTool 内部续轮——含混合发现轮在同一 v5 会话内闭环（issue #169：`ToolSearch` 回发现结果、同轮真实调用回「本轮未执行，请现在重新发起」、`exec_tools` 回四键桌面完成信封，模型重发后才下发，共用 10 轮发现上限；独立开关 `TRAE_MIXED_DISCOVERY=off` 回退旧下发行为）；`parent_agent_run_id` 子代理事件过滤；工具参数分片合并 + 多轮 transcript 拍平；`finish_reason` 与预算裁剪）。
  2. v5 返回 `403 + 4011 access_rejected [U002]`、`404`、`5900000` 时回退 **agent-v3** `POST /api/agent/v3/create_agent_task`（同一套 AES-256-GCM 密封/模板/tool/图片上传/SSE 转换）；普通 `403/4011` 限流按 `429 soft_rate` 终结，不跨通道重放（4011 可恢复、不拉黑）。
  3. v3 返回 `403 + 4011/U002` 时回退 **legacy** `POST /api/agent/v3/llm_utils_chat`（`prepareSoloBody` + 工具 schema 归一化）。
  - **4026**（`no consumed history prefix available for compaction`）：HTTP 4026 时以 0.5 倍预算重发 v5；流内 `event:error code=4026` 且尚未输出可见内容时，清空 `context_id` / `history_id_list` / `conversation_id` / `agent_run_id` / 累计 usage 后重发。
  - **空工具调用防护**：v5/v3 通道（`TraeSoloUpstreamClient.chatStream`，含 standalone 与 DSH bridge）若终态 `finish_reason` 为 `tool_calls` / `tool_call` / `tool_use` / `function_call` 但本轮零 `tool_calls`（v3 的 `error.extra.agentV3Incomplete=true` 同类终态也算），在尚未输出可见内容时丢弃整轮（含 `v5_session`、reasoning、usage 等缓存事件，不推进调用方会话状态）并对同一请求自动重试 **1 次**；重试仍空返回 `{ ok:false, status:502, kind:'server', code:'EMPTY_TOOL_CALLS_AFTER_RETRY' }`，不再重试。若可见文本已流式下发后才发现，则把 `done` 替换为 `event: error`（`code:'EMPTY_TOOL_CALLS'`，`extra.finish_reason`）而不再静默正常结束；错误轮的下发用 `token_usage`/`v5_usage_meta` 全部丢弃（正常轮延迟到终止前发出）。等待首个可见事件期间被客户端中止（`signal`）返回 `{ ok:false, status:499, kind:'client', code:'CLIENT_ABORTED' }` 且不重试（不会误判为空流再消耗一次）。正常文本/工具轮在首个可见文本或工具调用到达时即放行，不整轮缓冲；v3 `mapFinishReason` 保留 `function_call`/`tool_call` 原值（不再折叠成 `stop`），v3 有文本但空工具终态会保留终态供防护拦截。开关：`TraeSoloClientOptions.emptyToolCallGuard=false`（或 `createTraeTransport` 同名入参）关闭防护、回到旧行为；legacy 通道（`/api/agent/v3/llm_utils_chat`）与直接调用 `runTraeAgentV5Chat` 等内部导出不经过防护。
- tc 加解密：`sealAgentV5Body` / `unsealAgentV5BodyForTest`、`encryptAgentV3Body`、`decrypt.ts`（本地 storage 值 AES 解密）全部保留。

### `catalog(signal?)`

实时调用 `POST /api/ide/v1/get_detail_param`（复用上游 `TraeSoloUpstreamClient.fetchModels` 解析：`id`、`name`、`contextWindow`、`maxTokens`、`reasoning`、`creditMultiplier`、`function`、`usage`、`configSource` 等）。CN 默认目录函数为 `['solo_agent_remote']`（与桌面 3.4.46 模型选择器 / 既有网关一致）；可传 `catalogFunctions: ['solo_agent']` 等覆盖。

### `sessionUsage(sessionId, signal?)`

只读查询单轮请求的计费账本：`POST /api/v1/commercial/get_session_usage`，body `{"session_id": sessionId}`（复用 `TraeSoloUpstreamClient.sessionUsage` + CN 桌面请求头，不消耗额度、不是聊天请求）。成功返回 `{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens? }`（取自 `extra_info.input_token/output_token/cache_read_token/cache_write_token`，要求回包 `session_id` 完全一致）；非 2xx、超时/中断、畸形回包或 `session_id` 不一致一律返回 `undefined`（失败开放）。`session_id` 的真实抓包来源是 v5 SSE `metadata` 帧顶层 `session_id`（`history.session_id` 保留为兼容来源，只接受非空字符串）；由协议核心在出向 `v5_session` 事件里原样回传（`emitSession`），并在会话轮结束前发内部事件 `v5_usage_meta {frames}` 供网关判断是否单帧 usage（仅单帧才核对账本）。

### `refreshToken(signal?)`

复用上游 `refreshTraeCredential`：有设备密钥对（`fingerprint.deviceKeyPair` 或 `token.deviceKeyPair`）时走 `/trae/api/v3/oauth/ExchangeToken` + ECDSA P-256 `DeviceProof`；否则退回旧 `ExchangeToken` 契约。成功后同步更新内存凭据，后续 `chatStream` 立即使用新 token。未内置 `refreshToken` 时抛错 `Trae refresh token is missing`。

另有只读辅助：`credential()`、`identity()`、`accountId()`、`zone`、`edition`、`region`。本模块不读写磁盘、不打印 token/refreshToken/pin；zone 热加载与 401 重载由调用方负责。

## 改动清单（相对上游 `7eda820`）

1. **新增 `src/credential.ts`**：把 `TraeCredential` / `TraeUidFusionInfo` / `TraeRefreshOutcome` 与纯函数 `traeAccountId*` / `isEnterpriseAccount` / `normalizeTraeUidFusionInfo` / `TRAE_ACCOUNT_ID_RE` 从 `auth.ts` 拆出（无 `@deepseek-ai/*` 依赖）。
2. **`src/auth.ts`**：改为从 `credential.ts` 导入并原样 re-export；DSH 凭据发现/存储逻辑保持不变，不再被协议模块引用。
3. **核心模块导入改指 `credential.ts`**：`agent-v3.ts`、`agent-v5.ts`、`protocol.ts`、`solo.ts`、`refresh.ts`、`raw-upstream.ts`、`solo-remote.ts`、`transfer.ts`、`image-tool.ts`、`official-roster.ts`、`usage.ts`、`account-pool-run.ts`（行为零变更）。
4. **`src/solo.ts`**：`TraeSoloClientOptions` 增加可选 `directoryFunctions`，用于覆盖 `get_detail_param` 的 function 列表（默认行为不变）。
5. **新增 `standalone/` 独立包**（DSH-free，零运行时依赖，纯 ESM，Node >= 20）：
   - `standalone/src/transport.ts`：`createTraeTransport({ token, fingerprint, zone })` 契约实现；
   - `standalone/src/index.ts`：契约 + 协议核心全部公开导出（v5/v3 密封函数、headers、catalog、refresh、SSE、decrypt、schema 归一化等）；
   - `standalone/test/transport.spec.ts`：10 个离线契约测试（全部 mock fetch，不发真实推理；含 `sessionUsage` 只读账本查询与失败开放）；
   - `standalone/tsconfig.json`（`target ES2022`、`module NodeNext`、`rewriteRelativeImportExtensions` 编译到 `standalone/dist/`）；
   - `standalone/dist/`：已提交的编译产物（`main: dist/standalone/src/index.js`），可直接 `node` 导入；
   - `standalone/LICENSE`、`standalone/THIRD_PARTY_NOTICES.md`：归属副本。
6. 未改动：v5/v3 协议算法、模板、4011/4026 处理、工具调用与 transcript 逻辑、`decrypt.ts`、`refresh.ts`、上游 `tests/` 与客户端/插件入口文件（`src/client`、`src/index.ts` 等仍保留以兼容上游，但不进入 standalone 构建）。
7. **新增 `src/empty-tool-call-guard.ts`**（2027-01-01，复核修订）：空工具调用回合防护（见上「空工具调用防护」）；`src/solo.ts` 在 `TraeSoloUpstreamClient.chatStream` 的 v5 与 v3 返回点接入并支持 `emptyToolCallGuard` 开关，guard 支持 abort 竞态、延迟/丢弃 usage、日志带实际 `finish_reason`；`src/upstream.ts` 失败结果新增可选 `code`（数字或字符串），`src/agent-v3.ts` 保留 `function_call`/`tool_call` 终态不再静默映射 `stop`，`src/solo-bridge.ts` 把非数字字符串错误码透传并按 `502/server` 分类（不再误判 400 client）；`standalone/src/transport.ts` 透传 `emptyToolCallGuard`，`standalone/src/index.ts` 导出错误码常量与 `isToolCallFinishReason`；guard 每次触发通过 `log` 发出 `event:'empty_tool_call_guard'` 结构化事件（branch 为 `discard_retry`/`retry_exhausted`/`streamed_error`/`retry_failed`，带 route/finishReason/visibleOutput/errorCode/upstreamStatus/attempt），v5 `V5_STALL` 错误 `extra` 补 `stallReason`/`readElapsedMs`/`emittedOutput`/`finishReason`；并重建 `standalone/dist/`。

## 编译 / 测试

```bash
# 1) 安装 standalone 开发依赖（bun 或 npm 均可；node_modules 不入库）
cd standalone && bun install            # 或 npm install

# 2) 类型检查 + 编译到 standalone/dist
npm run typecheck                      # tsc -p tsconfig.json --noEmit
npm run build                          # tsc -p tsconfig.json

# 3) standalone 契约测试（4 files / 103 passed）
npm test

# 4) 上游相关单测（需临时把 devDependencies 暴露到仓库根）
cd .. && ln -s standalone/node_modules node_modules
./node_modules/.bin/vitest run \
  tests/agent-v5.spec.ts tests/agent-v3.spec.ts tests/protocol.spec.ts tests/solo.spec.ts \
  tests/decrypt.spec.ts tests/sse.spec.ts tests/identity.spec.ts tests/refresh.spec.ts tests/catalog.spec.ts \
  tests/solo-bridge.spec.ts tests/model-probe.spec.ts tests/pool-4011-heal.spec.ts
rm node_modules
```

已验证结果（2027-01-01，本机 Node v22.23.2）：

- `standalone` 类型检查/编译：通过。
- standalone 契约测试：**4 files / 103 passed**（`transport.spec.ts` 10 + `v5-session.spec.ts` 69 + `empty-tool-calls.spec.ts` 22 + `stream-diagnostics.spec.ts` 2；含混合发现轮同会话闭环、`exec_tools` 四键信封、缺 `context_id` 报 `V5_NO_CONTEXT`、模型不重发直接给最终文字、纯搜索 `stop` 闭环、`mixedDiscovery=false` 回退、空工具调用首轮重试成功（两次请求体解析一致）/重试仍空 `EMPTY_TOOL_CALLS_AFTER_RETRY`/正常工具与 stop 不重试/流式首块/可见输出后转 `EMPTY_TOOL_CALLS` 错误且不发 usage/`emptyToolCallGuard=false` 不重试/abort 返回 499 不重试/重试 usage 保留/v3 `function_call`·`tool_call` 与纯 reasoning 空终态重试/v3 正常工具不重试；guard 结构化日志分支字段与 logger 抛错隔离；V5_STALL 快速 EOF 诊断 `stallReason=eof_without_completion`/`emittedOutput`/`readElapsedMs`）。
- 上游 `tests/agent-v5.spec.ts`（**未纳入离线门禁**，不要在子模块根直接跑整套 vitest）：**46 项：41 passed + 5 项 HEAD 基线陈旧失败**（版本头、全量能力表、`upstream_name` 外观、未声明工具错误码、旧中止用例；基线 HEAD 同样 5 项失败，本轮重跑未新增失败）；`tests/agent-v3.spec.ts` + `tests/solo-bridge.spec.ts` 定向重跑 86 passed（新增字符串错误码 `502/server` 分类 2 项，合计 127 passed + 5 基线失败）。
- 其余上游 spec 基线（2026-12-30 记录）：9 个核心 spec 233 passed（agent-v5 38、agent-v3 39、catalog 66、solo 32、identity 22、refresh 11、protocol 11、decrypt 8、sse 6）；追加 `solo-bridge` 45、`model-probe` 23、`pool-4011-heal` 4，共 72 passed；合计 305 passed（历史基线，未随本轮重跑）。
- 依赖 DSH 宿主包的 `account-pool*.spec.ts` 不在独立核心范围内（需 `@deepseek-ai/dsh-*`）。

## 待确认

- 目录默认函数取 `solo_agent_remote`（桌面选择器实测）还是上游 4.20.7 CN panel 的 `solo_agent`（可一行覆盖）。
- 是否需要在 fork 中删除上游 DSH 插件文件（当前保留以维持上游单测；standalone 构建/产物不包含它们）。