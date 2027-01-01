/**
 * Public entry of the standalone (DSH-free) Trae protocol core.
 *
 * Adapted from dsh-connect-trae 4.20.7, upstream commit 7eda820.
 * See README.md for the contract, build/test commands and attribution.
 */
export { createTraeTransport } from './transport.ts'
export {
  EMPTY_TOOL_CALLS_AFTER_RETRY,
  EMPTY_TOOL_CALLS_STREAMED,
  isToolCallFinishReason,
} from '../../src/empty-tool-call-guard.ts'
export type {
  TraeFingerprint,
  TraeTokenInput,
  TraeTokenObject,
  TraeTransport,
  TraeTransportOptions,
} from './transport.ts'

// exec_tools completion envelope（网关与协议核心共用的唯一实现）。
export {
  buildExecToolsContent,
  DEFAULT_EXEC_ENVELOPE,
  EXEC_ENVELOPE_VARIANTS,
  EXEC_TOOLS_NAME,
  normalizeExecEnvelopeVariant,
} from '../../src/exec-envelope.ts'
export type { ExecEnvelopePart, ExecEnvelopeVariant } from '../../src/exec-envelope.ts'

// Credential types + pure account-id helpers (DSH-free split of auth.ts).
export {
  isEnterpriseAccount,
  isTraeAccountId,
  normalizeTraeUidFusionInfo,
  TRAE_ACCOUNT_ID_RE,
  traeAccountId,
  traeAccountIdMatches,
  traeAccountIds,
} from '../../src/credential.ts'
export type { TraeCredential, TraeRefreshOutcome, TraeUidFusionInfo } from '../../src/credential.ts'

// Protocol: headers, endpoints, version-code normalisation (3.4.44/20261222 in agent-v5).
export {
  buildTraeAgentTaskBody,
  buildTraeCnHeaders,
  buildTraeHeaders,
  normalizeTraeVersionCode,
  TRAE_CN_AGENT_TASK_PATH,
  TRAE_CN_TITLE_PATH,
  TRAE_VERSION_CODE_FALLBACK,
  traeEndpoint,
} from '../../src/protocol.ts'
export type { OpenAITextMessage, TraeAgentTaskBody, TraeHeaderProfile } from '../../src/protocol.ts'

// Regions / gateways / edition helpers.
export {
  assertSupportedRegion,
  isSupportedRegion,
  REGION_GATEWAYS,
  regionOfCredential,
  regionOfEdition,
  regionOfHost,
  regionOfUserRegion,
  TRAE_ENTERPRISE_HOST,
  TRAE_UNSUPPORTED_REGION_CODE,
  TRAE_UNSUPPORTED_REGION_MESSAGE,
  TraeUnsupportedRegionError,
} from '../../src/region.ts'
export type { TraeRegion, TraeServiceRegion } from '../../src/region.ts'
export type { TraeEdition } from '../../src/paths.ts'
export type { TraeIdentity, TraeDeviceKeyPair } from '../../src/identity.ts'

// agent-v5 (tc AES-256-GCM sealing, 3.4.44 / 20261222 client, budget fitting).
export {
  buildAgentV5Body,
  buildAgentV5Headers,
  buildAgentV5ToolResultBody,
  estimateV5Tokens,
  runTraeAgentV5Chat,
  sealAgentV5Body,
  TRAE_AGENT_V5_CLIENT,
  TRAE_AGENT_V5_PATH,
  unsealAgentV5BodyForTest,
  V5_INPUT_TOKEN_BUDGET,
} from '../../src/agent-v5.ts'
export type { V5ContinuationIds, V5ToolResultItem, V5TurnIds } from '../../src/agent-v5.ts'

// agent-v3 (AES-256-GCM sealing, task body, image upload, SSE translation).
export {
  AgentV3ImageError,
  buildAgentV3Headers,
  buildAgentV3TaskBody,
  crc32Hex,
  currentTurnImages,
  encryptAgentV3Body,
  runTraeAgentV3Chat,
  translateAgentV3Response,
  uploadAgentV3Image,
} from '../../src/agent-v3.ts'
export type { AgentV3ClientOptions, AgentV3ImageSource, AgentV3ToolInfo, TraeAgentV3Client } from '../../src/agent-v3.ts'

// Legacy llm_utils_chat fallback + directory client.
export {
  prepareSoloBody,
  TRAE_AGENT_V3_DIRECTORY_FUNCTIONS,
  TRAE_DIRECTORY_FUNCTIONS,
  TRAE_SOLO_CHAT_PATH,
  TRAE_SOLO_FUNCTION,
  TRAE_SOLO_MODELS_PATH,
  TraeEmptySoloDirectory,
  TraeSoloUpstreamClient,
} from '../../src/solo.ts'
export type { TraeChatRoute, TraeSoloClientOptions, TraeSoloModel } from '../../src/solo.ts'

// Refresh (DeviceProof + legacy ExchangeToken).
export {
  refreshClientIdOf,
  refreshPlatformCodeOf,
  refreshTraeCredential,
  signTraeDeviceProof,
  traeDeviceInfoBody,
  traeDeviceProofMessage,
  TRAE_EXCHANGE_TOKEN_PATH,
  TRAE_LEGACY_EXCHANGE_TOKEN_PATH,
} from '../../src/refresh.ts'
export type { TraeRefreshDevice } from '../../src/refresh.ts'

// Tool schema normalisation, SSE decoder, storage decryption, diagnostics.
export { normalizeTraeToolSchema, normalizeTraeToolSchemas } from '../../src/raw-chat.ts'
export { decodeTraeEvent, SseDecoder } from '../../src/sse.ts'
export type { SseEvent, TraeStreamEvent } from '../../src/sse.ts'
export {
  decryptTraeStorageValue,
  encryptTraeStorageValue,
  parseTraeAuthValue,
  parseTraeCliToken,
  parseTraeStorageDocument,
  TRAE_AUTH_STORAGE_KEY,
} from '../../src/decrypt.ts'
export type { TraeCliTokenClaims } from '../../src/decrypt.ts'
export { TraeStreamFailure, UnconfiguredTraeUpstreamClient } from '../../src/upstream.ts'
export type {
  TraeChatResult,
  TraeSessionUsage,
  TraeUpstreamClient,
  TraeUpstreamErrorKind,
} from '../../src/upstream.ts'
export { describeFetchError } from '../../src/fetch-error.ts'