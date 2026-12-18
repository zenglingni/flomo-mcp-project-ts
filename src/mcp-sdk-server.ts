#!/usr/bin/env node
/**
 * @file mcp-sdk-server.ts
 * @desc Controller 层（stdio 传输，基于官方 SDK）。
 *
 * 职责：只做 MCP 协议解析与路由分发，业务语义全部来自 `tool-registry`。
 * 对应 Python 版 `src/server.py`（FastMCP + stdio）。
 *
 * 设计要点：
 * 1. 使用**低层 `Server`** 而不是高层 `McpServer`：本项目的工具契约是手写 JSON Schema，
 *    与 HTTP 端点、原生实现共用同一份 `TOOL_DEFINITIONS`，避免两套 Schema 各写一遍。
 * 2. 配置在**启动时读取一次**（对应 Python 的模块级 `api_url`）：
 *    这样运行期不会因为环境变量被篡改而悄悄切换写入地址。
 * 3. 本文件**不加载 `.env`**（与 Python 版一致）：服务端配置必须由 MCP Host 或启动命令显式注入，
 *    避免"仓库里的配置文件意外覆盖生产配置"。
 * 4. 入口用 `invokedDirectly` 守卫：被测试 import 时只导出工厂函数，不启动 stdin 监听。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";

import { readServerConfig, SERVER_NAME, SERVER_VERSION } from "./config.js";
import { executeTool, TOOL_DEFINITIONS } from "./tool-registry.js";

/** 服务端 capabilities 声明：只提供工具能力，不支持 resources / prompts。 */
const SERVER_CAPABILITIES = { tools: {} } as const;

/**
 * 创建一个已完成工具注册、但尚未连接传输层的 MCP Server 实例。
 *
 * @param apiUrl flomo 地址（未校验，工具调用时才校验）
 * @returns 已注册 `tools/list` 与 `tools/call` 的 Server 实例
 */
export function createFlomoServer(apiUrl: string): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: SERVER_CAPABILITIES },
  );

  // ---- 1. tools/list：把契约原样报给客户端 ----
  // 直接返回共享常量：任何传输层拿到的工具清单都完全一致
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  // ---- 2. tools/call：交给统一执行入口 ----
  // 注意：这里不做 try/catch —— `executeTool` 已经把业务异常降级成 isError 结果，
  // 因此协议连接不会因为工具失败而断开（这是 MCP 让模型自我纠错的关键）。
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const result = await executeTool(apiUrl, name, args);
    // 结构上与 SDK 的 CallToolResult 一致，显式断言是为了让错误在编译期暴露
    return result as CallToolResult;
  });

  return server;
}

/**
 * 以 stdio 传输启动服务（阻塞直到 stdin 关闭）。
 *
 * 可测试性改造：传输层可注入，单测传入 `InMemoryTransport` 即可验证
 * "启动函数真的把 Server 接到了传输层上"，而不必 spawn 子进程。
 *
 * @param apiUrl    flomo 地址；默认从命令行 / 环境变量解析
 * @param transport 传输层；默认 stdio
 * @returns 传输层关闭后 resolve
 */
export async function startStdioServer(
  apiUrl: string = readServerConfig().apiUrl,
  transport: Transport = new StdioServerTransport(),
): Promise<void> {
  const server = createFlomoServer(apiUrl);
  await server.connect(transport);
}

/**
 * 判断当前文件是否被 `node xxx.js` 直接执行（而不是被 import）。
 *
 * 没有这个守卫，测试 import 本模块时会立刻抢占 stdin，把测试进程挂住。
 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

/* v8 ignore start -- 进程入口分支：以 `node xxx.js` 运行时才执行，测试进程内无法触发 */
if (invokedDirectly) {
  startStdioServer().catch((error: unknown) => {
    // 启动失败必须写 stderr：stdout 是协议通道，写任何东西都会污染 JSON-RPC
    process.stderr.write(
      `❌ MCP Server 启动失败: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
/* v8 ignore stop */
