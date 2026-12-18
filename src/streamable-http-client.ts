#!/usr/bin/env node
/**
 * @file streamable-http-client.ts
 * @desc Streamable HTTP 演示客户端（对应 Python 版 `streamable_http/client.py`）。
 *
 * 演示目标：证明"服务端形态"真的成立，而不是只停留在配置层面。
 *
 * - `/mcp/stream`：`write_note` / `search_note`，SSE 流式；
 *   传 `onprogress` 即订阅进度（服务端逐条推送），不传则只收最终结果；
 * - `/mcp/json`：`read_note` / `delete_note`，`application/json` 一次性返回。
 *
 * 两个端点都是**无状态**服务端（不下发 `mcp-session-id`），
 * 因此每次调用都可以独立建连、用完即关，不存在"会话过期要重连"的问题。
 *
 * 为什么必须两个端点都接：
 * 服务端把四个工具拆到了两个端点，单看任意一个端点的 `tools/list` 都只有两个工具。
 * 真实 MCP Host 集成时同样需要把两份清单合并后再展示给模型。
 *
 * 运行前先在另一个终端启动服务端：
 * ```bash
 * npm run build
 * FLOMO_API_URL=https://mock.test npm run start:http
 * npm run client:http
 * ```
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { parseArgv } from "./config.js";

/** 默认流式端点地址。 */
const DEFAULT_STREAM_URL = "http://127.0.0.1:8766/mcp/stream";

/** 默认 JSON 端点地址。 */
const DEFAULT_JSON_URL = "http://127.0.0.1:8766/mcp/json";

/** 单次请求超时（毫秒）。 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 打印一条工具调用的文本结果。
 *
 * @param label  调用标识
 * @param result SDK 返回的 callTool 结果
 */
function printResult(label: string, rawResult: unknown): void {
  // SDK 的返回类型是联合体（可能只有 toolResult），这里收窄成"文本内容块"再打印
  const result = rawResult as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = result.content?.[0]?.text ?? "(空结果)";
  console.log(`   ${result.isError ? "❌" : "✅"} ${label} -> ${text}`);
}

/**
 * 建立一次会话：传输 → 会话 → initialize 握手，退出时自动关闭。
 *
 * 每次调用都独立建连（无状态服务端不需要保持连接），
 * 这顺带验证了"任意请求都能独立完成握手 + 调用"。
 *
 * @param url 端点地址
 * @param task 拿到已握手的 Client 后要执行的逻辑
 * @returns task 的返回值
 */
async function withSession<T>(
  url: string,
  task: (client: Client) => Promise<T>,
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client(
    { name: "flomo-http-demo-client", version: "2.0.0" },
    { capabilities: {} },
  );

  await client.connect(transport);
  try {
    return await task(client);
  } finally {
    // 关闭时 SDK 会顺带结束 SSE 连接；无状态服务端没有会话需要删除
    await client.close();
  }
}

/**
 * 主流程：先走流式端点（写 + 搜），再走 JSON 端点（读 + 删）。
 *
 * 顺序是刻意安排的：写和搜必须发生在读和删之前，否则删除目标不存在；
 * 且两个端点共用同一份进程内库，跨端点才能串起"写→搜→读→删"。
 *
 * @param streamUrl 流式端点地址
 * @param jsonUrl   JSON 端点地址
 */
async function run(streamUrl: string, jsonUrl: string): Promise<void> {
  console.log("[1] 流式端点（SSE，按需订阅进度）");
  await withSession(streamUrl, async (client) => {
    const { tools } = await client.listTools();
    console.log(`   tools -> ${tools.map((tool) => tool.name).join(", ")}`);

    // 订阅进度：SDK 会自动附带 progressToken，服务端逐条推送 1/3、2/3、3/3
    const written = await client.callTool(
      { name: "write_note", arguments: { content: "Streamable HTTP 写入 #AI" } },
      undefined,
      {
        timeout: REQUEST_TIMEOUT_MS,
        onprogress: (progress) => {
          console.log(
            `   · 进度 ${progress.progress}/${progress.total ?? "-"} ${progress.message ?? ""}`,
          );
        },
      },
    );
    printResult("write_note", written);

    const searched = await client.callTool(
      { name: "search_note", arguments: { keyword: "AI" } },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    printResult("search_note", searched);
  });

  console.log("\n[2] JSON 端点（application/json，一次性返回）");
  await withSession(jsonUrl, async (client) => {
    const { tools } = await client.listTools();
    console.log(`   tools -> ${tools.map((tool) => tool.name).join(", ")}`);

    // JSON 端点即使订阅进度也收不到帧（没有 SSE 通道承载通知）
    const read = await client.callTool(
      { name: "read_note", arguments: { id: 1 } },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    printResult("read_note", read);

    const deleted = await client.callTool(
      { name: "delete_note", arguments: { id: 2 } },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    printResult("delete_note", deleted);
  });
}

const args = parseArgv(process.argv.slice(2));
await run(
  args["stream-url"] ?? DEFAULT_STREAM_URL,
  args["json-url"] ?? DEFAULT_JSON_URL,
).catch((error: unknown) => {
  console.error(
    "\n❌ 客户端异常（请确认服务端已启动）:",
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
