#!/usr/bin/env node
/**
 * @file streamable-http-server.ts
 * @desc Controller 层（Streamable HTTP 传输，无状态 + 按工具分流响应形态）。
 *
 * 对应 Python 版 `streamable_http/server.py`，本文档结构与它的模块 docstring 对齐。
 *
 * ## 为什么是两个端点
 * MCP 的"是否用 SSE 流式返回"在官方 SDK 里是 **transport 级配置**
 * （`enableJsonResponse`），无法在单次请求里按工具切换。想要
 * "写/搜走 SSE、读/删走 JSON"，只能起两个端点，各自一套 transport 配置。
 *
 * | 端点 | 工具 | 响应形态 |
 * | :--- | :--- | :--- |
 * | `POST /mcp/stream` | `write_note` / `search_note` | `text/event-stream`（进度帧 + 结果帧） |
 * | `POST /mcp/json` | `read_note` / `delete_note` | `application/json`（一次性） |
 *
 * 代价是"工具清单被拆到两个端点"：调用方必须合并两个端点的 `tools/list`
 * 才能看到完整能力。这是配置粒度带来的结构性约束，不是实现疏漏。
 *
 * ## "无状态"的确切含义
 * `sessionIdGenerator` 不提供（stateless）：
 * - 协议层不保存会话，响应头不会出现 `mcp-session-id`；
 * - 不维护独立的 GET 推送流（GET 直接 405），服务端无法主动下发消息；
 * - 每个 POST 独立完成握手 + 调用，任意实例都能处理任意请求，便于水平扩容。
 * 注意"无状态"只描述**传输层**：业务状态（笔记数据）仍在进程内的
 * `FlomoClient` 共享库里，多副本部署时必须换成外部存储。
 *
 * ## 按需进度
 * 工具内部通过 `reportProgress` 上报阶段。是否真的产生进度帧取决于客户端有没有"订阅"：
 * - 请求带 `_meta.progressToken` → 逐条推送 `notifications/progress`，最后才是结果帧；
 * - 没带 → 不产生任何帧，响应里只有结果（省流量也省解析开销）。
 * JSON 端点没有 SSE 通道，即使客户端订阅也收不到进度帧。
 *
 * ## 错误语义
 * 参数校验失败 / 业务异常 / 未配置地址统一变成 `isError: true` 的**工具结果**；
 * 只有传输层故障（非法 JSON、方法不支持、路径不存在）才返回 **JSON-RPC 错误**。
 * 区别很关键：`isError` 能让模型看到原因并自我纠错，JSON-RPC 错误会让 ReAct 循环中断。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";

import { readServerConfig, SERVER_NAME, SERVER_VERSION } from "./config.js";
import {
  executeTool,
  JSON_TOOL_NAMES,
  selectToolDefinitions,
  STREAM_TOOL_NAMES,
} from "./tool-registry.js";
import type { ToolRuntimeHooks } from "./types.js";

/** 流式端点路径（测试与客户端都复用该常量，避免"改了服务端忘改调用方"）。 */
export const STREAM_PATH = "/mcp/stream";

/** JSON 端点路径。 */
export const JSON_PATH = "/mcp/json";

/** JSON-RPC 错误码（仅传输层使用）。 */
const JSON_RPC_ERRORS = {
  /** 报文不是合法 JSON */
  PARSE_ERROR: -32700,
  /** 方法/路径不支持 */
  METHOD_NOT_ALLOWED: -32000,
} as const;

/** 一个端点的路由配置。 */
interface EndpointRoute {
  /** 该端点暴露的工具名 */
  toolNames: readonly string[];
  /** true → 一次性 JSON 响应；false → SSE 流式响应 */
  jsonResponse: boolean;
}

/** HTTP 服务配置。 */
export interface FlomoHttpServerOptions {
  /** flomo 地址（未校验，工具调用时才校验） */
  apiUrl: string;
}

/** 已启动的 HTTP 服务句柄。 */
export interface FlomoHttpServerHandle {
  /** 底层 Node HTTP 服务实例（测试可直接 close） */
  server: Server;
  /** 实际监听端口（传入 0 时由系统分配，需从这里读取） */
  port: number;
  /** 流式端点完整地址 */
  streamUrl: string;
  /** JSON 端点完整地址 */
  jsonUrl: string;
  /** 优雅关闭（停止接收新连接并等待已有连接结束） */
  close(): Promise<void>;
}

/**
 * 创建一个已经注册好工具、但尚未连接 transport 的 MCP Server。
 *
 * @param apiUrl       flomo 地址
 * @param toolNames    该端点暴露的工具名
 * @param jsonResponse 是否使用一次性 JSON 响应（true 时不产生任何进度帧）
 * @returns 已注册 handlers 的 MCP Server 实例
 */
function createEndpointServer(
  apiUrl: string,
  toolNames: readonly string[],
  jsonResponse: boolean,
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  const tools = selectToolDefinitions(toolNames);

  // ---- tools/list：只报本端点的工具（"工具被拆到两个端点"的可见证据） ----
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  // ---- tools/call：按需推送进度，其余交给统一执行入口 ----
  server.setRequestHandler(
    CallToolRequestSchema,
    async (request, extra): Promise<CallToolResult> => {
      const progressToken = extra._meta?.progressToken;
      // 只有"客户端订阅了进度"且"走的是 SSE 端点"才真的发送通知帧
      const shouldReport = !jsonResponse && progressToken !== undefined;

      const hooks: ToolRuntimeHooks = {
        reportProgress: async (progress, total, message) => {
          if (!shouldReport) {
            // 静默丢弃：这对应 Python 端"没有 progressToken 时 report_progress 直接返回"
            return;
          }
          await extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken, progress, total, message },
          });
        },
      };

      const { name, arguments: args } = request.params;
      const result = await executeTool(apiUrl, name, args, hooks);
      return result as CallToolResult;
    },
  );

  return server;
}

/**
 * 读取请求体并解析为 JSON。
 *
 * @param req 原始请求
 * @returns 解析后的对象；空体返回 undefined
 * @throws Error 报文不是合法 JSON
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return undefined;
  }
  return JSON.parse(raw) as unknown;
}

/**
 * 发送 JSON 响应（用于传输层错误，不参与 MCP 工具语义）。
 *
 * @param res    Node 响应对象
 * @param status HTTP 状态码
 * @param body   响应体
 */
function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * 发送 JSON-RPC 错误响应。
 *
 * @param res     Node 响应对象
 * @param status  HTTP 状态码
 * @param id      请求 ID（无法解析时为 null）
 * @param code    JSON-RPC 错误码
 * @param message 错误描述
 */
function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  id: number | string | null,
  code: number,
  message: string,
): void {
  sendJsonResponse(res, status, { jsonrpc: "2.0", id, error: { code, message } });
}

/**
 * 处理一次 MCP POST 请求：为它单独创建 server + transport（无状态）。
 *
 * 为什么每个请求都新建：无状态模式下 transport 不保存会话，
 * 复用同一个 transport 实例反而会把并发请求的消息流串在一起。
 *
 * @param req     原始请求
 * @param res     Node 响应对象
 * @param options 服务配置
 * @param route   端点路由配置
 */
async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  options: FlomoHttpServerOptions,
  route: EndpointRoute,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    // 非法 JSON 属于传输层故障，按规范返回 -32700
    sendJsonRpcError(res, 400, null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
    return;
  }

  const server = createEndpointServer(
    options.apiUrl,
    route.toolNames,
    route.jsonResponse,
  );
  const transport = new StreamableHTTPServerTransport({
    // 不提供 sessionIdGenerator：显式开启无状态模式
    sessionIdGenerator: undefined,
    // true → 一次性 application/json；false → text/event-stream
    enableJsonResponse: route.jsonResponse,
  });

  // 响应结束（或连接断开）后立刻回收，避免无状态模式下对象无限累积
  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * 创建一个 Streamable HTTP 服务（尚未 listen）。
 *
 * 路由规则：
 * - `POST /mcp/stream` → SSE 端点；
 * - `POST /mcp/json`   → JSON 端点；
 * - `GET|DELETE` 上述路径 → 405（无状态端点不提供独立推送流与会话终止）；
 * - 其它路径 → 404。
 *
 * @param options 服务配置
 * @returns Node HTTP 服务实例
 */
export function createFlomoHttpServer(
  options: FlomoHttpServerOptions,
): Server {
  const routes = new Map<string, EndpointRoute>([
    [STREAM_PATH, { toolNames: STREAM_TOOL_NAMES, jsonResponse: false }],
    [JSON_PATH, { toolNames: JSON_TOOL_NAMES, jsonResponse: true }],
  ]);

  return createServer((req, res) => {
    // url 只用来取 pathname，主机名无关紧要，用固定基址避免解析异常
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const route = routes.get(pathname);

    if (!route) {
      sendJsonRpcError(res, 404, null, JSON_RPC_ERRORS.METHOD_NOT_ALLOWED, `Not found: ${pathname}`);
      return;
    }

    if (req.method !== "POST") {
      // 无状态端点不支持 GET 推送流与 DELETE 会话终止
      sendJsonRpcError(
        res,
        405,
        null,
        JSON_RPC_ERRORS.METHOD_NOT_ALLOWED,
        `Method not allowed: ${req.method}（无状态端点仅支持 POST）`,
      );
      return;
    }

    void handleMcpPost(req, res, options, route).catch((error: unknown) => {
      /* v8 ignore start -- 防御分支：SDK 内部未预期异常才会进入，正常协议交互无法构造 */
      if (!res.headersSent) {
        sendJsonResponse(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: `Internal error: ${error instanceof Error ? error.message : String(error)}`,
          },
        });
        return;
      }
      res.end();
      /* v8 ignore stop */
    });
  });
}

/**
 * 启动服务并等待监听成功。
 *
 * @param options 服务配置 + 监听参数
 * @returns 已启动的服务句柄（含实际端口与两个端点地址）
 */
export async function startFlomoHttpServer(
  options: FlomoHttpServerOptions & {
    host: string;
    port: number;
    logLevel?: string;
  },
): Promise<FlomoHttpServerHandle> {
  const server = createFlomoHttpServer({ apiUrl: options.apiUrl });

  await new Promise<void>((resolve, reject) => {
    // 监听失败（端口占用等）必须 reject，否则主流程会一直等下去
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  const base = `http://${options.host}:${port}`;

  return {
    server,
    port,
    streamUrl: `${base}${STREAM_PATH}`,
    jsonUrl: `${base}${JSON_PATH}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** 判断是否被直接执行（被 import 时只导出工厂函数，不监听端口）。 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

/* v8 ignore start -- 进程入口分支：以 `node xxx.js` 运行时才执行，测试进程内无法触发 */
if (invokedDirectly) {
  const config = readServerConfig();
  startFlomoHttpServer({
    apiUrl: config.apiUrl,
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
  })
    .then((handle) => {
      // 服务端日志一律走 stderr：stdout 留给协议报文（HTTP 模式下虽不冲突，但保持统一规范）
      process.stderr.write(
        [
          `✅ flomo MCP Server（Streamable HTTP，无状态）已启动`,
          `   流式端点（write/search）：${handle.streamUrl}`,
          `   JSON 端点（read/delete）：${handle.jsonUrl}`,
          "",
        ].join("\n"),
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `❌ HTTP 服务启动失败: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
/* v8 ignore stop */
