/**
 * exec-envelope.ts — 上游桌面工具 `exec_tools` 的**结果信封**（completion envelope）。
 *
 * 单一实现：本文件从网关侧 `trae-agent-gateway/src/session/exec-envelope.js`
 * 逐字节等价迁移而来，经 `standalone/src/index.ts` 对外导出。网关与协议核心的
 * 恢复续轮共用同一构造器，任何形状变化只改这一处。
 *
 * 为什么单独一层：网关把上游的 `exec_tools` 拆成客户端工具后，回填时 `content` 不能是客户端
 * 工具自己的载荷（`read_file` 的 `{path,content}`），上游会判
 * `5300001 invalid Exec Tools completion envelope`（2026-12-30 第 2 轮实机实测：tool_name 与
 * `turn_context.exec_review_modes` 已通过，188ms 内拒绝，模型尚未开跑）。桌面样本的 `content`
 * 是一段 JSON 串（抓包 round-2，见 vendor/dsh-connect-trae/standalone/test/fixtures/
 * agent-v5-tool-round-body.json）：
 *
 *   {"output":"Script completed with cell ID 82\nWall time 3.4 seconds\nOutput:\n\n{}",
 *    "wall_time_ms":3383,
 *    "code_mode_toolcall_stats":{"toolcall_count":2,"success_toolcall_count":2},
 *    "nested_tool_results":[]}
 *
 * 字段来源（★ = 有抓包样本，☆ = 推断 UNVALIDATED）：
 *   output                  ★ 形态照抄桌面文本块（三行头 + 输出正文）；"cell ID" 的序号是本信封
 *                             内子调用的下标，网关没有桌面那个 cell id。
 *   wall_time_ms            ★ 数值类型照抄；取值来自网关的实测区间（见 turn.js::wallTimeMsOf）。
 *   code_mode_toolcall_stats ★ 两个键名与类型照抄样本。⚠ 样本里 `toolcall_count=2` 而
 *                             `nested_tool_results=[]`，说明这两个字段的语义并不一一对应；
 *                             网关无从分辨子调用成功/失败，`success_toolcall_count` 恒等于
 *                             `toolcall_count`（☆ 语义推断）。
 *   nested_tool_results     ★ 键名照抄；**元素形状没有任何样本**（桌面那次是空数组）。这里用
 *                             最小合理结构 `{tool_call_id, tool_name, content}`（☆ 完全推断）。
 *
 * 变体（`TRAE_DESKTOP_EXEC_ENVELOPE`，只为线上排查，默认 full）：
 *   full       四个键齐备，nested 带 N 个元素，stats 带两个计数（默认）
 *   no-nested  nested_tool_results=[]，rest 不变 —— 与抓包样本同形，**若 full 仍报同一错误，
 *              第一个要试的就是它**
 *   minimal    nested 带元素，code_mode_toolcall_stats={} —— 排除 stats 形状
 *   off        不做信封，回到修复前的纯透传（A/B 用：确认错误确实来自信封而不是别处）
 */

/** 上游桌面工具名（拆包前的名字，回填结果时 `tool_name` 必须用它）。 */
export const EXEC_TOOLS_NAME = 'exec_tools'
export const DEFAULT_EXEC_ENVELOPE = 'full'

export type ExecEnvelopeVariant = 'full' | 'no-nested' | 'minimal' | 'off'

export const EXEC_ENVELOPE_VARIANTS: readonly ExecEnvelopeVariant[] = Object.freeze(['full', 'no-nested', 'minimal', 'off'] as const)

/** 环境变量取值归一：无法识别时回落到 full 并给出一条启动警告。 */
export function normalizeExecEnvelopeVariant(value: unknown): { variant: ExecEnvelopeVariant; warning: string } {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (raw === '') return { variant: DEFAULT_EXEC_ENVELOPE, warning: '' }
  if ((EXEC_ENVELOPE_VARIANTS as readonly string[]).includes(raw)) return { variant: raw as ExecEnvelopeVariant, warning: '' }
  return {
    variant: DEFAULT_EXEC_ENVELOPE,
    warning: `unknown TRAE_DESKTOP_EXEC_ENVELOPE=${raw} (expected ${EXEC_ENVELOPE_VARIANTS.join('|')}), using ${DEFAULT_EXEC_ENVELOPE}`,
  }
}

/**
 * 可读输出块：桌面是把一次脚本执行的 stdout 贴在三行头后面（`Output:` 后还有一个空行）。
 * 网关没有逐子调用的耗时，只有信封级的 `wall_time_ms`，所以头只出现一次，子输出按客户端
 * 回填顺序拼接——不编造每个子调用各自的 "Wall time"。
 */
function renderOutput(parts: readonly ExecEnvelopePart[], wallTimeMs: number): string {
  const seconds = (wallTimeMs / 1000).toFixed(1)
  const body = parts.map((part) => part.content).join('\n\n')
  return `Script completed with cell ID 1\nWall time ${seconds} seconds\nOutput:\n\n${body}`
}

export interface ExecEnvelopePart {
  toolCallId: string
  name: string
  content: string
}

/** nested 元素：最小合理结构（☆ UNVALIDATED，见文件头）。 */
function nestedResultOf(part: ExecEnvelopePart): { tool_call_id: string; tool_name: string; content: string } {
  return { tool_call_id: part.toolCallId, tool_name: part.name, content: part.content }
}

export interface ExecToolsContentOptions {
  parts?: readonly ExecEnvelopePart[]
  wallTimeMs?: number
  variant?: string
}

/**
 * 构造 `exec_tools` 结果的 `content`（**已经是字符串**，传输层原样写进
 * `input.tool_results.results[].content`，不再重组）。
 */
export function buildExecToolsContent(opts: ExecToolsContentOptions = {}): string {
  const list = Array.isArray(opts.parts) ? opts.parts : []
  const wallTimeMs = opts.wallTimeMs
  const ms = typeof wallTimeMs === 'number' && Number.isFinite(wallTimeMs) && wallTimeMs > 0 ? Math.round(wallTimeMs) : 0
  const variant = opts.variant
  return JSON.stringify({
    output: renderOutput(list, ms),
    wall_time_ms: ms,
    code_mode_toolcall_stats: variant === 'minimal'
      ? {}
      : { toolcall_count: list.length, success_toolcall_count: list.length },
    nested_tool_results: variant === 'no-nested' ? [] : list.map(nestedResultOf),
  })
}
