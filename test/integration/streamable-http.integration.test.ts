/**
 * @file integration/streamable-http.integration.test.ts
 * @desc 集成测试：Streamable HTTP 双端点（真实 HTTP 服务 + 标准客户端）。
 *
 * 层次定位：服务端与测试同进程，但**走真实 HTTP 分块传输**，
 * 因此既能断言响应媒体类型（`text/event-stream` / `application/json`）、
 * 无状态响应头，又不需要拉子进程。
 *
 * 被测契约（与 Python 版一致）：
 * - `POST /mcp/stream` → `write_note` / `search_note`：SSE + 按需进度；
 * - `POST /mcp/json`   → `read_note` / `delete_note`：一次性 JSON；
 * - 两端点均无状态（不下发 `mcp-session-id`）；
 * - 业务异常一律 `isError` 结果，传输层故障才返回 JSON-RPC 错误。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FlomoClient } from "../../src/flomo.js";
import {
  createFlomoHttpServer,
  JSON_PATH,
  STREAM_PATH,
  startFlomoHttpServer,
  type FlomoHttpServerHandle,
} from "../../src/streamable-http-server.js";
import { TOOL_DEFINITIONS } from "../../src/tool-registry.js";
import { MOCK_API_URL } from "../fixtures/env.js";
import { SEED_NOTES } from "../fixtures/notes.js";
import { isErrorResult, textOf } from "../fixtures/tool-results.js";
import {
  REQUEST_TIMEOUT_MS,
  initializePayload,
  rawPost,
  withHttpSession,
} from "../helpers/http-session.js";

/** 已启动的服务句柄（整个文件复用同一个服务实例）。 */
let handle: FlomoHttpServerHandle;

beforeAll(async () => {
  // port: 0 交给系统分配，避免与开发机上正在运行的服务冲突
  handle = await startFlomoHttpServer({
    apiUrl: MOCK_API_URL,
    host: "127.0.0.1",
    port: 0,
  });
});

afterAll(async () => {
  await handle.close();
});

beforeEach(() => {
  // 服务端与测试同进程，直接重置共享内存库即可实现用例隔离
  FlomoClient.resetMockDatabase(SEED_NOTES);
});

/**
 * 守护双端点的 HTTP 契约：响应媒体类型、无状态响应头、按需进度、工具拆分、
 * * 错误码语义，以及与 stdio 版 Schema 的逐字段一致性。
 */
describe("Streamable HTTP 集成", () => {
  // ==========================================================================
  // 1. 静态契约：工具拆分且 Schema 与 stdio 版一致
  // ==========================================================================
  it("✅ 正向：工具按端点拆分，定义与 stdio 版逐字一致", async () => {
    const streamTools = await withHttpSession(handle.streamUrl, async (client) =>
      (await client.listTools()).tools,
    );
    const jsonTools = await withHttpSession(handle.jsonUrl, async (client) =>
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
  it("✅ 正向：流式端点返回 text/event-stream 且包含进度帧", async () => {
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

  it("✅ 正向：JSON 端点返回 application/json 且不混入通知帧", async () => {
    const initResponse = await rawPost(handle.jsonUrl, initializePayload());
    expect(initResponse.status).toBe(200);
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

  // ==========================================================================
  // 3. 业务主链路：跨端点完成"写→搜→读→删→再搜"
  // ==========================================================================
  it("✅ 正向：四个工具跨两个端点完成完整链路", async () => {
    const written = await withHttpSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "write_note", arguments: { content: "Streamable #AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(written)).toContain("Write success");

    const searched = await withHttpSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(searched)).toContain("Found 1 notes");

    const read = await withHttpSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: 1 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(read)).toContain("Note Details");

    const deleted = await withHttpSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "delete_note", arguments: { id: 2 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(deleted)).toBe("笔记 (ID: 2) 已成功删除");

    // 再搜"生活"（原本命中 id=2）：0 条证明删除真的写进了共享内存库
    const gone = await withHttpSession(handle.streamUrl, async (client) =>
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
  it("✅ 正向：订阅进度时 write 得 1/3→3/3、search 得 1/2→2/2", async () => {
    const steps: number[] = [];

    await withHttpSession(handle.streamUrl, async (client) => {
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

  it("⚠️ 边界：不订阅进度时调用依然成功，且响应里没有进度帧", async () => {
    // 不带 onprogress：SDK 不会附带 progressToken，服务端因此不产生任何通知帧
    const result = await withHttpSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "AI" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(textOf(result)).toContain("Found 1 notes");

    // 裸 HTTP 复核：未带 _meta.progressToken 的响应体不含 notifications/progress
    const response = await rawPost(handle.streamUrl, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "search_note", arguments: { keyword: "AI" } },
    });
    expect(await response.text()).not.toContain("notifications/progress");
  });

  it("⚠️ 边界：JSON 端点即使订阅进度也收不到帧", async () => {
    const steps: number[] = [];

    const result = await withHttpSession(handle.jsonUrl, async (client) =>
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
  // 5. 异常语义：工具失败是 isError 结果，传输层故障才是 JSON-RPC 错误
  // ==========================================================================
  it("❌ 异常：业务异常 / 类型错误 / 权限拦截都落在 isError 结果里", async () => {
    const emptyKeyword = await withHttpSession(handle.streamUrl, async (client) =>
      client.callTool(
        { name: "search_note", arguments: { keyword: "" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(isErrorResult(emptyKeyword)).toBe(true);
    expect(textOf(emptyKeyword)).toContain("Execution failed: keyword is required");

    const badType = await withHttpSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: "abc" } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(isErrorResult(badType)).toBe(true);
    expect(textOf(badType)).toContain("valid integer");

    const forbidden = await withHttpSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "delete_note", arguments: { id: 3 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(isErrorResult(forbidden)).toBe(true);
    expect(textOf(forbidden)).toContain("权限不足");

    // 错误不会污染连接：紧接着的合法调用依然成功
    const ok = await withHttpSession(handle.jsonUrl, async (client) =>
      client.callTool(
        { name: "read_note", arguments: { id: 1 } },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    expect(isErrorResult(ok)).toBe(false);
  });

  it("❌ 异常：非法 JSON 返回 -32700，非 POST 返回 405，未知路径返回 404", async () => {
    const badJson = await fetch(handle.streamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not json",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(badJson.status).toBe(400);
    const badJsonBody = (await badJson.json()) as { error?: { code: number } };
    expect(badJsonBody.error?.code).toBe(-32700);

    const notAllowed = await fetch(handle.streamUrl, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(notAllowed.status).toBe(405);

    const notFound = await rawPost(
      `http://127.0.0.1:${handle.port}/mcp/unknown`,
      {},
    );
    expect(notFound.status).toBe(404);

    // 空 body：readJsonBody 返回 undefined，按"无法解析报文"处理（-32700）而不是抛 500
    const emptyBody = await fetch(handle.streamUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(emptyBody.status).toBe(400);
    const emptyBodyJson = (await emptyBody.json()) as { error?: { code: number } };
    expect(emptyBodyJson.error?.code).toBe(-32700);
  });

  it("❌ 异常：未配置 FLOMO_API_URL 时两个端点都只返回配置错误", async () => {
    // 单独起一个"未配置"实例，避免影响本文件其它用例
    const unconfigured = createFlomoHttpServer({ apiUrl: "" });
    await new Promise<void>((resolve) =>
      unconfigured.listen(0, "127.0.0.1", resolve),
    );
    const address = unconfigured.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;

    try {
      const streamResult = await withHttpSession(
        `http://127.0.0.1:${port}${STREAM_PATH}`,
        async (client) =>
          client.callTool(
            { name: "search_note", arguments: { keyword: "AI" } },
            undefined,
            { timeout: REQUEST_TIMEOUT_MS },
          ),
      );
      expect(textOf(streamResult)).toBe("未配置 FLOMO_API_URL，请设置环境变量");

      const jsonResult = await withHttpSession(
        `http://127.0.0.1:${port}${JSON_PATH}`,
        async (client) =>
          client.callTool(
            { name: "read_note", arguments: { id: 1 } },
            undefined,
            { timeout: REQUEST_TIMEOUT_MS },
          ),
      );
      expect(isErrorResult(jsonResult)).toBe(true);
      expect(textOf(jsonResult)).toContain("未配置 FLOMO_API_URL");
    } finally {
      await new Promise<void>((resolve) => unconfigured.close(() => resolve()));
    }
  }, 30_000);
});
