/**
 * @file types.ts
 * @desc 全项目共享的 TypeScript 类型定义（单一事实来源）。
 *
 * 设计意图：
 * 1. **契约集中**：Service 层返回结构、MCP 工具定义、安全告警、运行时配置都定义在这里，
 *    避免 Controller / Transport / 测试各自声明一份"看起来一样"的类型而逐渐漂移。
 * 2. **零运行时依赖**：本文件只包含 `interface` / `type`，编译后不产生任何 JS 代码，
 *    可以被任意层安全 import（包括不依赖 MCP SDK 的原生实现）。
 * 3. **与 Python 版一一对应**：Python 侧靠 dict / pydantic 隐式表达的结构，
 *    在 TS 侧全部显式建模，保证"重构后语义不丢"。
 */

// ============================================================================
// 1. 业务数据模型（对应 Python: src/flomo.py 的 _mock_database 元素结构）
// ============================================================================

/**
 * 一条笔记。
 *
 * 字段与 Python 版严格一致：`id` 为整数主键，`content` 为正文（可含 #标签），
 * `tag` 为归一化后的标签名。Python 用 `dict[str, Any]`，TS 用显式接口而不是 `any`，
 * 这样任何字段拼写错误都会在编译期暴露。
 */
export interface Note {
  /** 笔记唯一标识（正整数） */
  id: number;
  /** 笔记正文，可能包含 #标签 形式的原始文本 */
  content: string;
  /** 归一化标签（flomo 的 #tag 语义） */
  tag: string;
}

/**
 * `write_note` 的返回结构。
 *
 * - Mock 分支：`{ success: true, message: "mock写入成功" }`（无 rawResponse）
 * - 真实分支：额外带 `rawResponse`，保存 webhook 的响应原文，
 *   这是线上排查"笔记到底写没写进去"的唯一现场证据。
 */
export interface WriteNoteResult {
  /** 是否写入成功；失败会直接抛异常，因此这里恒为 true */
  success: boolean;
  /** 人类可读的结果描述，会被 Controller 拼进返回文本 */
  message: string;
  /** 仅真实 webhook 分支存在：服务端响应原文（不解析，原样透传） */
  rawResponse?: string;
}

/**
 * `search_note` 的返回结构。
 *
 * 注意 `data` 一定是数组而不是 undefined：Controller 会把它直接序列化进返回文本，
 * 若为 undefined 会让大模型读到 "undefined" 这种脏文本（Python 版用 `[]` 保证同一契约）。
 */
export interface SearchNoteResult {
  /** 本次检索使用的关键词（原样回传，便于调用方核对） */
  keyword: string;
  /** 命中条数，等于 `data.length` */
  total: number;
  /** 命中的笔记列表；未命中时为 `[]` */
  data: Note[];
}

/** `delete_note` 的返回结构：只关心"成功与否 + 文案"。 */
export interface DeleteNoteResult {
  /** 是否删除成功；失败会直接抛异常，因此这里恒为 true */
  success: boolean;
  /** 成功文案，Controller 只回传这一段（不额外包前缀，省 token） */
  message: string;
}

// ============================================================================
// 2. MCP 工具契约（对应 Python: FastMCP 由类型注解自动生成的 Tool 定义）
// ============================================================================

/** JSON Schema 中允许的属性类型子集：本项目的参数只有字符串与整数两种。 */
export type JsonSchemaPrimitiveType = "string" | "integer";

/** 单个工具参数的 JSON Schema 描述。 */
export interface JsonSchemaProperty {
  /** 参数类型 */
  type: JsonSchemaPrimitiveType;
  /** 给大模型看的字段说明（影响它生成参数的质量） */
  description: string;
}

/** 工具入参的整体 JSON Schema（固定为 object）。 */
export interface ToolInputSchema {
  /** 固定为 object：MCP 工具参数必须是对象 */
  type: "object";
  /** 参数名 → 参数描述 */
  properties: Record<string, JsonSchemaProperty>;
  /** 必填参数名列表；本项目的参数全部必填 */
  required: string[];
}

/**
 * 一个 MCP 工具的定义。
 *
 * 对齐 Python FastMCP 的三要素：`name` / `description` / `inputSchema`。
 * `description` 必须与 Python 版逐字一致——两个传输层（stdio / HTTP）都会断言这一点，
 * 否则模型看到的工具语义会随传输方式变化。
 */
export interface ToolDefinition {
  /** 工具名，也是 `tools/call` 的路由键 */
  name: string;
  /** 工具用途描述，直接进入 `tools/list` 响应 */
  description: string;
  /** 入参 JSON Schema */
  inputSchema: ToolInputSchema;
}

// ============================================================================
// 3. MCP 工具调用结果（对应 Python: FastMCP 的 isError 结果）
// ============================================================================

/** MCP 工具结果里的文本内容块。 */
export interface TextContent {
  /** 内容类型，本项目只用文本 */
  type: "text";
  /** 文本正文 */
  text: string;
}

/**
 * `tools/call` 的返回结构。
 *
 * 关键约定（与 Python 版一致）：**业务异常不抛到协议层**，而是放进 `isError: true`
 * 的结果里。这样大模型能看到失败原因并自我纠错，JSON-RPC 连接不会断。
 */
export interface ToolCallResult {
  /** 结果内容块数组；本项目恒为单个文本块 */
  content: TextContent[];
  /** true 表示工具执行失败（业务/参数/配置原因），不是协议错误 */
  isError?: boolean;
}

// ============================================================================
// 4. 安全基线（对应 Python: src/security.py）
// ============================================================================

/** 告警严重级别；当前只有 high（所有告警都是高危事件）。 */
export type SecuritySeverity = "high";

/**
 * 结构化安全告警。
 *
 * 字段固定为 code / severity / detail，便于 CI 日志检索与测试断言，
 * 不要让下游靠在字符串里做正则匹配。
 */
export interface SecurityAlert {
  /** 事件码，如 ENV_HIJACK_DROPPED / ENV_FILE_SYMLINK / UNSAFE_API_URL */
  code: string;
  /** 严重级别 */
  severity: SecuritySeverity;
  /** 事件细节（被剥离的变量名、被拒绝的路径或地址等） */
  detail: Record<string, unknown>;
}

/** `sanitizeSubprocessEnv` 的返回结构：净化后的环境副本 + 告警列表。 */
export interface SanitizedEnv {
  /** 可直接传给子进程的环境变量（值统一为字符串） */
  env: Record<string, string>;
  /** 本次净化过程中产生的告警（已同时写入 stderr） */
  alerts: SecurityAlert[];
}

/** `loadEnvSafely` 的返回结构。 */
export interface SafeEnvLoadResult {
  /** 是否真的加载了配置文件（文件不存在或为符号链接时为 false） */
  loaded: boolean;
  /** 本次加载过程中产生的告警 */
  alerts: SecurityAlert[];
}

// ============================================================================
// 5. 运行时配置（对应 Python: 模块级 api_url / uvicorn 参数）
// ============================================================================

/** 服务端运行时配置。 */
export interface ServerConfig {
  /** flomo IWH Webhook 地址或 mock 地址；为空表示"未配置" */
  apiUrl: string;
  /** HTTP 服务监听地址；默认仅本机回环，避免把写库能力暴露到内网 */
  host: string;
  /** HTTP 服务监听端口 */
  port: number;
  /** 日志级别（仅 HTTP 服务使用） */
  logLevel: string;
}

// ============================================================================
// 6. 工具运行时钩子（进度上报）
// ============================================================================

/**
 * 进度上报函数签名。
 *
 * 只在 Streamable HTTP 的 SSE 端点上真正产生效果：
 * - 客户端订阅了进度（请求带 `_meta.progressToken`）→ 逐条推送 `notifications/progress`；
 * - 客户端没订阅 / 走 JSON 端点 → 服务端不产生任何帧。
 *
 * @param progress 当前步数（从 1 开始）
 * @param total    总步数
 * @param message  阶段描述
 */
export type ProgressReporter = (
  progress: number,
  total: number,
  message: string,
) => void | Promise<void>;

/** 工具执行时可选的运行时钩子集合。 */
export interface ToolRuntimeHooks {
  /** 阶段进度上报；未传时工具内部不会产生任何进度帧 */
  reportProgress?: ProgressReporter;
}
