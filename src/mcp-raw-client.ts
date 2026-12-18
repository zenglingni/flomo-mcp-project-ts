#!/usr/bin/env node
/**
 * @file mcp-raw-client.ts
 * @desc 原生 JSON-RPC 调试客户端（不依赖官方 SDK）。
 *
 * 与 `mcp-sdk-client.ts` 的差异：这里**手工拼报文、手工解析响应**，
 * 因此能把"线上到底传了什么字节"直接打出来，是排查协议问题最快的手段。
 *
 * 实现要点：
 * 1. `pending` 映射表按请求 ID 挂起 Promise，响应到达时唤醒 —— 解决 stdio 上
 *    "响应顺序与请求顺序无关"的异步配对问题；
 * 2. 每条报文必须以 `\n` 结尾：对端 `readline` 是按行切割的；
 * 3. 子进程环境同样经过 `sanitizeSubprocessEnv` 净化（防代理 / 动态库 / 解释器注入）。
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import * as readline from "node:readline";

import { parseArgv } from "./config.js";
import { sanitizeSubprocessEnv } from "./security.js";

/** 演示默认使用的 mock 地址（写入走本地短路，不触网）。 */
const DEFAULT_DEMO_API_URL = "https://mock.test";

/** JSON-RPC 响应结构。 */
interface JsonRpcResponse {
  /** 协议版本 */
  jsonrpc: string;
  /** 与请求对应的 ID */
  id: number | string | null;
  /** 成功结果 */
  result?: unknown;
  /** 失败错误 */
  error?: { code: number; message: string };
}

/** 立即打印一条待发送/已接收报文（调试用）。 */
function logMessage(label: string, payload: unknown): void {
  console.log(`\n【${label}】`, JSON.stringify(payload));
}

/**
 * 创建一个原生 stdio 客户端。
 *
 * @param serverEntry 服务端入口 JS 路径
 * @param apiUrl      注入给子进程的 flomo 地址
 * @returns 客户端控制对象
 */
function createRawClient(serverEntry: string, apiUrl: string) {
  const { env } = sanitizeSubprocessEnv(process.env);
  env.FLOMO_API_URL = apiUrl;

  const child = spawn(process.execPath, [serverEntry], {
    cwd: process.cwd(),
    // stdin/stdout 必须是 pipe 才能承载协议；stderr 继承终端，方便看服务端日志
    stdio: ["pipe", "pipe", "inherit"],
    env,
  });

  let nextRequestId = 1;
  /** 请求 ID → 挂起的 Promise 回调；收到响应后立即删除，避免内存泄漏 */
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const reader = readline.createInterface({
    input: child.stdout,
    // 不交给 readline 输出：我们自己控制 stdout 的打印格式
    output: undefined,
    terminal: false,
  });

  reader.on("line", (line: string) => {
    if (!line.trim()) {
      return;
    }

    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      console.error("❌ JSON 解析失败，原始行：", line);
      return;
    }

    logMessage("← 收到服务端报文", message);

    // 只有带 id 且带 result/error 的才是响应；其余（服务端通知）直接打印不配对
    if (message.id === null || message.id === undefined) {
      return;
    }

    const callback = pending.get(Number(message.id));
    if (!callback) {
      return;
    }
    pending.delete(Number(message.id));

    if (message.error) {
      callback.reject(new Error(JSON.stringify(message.error)));
      return;
    }
    callback.resolve(message.result);
  });

  /**
   * 发送一次请求并等待响应。
   *
   * @param method JSON-RPC 方法名
   * @param params 参数
   * @returns 响应中的 result
   */
  const request = (method: string, params: unknown): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      const id = nextRequestId;
      nextRequestId += 1;

      const payload = { jsonrpc: "2.0", id, method, params };
      logMessage("→ 发送报文", payload);

      // 报文末尾必须换行，否则对端 readline 不会触发
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      pending.set(id, { resolve, reject });
    });
  };

  /**
   * 发送一次通知（无 id，不期待响应）。
   *
   * @param method JSON-RPC 方法名
   * @param params 参数
   */
  const notify = (method: string, params: unknown): void => {
    const payload = { jsonrpc: "2.0", method, params };
    logMessage("→ 发送通知", payload);
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  return { child, request, notify };
}

/**
 * 主流程：握手 → 列工具 → 依次调用四个工具。
 */
async function main(): Promise<void> {
  const args = parseArgv(process.argv.slice(2));
  const apiUrl = args["api-url"] ?? process.env.FLOMO_API_URL ?? DEFAULT_DEMO_API_URL;
  const serverEntry = path.join(process.cwd(), "build", "src", "mcp-raw-server.js");

  const client = createRawClient(serverEntry, apiUrl);

  try {
    console.log("===== 1. initialize 握手 =====");
    const initResult = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "raw-client", version: "2.0.0" },
    });
    logMessage("← initialize result", initResult);

    console.log("\n===== 2. notifications/initialized =====");
    client.notify("notifications/initialized", {});

    console.log("\n===== 3. tools/list =====");
    const toolsResult = (await client.request("tools/list", {})) as {
      tools: Array<{ name: string }>;
    };
    console.log(
      `共 ${toolsResult.tools.length} 个工具：${toolsResult.tools.map((t) => t.name).join(", ")}`,
    );

    console.log("\n===== 4. tools/call 业务链路 =====");
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "write_note", arguments: { content: "原生客户端写入 #RAW" } },
      { name: "search_note", arguments: { keyword: "RAW" } },
      { name: "read_note", arguments: { id: 1 } },
      { name: "delete_note", arguments: { id: 2 } },
      // 权限不足分支：服务端会返回 isError 结果，连接保持可用
      { name: "delete_note", arguments: { id: 3 } },
    ];

    for (const call of calls) {
      const result = (await client.request("tools/call", call)) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
      };
      const prefix = result.isError ? "❌" : "✅";
      console.log(`${prefix} ${call.name}: ${result.content[0]?.text ?? "(空)"}`);
    }
  } catch (error) {
    console.error("\n❌ 客户端捕获异常：", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    // 优雅退出：关闭 stdin 告知服务端结束，等服务端退出后再结束自身
    client.child.stdin.end();
    await new Promise<void>((resolve) => {
      client.child.once("close", (code) => {
        console.log(`\n🛑 MCP 服务子进程退出，代码：${code}`);
        resolve();
      });
    });
  }
}

main().catch((error: unknown) => {
  console.error("❌ 未捕获异常:", error);
  process.exit(1);
});
