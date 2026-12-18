#!/usr/bin/env node
/**
 * @file mcp-raw-server.ts
 * @desc Controller 层（stdio 传输，零依赖原生实现）。
 *
 * 与 `mcp-sdk-server.ts` 的区别只有一处：**不依赖官方 SDK**。
 * 手动 `readline` 读 stdin、手动拼装 JSON-RPC 2.0 响应、手动维护状态机。
 * 目的是证明"协议本身可以被完全掌控"：一旦 SDK 出现兼容性缺陷或内存泄漏，
 * 有能力直接接手底层协议。
 *
 * 复用关系：
 * - 工具契约来自 `tool-registry.TOOL_DEFINITIONS`；
 * - 业务分发来自 `tool-registry.executeTool`。
 * 因此原生实现与 SDK 实现的行为**天然一致**，不会出现"两个服务端返回文案不同"的问题。
 *
 * 三条铁律：
 * 1. 报文必须单行，且以 `\n` 结尾（对端按行切割）；
 * 2. 日志绝不能走 `console.log`（stdout 是协议通道），必须走 stderr；
 * 3. 没有 `id` 的报文是通知，不能回响应。
 */
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";

import { readServerConfig, SERVER_NAME, SERVER_VERSION } from "./config.js";
import { executeTool, TOOL_DEFINITIONS } from "./tool-registry.js";

/** JSON-RPC 2.0 错误码（与规范一致）。 */
const JSON_RPC_ERRORS = {
  /** 报文不是合法 JSON */
  PARSE_ERROR: -32700,
  /** 方法未实现 */
  METHOD_NOT_FOUND: -32601,
} as const;

/** JSON-RPC 请求报文结构。 */
interface JsonRpcRequest {
  /** 协议版本，固定 "2.0" */
  jsonrpc: string;
  /** 请求 ID；通知报文没有该字段 */
  id?: number | string;
  /** 方法名 */
  method: string;
  /** 方法参数 */
  params?: unknown;
}

/** JSON-RPC 响应报文结构。 */
interface JsonRpcResponse {
  /** 协议版本 */
  jsonrpc: "2.0";
  /** 与请求对应的 ID；无法解析请求时为 null */
  id: number | string | null;
  /** 成功结果 */
  result?: unknown;
  /** 失败错误 */
  error?: { code: number; message: string };
}

/** 路由需要的运行时上下文。 */
export interface RawServerContext {
  /** flomo 地址（未校验，工具调用时才校验） */
  apiUrl: string;
}

/**
 * 可注入的运行时 IO。
 *
 * 可测试性改造：默认用 `process.stdin` / `process.stdout` / `process.stderr`，
 * 单测可以传入内存流，从而**不抢占测试进程的标准输入**（否则 vitest 会挂住）。
 */
export interface RawServerIo {
  /** 报文输入流，默认 `process.stdin` */
  input?: NodeJS.ReadableStream;
  /** 协议报文输出函数，默认写 `process.stdout` */
  write?: (chunk: string) => void;
  /** 日志输出函数，默认写 `process.stderr` */
  log?: (chunk: string) => void;
}

/** 默认的报文输出：写 stdout（协议通道）。 */
const defaultWrite = (chunk: string): void => {
  process.stdout.write(chunk);
};

/** 默认的日志输出：写 stderr（绝不能污染 stdout）。 */
const defaultLog = (chunk: string): void => {
  process.stderr.write(chunk);
};

/**
 * 把响应写成一行 JSON。
 *
 * @param response 待发送的 JSON-RPC 响应
 * @param write    输出函数（默认 stdout）
 */
function sendResponse(
  response: JsonRpcResponse,
  write: (chunk: string) => void = defaultWrite,
): void {
  write(`${JSON.stringify(response)}\n`);
}

/**
 * 发送 JSON-RPC 错误响应。
 *
 * @param id      请求 ID（无法解析时为 null）
 * @param code    错误码
 * @param message 错误描述
 * @param write   输出函数（默认 stdout）
 */
function sendError(
  id: number | string | null,
  code: number,
  message: string,
  write: (chunk: string) => void = defaultWrite,
): void {
  sendResponse({ jsonrpc: "2.0", id, error: { code, message } }, write);
}

/**
 * 处理一条 JSON-RPC 报文（纯函数化，便于单测直接调用）。
 *
 * 路由顺序严格遵循 MCP 生命周期：
 * `initialize` → `notifications/initialized` → `tools/list` / `tools/call`。
 *
 * @param context  运行时上下文
 * @param request  已解析的请求报文
 * @param reply    响应发送函数（默认写 stdout；单测可注入收集器）
 */
export async function handleRequest(
  context: RawServerContext,
  request: JsonRpcRequest,
  reply: (response: JsonRpcResponse) => void = sendResponse,
  log: (chunk: string) => void = defaultLog,
): Promise<void> {
  const { id, method, params } = request;

  // ---- 路由 1：握手 ----
  if (method === "initialize") {
    // initialize 一定是带 id 的请求；万一被当成通知发来，也不能回包
    if (id !== undefined) {
      reply({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
    }
    return;
  }

  // ---- 路由 2：初始化完成通知（无 id，不需要回复） ----
  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  // ---- 路由 3：业务请求必须带 id，否则无法配对 ----
  if (id === undefined) {
    log(`⚠️ 收到无法配对的报文（缺少 id）：${method}\n`);
    return;
  }

  if (method === "tools/list") {
    reply({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOL_DEFINITIONS },
    });
    return;
  }

  if (method === "tools/call") {
    const payload = (params ?? {}) as { name?: unknown; arguments?: unknown };
    const toolName = typeof payload.name === "string" ? payload.name : "";
    // 业务失败不返回 JSON-RPC error，而是 isError 结果（与 SDK 实现保持一致）
    const result = await executeTool(context.apiUrl, toolName, payload.arguments);
    reply({ jsonrpc: "2.0", id, result });
    return;
  }

  // ---- 路由 4：未实现的方法 ----
  reply({
    jsonrpc: "2.0",
    id,
    error: {
      code: JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      message: `Method not found: ${method}`,
    },
  });
}

/**
 * 启动原生 stdio 服务：逐行读取报文并分发。
 *
 * @param context 运行时上下文（默认从命令行 / 环境变量解析地址）
 * @param io      可注入的输入输出（默认走进程标准流；单测传内存流）
 */
export function startRawServer(
  context: RawServerContext = { apiUrl: readServerConfig().apiUrl },
  io: RawServerIo = {},
): void {
  const write = io.write ?? defaultWrite;
  const log = io.log ?? defaultLog;
  const input = io.input ?? process.stdin;

  const reader = readline.createInterface({
    input,
    // 输出不交给 readline：我们自己往 stdout 写协议报文，避免它插入额外字符
    output: undefined,
    terminal: false,
  });

  reader.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      // 解析失败返回标准 -32700；此时无法知道请求 id，按规范填 null
      sendError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error", write);
      return;
    }

    // 不 await：允许客户端连续发送多条请求（stdio 是并发管道，不是串行 RPC）
    void handleRequest(context, request, (response) => sendResponse(response, write), log).catch(
      (error: unknown) => {
        // handleRequest 内部已降级业务异常；走到这里说明是代码缺陷，写 stderr 留证据
        log(`❌ 处理报文失败: ${error instanceof Error ? error.message : String(error)}\n`);
      },
    );
  });

  log("✅ Raw MCP Server 已启动，正在监听 Stdio...\n");
}

/** 判断是否被直接执行（被 import 时不启动 stdin 监听）。 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

/* v8 ignore start -- 进程入口分支：以 `node xxx.js` 运行时才执行，测试进程内无法触发 */
if (invokedDirectly) {
  startRawServer();
}
/* v8 ignore stop */
