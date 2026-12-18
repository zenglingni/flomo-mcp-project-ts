/**
 * @file tool-registry.ts
 * @desc Controller 层：MCP 工具契约 + 统一执行入口（对应 Python 版 src/server.py）。
 *
 * 为什么把"工具定义 + 执行分发"单独抽一层：
 * 本项目有三套对外入口（SDK stdio、原生 JSON-RPC stdio、Streamable HTTP），
 * 如果每套都自己写一遍 switch，就会出现"某个入口忘了校验参数 / 忘了包装异常"的偏差。
 * 把契约与分发收口到这里后，各入口只需要负责**协议解析与传输**，
 * 业务语义只有一份实现，测试也只需要对着这一处断言。
 *
 * 三条不可动摇的约定（与 Python 版逐条对齐）：
 * 1. **配置与地址校验在 try 之外**：`未配置 FLOMO_API_URL` / `UNSAFE_API_URL`
 *    会以原始文本返回，不加 "Execution failed" 前缀 —— 让模型直接看到真实原因。
 * 2. **业务异常一律包装成 `Execution failed: <原因>`**：放进 `isError: true` 的结果里，
 *    由 MCP 框架转成工具错误，而不是 JSON-RPC 协议错误（协议错误会中断 ReAct 循环）。
 * 3. **异常原因必须透出**：只回一句 "Execution failed" 会让模型无从纠错，只能盲目重试。
 */
import { FlomoClient } from "./flomo.js";
import { validateApiUrl } from "./security.js";
import type {
  Note,
  ToolCallResult,
  ToolDefinition,
  ToolRuntimeHooks,
} from "./types.js";

// ============================================================================
// 1. 工具契约（name / description / inputSchema）
// ============================================================================

/**
 * 四个工具的完整定义。
 *
 * `description` 与 Python 版 FastMCP 生成的文本**逐字一致**：
 * HTTP 端点与 stdio 端点会对比这两份定义，任何措辞漂移都会让契约测试变红
 * —— 因为模型看到的工具语义不应该随传输方式改变。
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = Object.freeze<
  ToolDefinition[]
>([
  {
    name: "write_note",
    description: "Write note to flomo",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "笔记正文，可用 #标签 形式附带标签" },
      },
      required: ["content"],
    },
  },
  {
    name: "search_note",
    description: "Search notes in flomo",
    inputSchema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "检索词，正文或标签命中即算匹配" },
      },
      required: ["keyword"],
    },
  },
  {
    name: "read_note",
    description: "Read a specific note by ID",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "笔记 ID（整数）" },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_note",
    description: "Delete a note by ID",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "要删除的笔记 ID（整数）" },
      },
      required: ["id"],
    },
  },
]);

/**
 * 流式端点暴露的工具：写入与检索有"可观察阶段"，适合 SSE + 进度帧。
 */
export const STREAM_TOOL_NAMES: readonly string[] = Object.freeze([
  "write_note",
  "search_note",
]);

/**
 * JSON 端点暴露的工具：读 / 删是一次性语义，没有中间阶段可上报。
 */
export const JSON_TOOL_NAMES: readonly string[] = Object.freeze([
  "read_note",
  "delete_note",
]);

/**
 * 按工具名筛选工具定义（保持 `TOOL_DEFINITIONS` 的原始顺序）。
 *
 * @param names 允许暴露的工具名列表
 * @returns 过滤后的工具定义数组（新数组，不影响原常量）
 */
export function selectToolDefinitions(
  names: readonly string[],
): ToolDefinition[] {
  const allowed = new Set(names);
  return TOOL_DEFINITIONS.filter((tool) => allowed.has(tool.name));
}

// ============================================================================
// 2. 统一 Service 出口
// ============================================================================

/**
 * 统一的 Service 出口：配置校验 + 地址安全校验都收口在这里。
 *
 * 为什么所有工具都必须走这个函数：早期实现只有 `write_note` 检查了地址，
 * 导致"未配置时 write 报错、search 静默用空库"这类行为不一致。
 * 同时它也是地址劫持的唯一防线：`FLOMO_API_URL` 一旦被改成明文公网，
 * 四个工具会同时拒绝，而不是只有写入被拦。
 *
 * @param apiUrl 运行时地址（可能为空串，表示未配置）
 * @returns 绑定到已校验地址的 FlomoClient 实例（每次新建，无连接池状态）
 * @throws Error 未配置地址，或地址不满足 https / 本机回环约束
 */
export function getClient(apiUrl: string): FlomoClient {
  if (!apiUrl) {
    throw new Error("未配置 FLOMO_API_URL，请设置环境变量");
  }
  return new FlomoClient(validateApiUrl(apiUrl));
}

// ============================================================================
// 3. 参数读取与校验
// ============================================================================

/**
 * 把未知入参安全地当成对象读取。
 *
 * MCP 客户端传上来的 `arguments` 是 `unknown`（可能是 undefined、数组、字符串），
 * 直接取属性会抛 TypeError 或读到原型链上的东西，因此统一收窄成普通对象。
 *
 * @param args 原始入参
 * @returns 普通对象；非对象输入返回空对象
 */
function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return {};
}

/**
 * 读取必填字符串参数。
 *
 * @param args  原始入参
 * @param field 字段名
 * @returns 字符串取值（允许空串，空串交给 Service 做业务校验）
 * @throws Error 字段缺失或类型不是 string
 */
function readStringArg(args: unknown, field: string): string {
  const value = asRecord(args)[field];
  if (typeof value !== "string") {
    throw new Error(`${field} is required`);
  }
  return value;
}

/** 允许把 "12" 这类纯整数字符串当成整数（与 Python pydantic 的宽松模式对齐）。 */
const INTEGER_PATTERN = /^-?\d+$/;

/**
 * 读取必填整数参数。
 *
 * 类型不符时抛 `id must be a valid integer`：这段文本会原样出现在
 * `isError` 结果里，让模型知道"是参数类型错了"，而不是笼统的"执行失败"。
 *
 * @param args  原始入参
 * @param field 字段名
 * @returns 整数取值
 * @throws Error 字段缺失 / 非整数 / 非纯数字字符串
 */
function readIntegerArg(args: unknown, field: string): number {
  const value = asRecord(args)[field];

  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }

  // 部分 Host 会把 integer 参数序列化成字符串，这里做一次受控的宽松转换
  if (typeof value === "string" && INTEGER_PATTERN.test(value.trim())) {
    return Number(value.trim());
  }

  throw new Error(`${field} must be a valid integer`);
}

// ============================================================================
// 4. 结果构造
// ============================================================================

/**
 * 构造成功的工具结果（单个文本块）。
 *
 * @param text 返回给模型的文本
 * @returns MCP 工具结果
 */
function textResult(text: string): ToolCallResult {
  return { content: [{ type: "text", text }] };
}

/**
 * 把异常包装成 `isError` 工具结果。
 *
 * @param error 任意异常（Error / 字符串 / 未知值）
 * @returns 带 `Execution failed: <原因>` 文本的失败结果
 */
function failureResult(error: unknown): ToolCallResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `Execution failed: ${message}` }],
    isError: true,
  };
}

// ============================================================================
// 5. 统一执行入口
// ============================================================================

/**
 * 执行一次工具调用（三套传输层共用的唯一业务入口）。
 *
 * 阶段划分：
 * 1. `getClient` 在 try 之外 —— 配置/地址类错误不被打上 "Execution failed" 前缀；
 * 2. 进入 try 后依次做参数校验 → Service 调用 → 结果拼装；
 * 3. 任何异常都被降级成 `isError` 结果，**永不向协议层抛出**。
 *
 * @param apiUrl    运行时地址（未校验）
 * @param toolName  工具名（`tools/call` 的 params.name）
 * @param rawArgs   原始入参（`tools/call` 的 params.arguments）
 * @param hooks     可选运行时钩子（进度上报）
 * @returns 工具结果；失败时为 `isError: true`
 */
export async function executeTool(
  apiUrl: string,
  toolName: string,
  rawArgs: unknown,
  hooks: ToolRuntimeHooks = {},
): Promise<ToolCallResult> {
  // ---- 阶段 0：配置与地址校验（失败直接返回可读原因，不包装） ----
  let client: FlomoClient;
  try {
    client = getClient(apiUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: message }], isError: true };
  }

  try {
    switch (toolName) {
      case "write_note": {
        const content = readStringArg(rawArgs, "content");
        // 三个阶段与 Python 版对齐：1/3 校验、2/3 提交、3/3 完成
        await hooks.reportProgress?.(1, 3, "校验参数与配置");
        await hooks.reportProgress?.(2, 3, "提交到 flomo");
        const result = await client.writeNote(content);
        await hooks.reportProgress?.(3, 3, "写入完成");
        return textResult(`Write success: ${JSON.stringify(result)}`);
      }

      case "search_note": {
        const keyword = readStringArg(rawArgs, "keyword");
        // 检索有"开始 / 完成"两条可观察阶段
        await hooks.reportProgress?.(1, 2, "开始检索");
        const result = await client.searchNote(keyword);
        await hooks.reportProgress?.(2, 2, "检索完成");
        // 把命中的数据本体一起返回：只给条数的话，模型还得再调一次 read_note
        return textResult(
          `Found ${result.total} notes: ${JSON.stringify(result.data)}`,
        );
      }

      case "read_note": {
        const id = readIntegerArg(rawArgs, "id");
        const note: Note = await client.readNote(id);
        return textResult(`Note Details: ${JSON.stringify(note)}`);
      }

      case "delete_note": {
        const id = readIntegerArg(rawArgs, "id");
        const result = await client.deleteNote(id);
        // 只回文案而不是整个对象：删除语义对模型来说只有"成功与否"
        return textResult(result.message);
      }

      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  } catch (error) {
    return failureResult(error);
  }
}
