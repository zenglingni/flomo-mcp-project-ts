#!/usr/bin/env node
/**
 * @file mcp-sdk-client.ts
 * @desc 演示 / 联调客户端（基于官方 SDK，通过 stdio 拉起 MCP Server 子进程）。
 *
 * 作用：不装任何 MCP Host，也能用一条命令验证"服务端真的能起、握手真的能过、
 * 四个工具真的能串成一条链路"。
 *
 * 与 Python 版 `src/agent_client.py` 的差异：这里没有 LLM，
 * 只做**确定性**的工具调用演示，因此适合本地手工联调和 CI 冒烟。
 *
 * 安全设计（对齐 Python 版 agent_client 的进程防护思路）：
 * 1. 用 `loadEnvSafely` 读取 `.env`：若文件被换成符号链接，拒绝加载并输出 SECURITY_ALERT；
 * 2. 拉起子进程前调用 `sanitizeSubprocessEnv`：剥离代理 / 动态库 / 解释器注入变量，
 *    并顺手带走子进程不需要的模型 Key（最小权限）。
 *
 * 默认地址是 `https://mock.test`（Mock 分支），**不会**往真实 flomo 账号写脏数据；
 * 要真写时显式传 `--api-url=<真实 IWH 地址>`。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

import { parseArgv } from "./config.js";
import { loadEnvSafely, sanitizeSubprocessEnv } from "./security.js";

/** 演示默认使用的 mock 地址：写入走本地短路，不触网。 */
const DEFAULT_DEMO_API_URL = "https://mock.test";

/** 整轮演示的兜底超时（毫秒），防止子进程卡死把终端挂住。 */
const DEMO_TIMEOUT_MS = 15_000;

/**
 * 打印工具调用结果（成功与失败分开显示，失败时保留 isError 标记）。
 *
 * @param label 调用标识
 * @param result SDK 返回的 callTool 结果
 */
function printCallResult(label: string, result: unknown): void {
  const record = result as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = record.content?.[0]?.text ?? "(空结果)";
  const prefix = record.isError ? "❌" : "✅";
  console.log(`${prefix} ${label}: ${text}`);
}

/**
 * 主流程：加载配置 → 拉起子进程 → 握手 → 遍历四个工具。
 *
 * @returns 无；所有结果打印到 stdout
 */
async function main(): Promise<void> {
  // ---- 1. 配置：显式命令行 > .env（安全加载） > mock 兜底 ----
  const args = parseArgv(process.argv.slice(2));
  loadEnvSafely(path.join(process.cwd(), ".env"));

  const apiUrl = args["api-url"] ?? process.env.FLOMO_API_URL ?? DEFAULT_DEMO_API_URL;
  if (!process.env.FLOMO_API_URL && !args["api-url"]) {
    console.log(`ℹ️ 未显式配置 FLOMO_API_URL，演示使用 ${DEFAULT_DEMO_API_URL}（Mock 分支，不触网）`);
  }

  // ---- 2. 子进程环境净化：只带必要变量，注入本次演示的地址 ----
  const { env } = sanitizeSubprocessEnv(process.env);
  env.FLOMO_API_URL = apiUrl;

  const serverEntry = path.join(process.cwd(), "build", "src", "mcp-sdk-server.js");
  const transport = new StdioClientTransport({
    command: process.execPath, // 用当前解释器绝对路径，避免 PATH 里同名 node 抢占
    args: [serverEntry],
    env,
    stderr: "inherit", // 子进程 stderr 直接透传，方便看 SECURITY_ALERT 与服务端日志
  });

  const client = new Client(
    { name: "flomo-mcp-demo-client", version: "2.0.0" },
    { capabilities: {} },
  );

  // 超时兜底：任何一步卡住都强制关链路退出，避免 CI 里静默挂 15 分钟
  const timer = setTimeout(() => {
    console.error(`⏰ 演示超时（${DEMO_TIMEOUT_MS}ms），强制关闭传输层`);
    void transport.close().finally(() => process.exit(1));
  }, DEMO_TIMEOUT_MS);

  try {
    await client.connect(transport);
    console.log("✅ MCP Client 已连接");

    // ---- 3. tools/list：验证工具清单 ----
    const { tools } = await client.listTools();
    console.log(`\n📋 已加载 ${tools.length} 个工具：`);
    for (const tool of tools) {
      console.log(`- ${tool.name}: ${tool.description}`);
    }

    // ---- 4. 业务链路：写 → 搜 → 读 → 删 → 再搜 ----
    console.log("\n🔧 write_note");
    printCallResult(
      "write_note",
      await client.callTool({
        name: "write_note",
        arguments: { content: "TS flomo-mcp 演示笔记 #MCP" },
      }),
    );

    console.log("\n🔧 search_note");
    printCallResult(
      "search_note",
      await client.callTool({ name: "search_note", arguments: { keyword: "MCP" } }),
    );

    console.log("\n🔧 read_note");
    printCallResult(
      "read_note",
      await client.callTool({ name: "read_note", arguments: { id: 1 } }),
    );

    console.log("\n🔧 delete_note");
    printCallResult(
      "delete_note",
      await client.callTool({ name: "delete_note", arguments: { id: 2 } }),
    );

    // 删除后再搜：命中数必须减少，用于证明"真删除"而不是"只回文案"
    console.log("\n🔧 search_note（删除后复查）");
    printCallResult(
      "search_note",
      await client.callTool({ name: "search_note", arguments: { keyword: "生活" } }),
    );

    // ---- 5. 错误分支演示：权限不足会以 isError 返回，连接不会断 ----
    console.log("\n🔧 delete_note（权限不足分支）");
    printCallResult(
      "delete_note",
      await client.callTool({ name: "delete_note", arguments: { id: 3 } }),
    );
  } finally {
    clearTimeout(timer);
    await transport.close();
    console.log("\n🔌 传输层已关闭");
  }
}

main().catch((error: unknown) => {
  console.error("❌ 客户端异常:", error instanceof Error ? error.message : error);
  process.exit(1);
});
