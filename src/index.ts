/**
 * @file index.ts
 * @desc 公共导出入口（库用法）。
 *
 * 把"可复用的能力"显式导出：Service 层、工具契约与执行入口、安全基线、配置解析。
 * 入口脚本（`mcp-sdk-server.ts` 等）只负责传输，不作为库导出，
 * 避免引用方误把某个传输层当成唯一实现。
 */
// ---- Service 层：笔记读写与共享内存库（含测试/样本用的重置与注入能力）----
export { FlomoClient, SEED_NOTES, MOCK_API_URL_MARKER } from "./flomo.js";

// ---- Controller 层：工具契约、按端点筛选、统一 Service 出口与执行分发 ----
// 引用方若想复用"与协议层完全一致"的校验与异常语义，应调 executeTool 而不是自己 switch
export {
  TOOL_DEFINITIONS,
  STREAM_TOOL_NAMES,
  JSON_TOOL_NAMES,
  selectToolDefinitions,
  getClient,
  executeTool,
} from "./tool-registry.js";

// ---- 安全基线：注入变量清单、告警码、环境净化、.env 安全加载、地址校验 ----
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

// ---- 配置解析：argv / env 归一化（纯函数，可直接单测）----
export {
  readServerConfig,
  parseArgv,
  SERVER_NAME,
  SERVER_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
} from "./config.js";

// ---- 类型契约：引用方实现自定义传输/存储时按这些接口对齐即可 ----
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
