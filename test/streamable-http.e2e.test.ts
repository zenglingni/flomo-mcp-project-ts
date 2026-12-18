/**
 * @file streamable-http.e2e.test.ts
 * @desc Streamable HTTP 传输的端到端测试（对应 Python 版 tests/test_streamable_http.py）。
 *
 * 被测实现：`src/streamable-http-server.ts`
 * - `POST /mcp/stream` → `write_note` / `search_note`：SSE 流式 + 按需进度；
 * - `POST /mcp/json`   → `read_note` / `delete_note`：`application/json` 一次性返回；
 * - 两个端点均无状态：不下发 `mcp-session-id`，不保存会话。
 *
 * 为什么起真实 HTTP 服务而不是直连 ASGI/内存：
 * 只有真实 HTTP 才能证明"响应媒体类型"（`text/event-stream` vs `application/json`）
 * 与分块传输真的生效；内存直连会把整个 SSE 响应缓冲成字符串，让流式断言假通过。
 *
 * 端口用 0 交给系统分配，避免与开发机上正在运行的服务冲突。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FlomoClient, SEED_NOTES } from "../src/flomo.js";
import {
  createFlomoHttpServer,
  JSON_PATH,
  STREAM_PATH,
  startFlomoHttpServer,
  type FlomoHttpServerHandle,
} from "../src/streamable-http-server.js";
import { TOOL_DEFINITIONS } from "../src/tool-registry.js";

/** 走 Mock 分支的地址（不触网）。 */
const MOCK_URL = "https://mock.test";

/** 请求超时（毫秒）：SSE 长连接必须有兜底，否则用例可能永久挂起。 */
const REQUEST_TIMEOUT_MS = 10_000;

/** 已启动的服务句柄（module 作用域：整个文件复用同一个服务）。 */
let handle: FlomoHttpServerHandle;

beforeAll(async () => {
  handle = await startFlomoHttpServer({
    apiUrl: MOCK_URL,
    host: "127.0.0.1",
    port: 0,
  });
});

afterAll(async () => {
  await handle.close();
});

beforeEach(() => {
  // 服务端与测试在同一进程，直接重置共享内存库即可实现用例间隔离
  FlomoClient.resetMockDatabase(SEED_NOTES);
});

/**
 * 建立一次会话并执行任务（每次独立建连：无状态服务端不需要保持连接）。
 *
 * @param url  端点地址
 * @param task 拿到已握手的 Client 后执行的逻辑
 * @returns task 的返回值
 */
async function withSession<T>(
  url: string,
  task: (client: Client) => Promise<T>,
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client(
    { name: "http-e2e-client", version: "2.0.0" },
    { capabilities: {} },
  );

  await client.connect(transport);
  try {
    return await task(client);
  } finally {
    await client.close();
  }
}

/**
 * 绕过 SDK 直接发原始 JSON-RPC 请求。
 *
 * 目的：SDK 会把 SSE 帧解析成对象，拿不到原始 `content-type`；
 * 而"哪个端点回 SSE、哪个回 JSON"必须看 HTTP 头才能证明。
 *
 * @param url     端点地址
 * @param payload JSON-RPC 报文
 * @returns 原始 HTTP 响应
 */
async function rawPost(url: string, payload: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // 官方客户端默认同时声明两种类型，裸 HTTP 断言媒体类型时也必须带上
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** 构造 initialize 请求体（无状态服务端同样要求先完成一次握手）。 */
function initializePayload(): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "probe", version: "1" },
    },
  };
}

/**
 * 取工具调用结果里的文本（断言辅助）。
 *
 * @param result SDK 返回的 callTool 结果
 * @returns 第一个文本块的正文
 */
function textOf(result: unknown): string {
  const record = result as { content?: Array<{ text?: string }> };
  return record.content?.[0]?.text ?? "";
}

describe("Streamable HTTP 服务端", () => {
  // ==========================================================================
  // 1. 静态契约：工具拆分且 Schema 与 stdio 版一致
  // ==========================================================================
  it("✅ 工具按端点拆分，且定义与 stdio 版逐字一致", async () => {
    const streamTools = await withSession(handle.streamUrl, async (client) =>
      (await client.listTools()).tools,
    );
    const jsonTools = await withSession(handle.jsonUrl, async (client) =>
      (await client.listTools()).tools,
    );

    expect(streamTools.map((tool) => tool.name)).toEqual(["write_note", "search_note"]);
    expect(jsonTools.map((tool) => tool.name)).toEqual(["read_note", "delete_note"]);

    // Schema 漂移会让模型生成错误参数，且在 HTTP 端点上很难靠肉眼发现
    const merged = new Map(
      [...streamTools, ...jsonTools].map((tool) => [tool.name, tool]),
    );
    expect(merged.size).toBe(TOOL_DEFINITIONS.length);
    for (const definition of TOOL_DEFINITIONS) {
      const actual = merged.get(definition.name);
      expect(actual?.description).toBe(definition.description);
      expect(actual?.inputSchema).toEqual(definition.inputSchema);
    }
  });

  // ==========================================================================
  // 2. 响应形态：write 走 SSE、read 走 JSON
  // ==========================================================================
  it("✅ 流式端点返回 text/event-stream 且包含进度帧", async () => {
    const initResponse = await rawPost(handle.streamUrl, initializePayload());
    expect(initResponse.status).toBe(200);
    // 无状态：响应头里不能出现会话 ID
    expect(initResponse.headers.get("mcp-session-id")).toBeNull();
    await initResponse.text();

    const response = await rawPost(handle.streamUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "write_note",
        arguments: { content: "媒体类型 #AI" },
        // _meta.progressToken 是客户端"订阅进度"的协议标志
        _meta: { progressToken: "p1" },
      },
    });

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    // 订阅了进度就必须收到 notifications/progress，否则"流式能力"没有证据
    expect(body).toContain("notifications/progress");
    expect(body).toContain("Write success");
  });

  it("✅ JSON 端点返回 application/json 且不混入通知帧", async () => {
    const initResponse = await rawPost(handle.jsonUrl, initializePayload());
    expect(initResponse.status).toBe(200);
    // 无状态：JSON 端点同样不下发会话 ID
    expect(initResponse.headers.get("mcp-session-id")).toBeNull();
    await initResponse.text();

    const response = await rawPost(handle.jsonUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_note", arguments: { id: 1 } },
    });

    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.text();
    expect(body).not.toContain("notifications");
    expect(body).toContain("Note Details");
  });

  it("✅ 非 POST 方法返回 405，未知路径返回 404", async () => {
    const notAllowed = await fetch(handle.streamUrl, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(notAllowed.status).toBe(405);

    const notFound = await rawPost(`http://127.0.0.1:${handle.port}/mcp/unknown`, {});
    expect(notFound.status).toBe(404);
  });

  // ==========================================================================
  // 3. 业务主链路：跨端点完成"写→搜→读→删→再搜"
  // ==========================================================================
  it("✅ 四个工具跨两个端点完成完整链路", async () => {
    const written = await withSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "write_note", arguments: { content: "Streamable #AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(written)).toContain("Write success");

    const searched = await withSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(searched)).toContain("Found 1 notes");

    const read = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: 1 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(read)).toContain("Note Details");

    const deleted = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "delete_note", arguments: { id: 2 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(deleted)).toBe("笔记 (ID: 2) 已成功删除");

    // 再搜"生活"（原本命中 id=2）：0 条证明删除真的写进了共享内存库
    const gone = await withSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "生活" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(gone)).toContain("Found 0 notes");
  });

  // ==========================================================================
  // 4. 按需流式：订阅才推送，不订阅不产生帧
  // ==========================================================================
  it("✅ 进度按需：订阅 write 得 1/3→3/3，search 得 1/2→2/2", async () => {
    const steps: number[] = [];

    await withSession(handle.streamUrl, async (client) => {
      await client.callTool(
        { name: "write_note", arguments: { content: "按需流式 #AI" } },
        undefined,
        {
          timeout: REQUEST_TIMEOUT_MS,
          onprogress: (progress) => steps.push(progress.progress),
        },
      );
      expect(steps).toEqual([1, 2, 3]);

      steps.length = 0;
      await client.callTool(
        { name: "search_note", arguments: { keyword: "AI" } },
        undefined,
        {
          timeout: REQUEST_TIMEOUT_MS,
          onprogress: (progress) => steps.push(progress.progress),
        },
      );
      expect(steps).toEqual([1, 2]);
    });
  });

  it("✅ 不订阅进度时调用依然成功，且收不到任何进度", async () => {
    const steps: number[] = [];

    await withSession(handle.streamUrl, async (client) => {
      const result = await client.callTool(
        { name: "search_note", arguments: { keyword: "AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      );
      expect(textOf(result)).toContain("Found 1 notes");
    });

    expect(steps).toEqual([]);
  });

  it("✅ JSON 端点即使订阅进度也收不到帧", async () => {
    const steps: number[] = [];

    const result = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: 1 } },
        undefined,
        {
          timeout: REQUEST_TIMEOUT_MS,
          onprogress: (progress) => steps.push(progress.progress),
        },
      ),
    );

    expect(textOf(result)).toContain("Note Details");
    expect(steps).toEqual([]);
  });

  // ==========================================================================
  // 5. 错误语义：工具失败必须是 isError 结果，而不是协议错误
  // ==========================================================================
  it("✅ 业务异常 / 类型错误 / 权限拦截都落在 isError 结果里", async () => {
    const emptyKeyword = await withSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(emptyKeyword.isError).toBe(true);
    expect(textOf(emptyKeyword)).toContain(
      "Execution failed: keyword is required",
    );

    const badType = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: "abc" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(badType.isError).toBe(true);
    expect(textOf(badType)).toContain("valid integer");

    const forbidden = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "delete_note", arguments: { id: 3 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(forbidden.isError).toBe(true);
    expect(textOf(forbidden)).toContain("权限不足");

    // 错误不会污染连接：紧接着的合法调用依然成功
    const ok = await withSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: 1 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(ok.isError).toBeFalsy();
  });

  it("❌ 非法 JSON 报文返回 -32700", async () => {
    const response = await fetch(handle.streamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not json",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32700);
  });

  // ==========================================================================
  // 6. 未配置地址：必须降级为 isError，而不能让请求挂死
  // ==========================================================================
  it("✅ 未配置 FLOMO_API_URL 时两个端点都只返回配置错误", async () => {
    // 单独起一个"未配置"实例，避免影响本文件其它用例
    const unconfigured = createFlomoHttpServer({ apiUrl: "" });
    await new Promise<void>((resolve) => unconfigured.listen(0, "127.0.0.1", resolve));
    const address = unconfigured.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      const streamResult = await withSession(
        `http://127.0.0.1:${port}${STREAM_PATH}`,
        async (client) =>
          client.callTool(
            { name: "search_note", arguments: { keyword: "AI" } },
            undefined,
            { timeout: REQUEST_TIMEOUT_MS },
          ),
      );
      expect(streamResult.isError).toBe(true);
      expect(textOf(streamResult)).toBe("未配置 FLOMO_API_URL，请设置环境变量");

      const jsonResult = await withSession(
        `http://127.0.0.1:${port}${JSON_PATH}`,
        async (client) =>
          client.callTool(
            { name: "read_note", arguments: { id: 1 } },
            undefined,
            { timeout: REQUEST_TIMEOUT_MS },
          ),
      );
      expect(jsonResult.isError).toBe(true);
      expect(textOf(jsonResult)).toContain("未配置 FLOMO_API_URL");
    } finally {
      await new Promise<void>((resolve) =>
        unconfigured.close(() => resolve()),
      );
    }
  }, 30_000);
});
