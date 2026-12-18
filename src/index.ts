/**
 * @file index.ts
 * @desc 公共导出入口（库用法）。
 *
 * 把"可复用的能力"显式导出：Service 层、工具契约与执行入口、安全基线、配置解析。
 * 入口脚本（`mcp-sdk-server.ts` 等）只负责传输，不作为库导出，
 * 避免引用方误把某个传输层当成唯一实现。
 */
export { FlomoClient, SEED_NOTES, MOCK_API_URL_MARKER } from "./flomo.js";
export {
  TOOL_DEFINITIONS,
  STREAM_TOOL_NAMES,
  JSON_TOOL_NAMES,
  selectToolDefinitions,
  getClient,
  executeTool,
} from "./tool-registry.js";
export {
  HIJACK_VARS,
  SECRET_ENV_VARS,
  SECURITY_ALERT_CODES,
  sanitizeSubprocessEnv,
  loadEnvSafely,
  validateApiUrl,
  emitAlert,
  createAlert,
} from "./security.js";
export {
  readServerConfig,
  parseArgv,
  SERVER_NAME,
  SERVER_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
} from "./config.js";
export type {
  Note,
  WriteNoteResult,
  SearchNoteResult,
  DeleteNoteResult,
  ToolDefinition,
  ToolInputSchema,
  ToolCallResult,
  ToolRuntimeHooks,
  ProgressReporter,
  SecurityAlert,
  SecuritySeverity,
  SanitizedEnv,
  SafeEnvLoadResult,
  ServerConfig,
} from "./types.js";
