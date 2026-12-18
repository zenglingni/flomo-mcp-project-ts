/**
 * @file raw-server.test.ts
 * @desc 原生 JSON-RPC 服务端单测（不依赖官方 SDK 的实现）。
 *
 * 为什么可以直接测 `handleRequest`：
 * 它被设计成"输入报文 + 输出响应"的纯函数形态（响应通过 `reply` 回调传出），
 * 因此不需要真的占用 stdin/stdout 就能验证路由与状态机。
 *
 * 覆盖范围：
 * 1. initialize 握手响应结构；
 * 2. notifications/initialized 不回包；
 * 3. tools/list 返回 4 个工具；
 * 4. tools/call 成功与 isError 两种形态；
 * 5. 未知方法 → -32601；缺 id 的未知报文 → 直接丢弃。
 */
import { beforeEach, describe, expect, it } from "vitest";

import { FlomoClient, SEED_NOTES } from "../../src/flomo.js";
import { handleRequest } from "../../src/mcp-raw-server.js";

/** JSON-RPC 响应结构（测试断言用）。 */
interface CapturedResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * 执行一次请求并收集服务端产生的所有响应。
 *
 * @param request 请求报文
 * @param apiUrl  注入的 flomo 地址
 * @returns 服务端回包列表
 */
async function dispatch(
  request: Record<string, unknown>,
  apiUrl = "https://mock.test",
): Promise<CapturedResponse[]> {
  const responses: CapturedResponse[] = [];
  await handleRequest({ apiUrl }, request as never, (response) => {
    responses.push(response as CapturedResponse);
  });
  return responses;
}

/**
 * 守护原生路由：握手、通知、-32601、无 id 丢弃；回包必须符合 JSON-RPC 2.0。
 */
describe("原生 JSON-RPC 服务端", () => {
  beforeEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  it("✅ initialize：返回 serverInfo 与 tools 能力", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    });

    expect(response.id).toBe(1);
    const result = response.result as {
      protocolVersion: string;
      capabilities: { tools: object };
      serverInfo: { name: string; version: string };
    };
    expect(result.capabilities.tools).toBeDefined();
    expect(result.serverInfo.name).toBe("flomo-mcp");
    expect(result.protocolVersion).toBeTruthy();
  });

  it("✅ notifications/initialized：通知不回包", async () => {
    const responses = await dispatch({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    expect(responses).toEqual([]);
  });

  it("✅ tools/list：返回 4 个工具定义", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });

    const result = response.result as { tools: Array<{ name: string }> };
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "write_note",
      "search_note",
      "read_note",
      "delete_note",
    ]);
  });

  it("✅ tools/call：成功时返回文本结果", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_note", arguments: { keyword: "AI" } },
    });

    const result = response.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Found 1 notes");
  });

  it("✅ tools/call：业务失败时返回 isError 结果而不是 JSON-RPC 错误", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "delete_note", arguments: { id: 3 } },
    });

    expect(response.error).toBeUndefined();
    const result = response.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("权限不足");
  });

  it("✅ tools/call：params 缺失时按缺参数处理（不崩）", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
    });

    const result = response.result as { isError?: boolean };
    expect(result.isError).toBe(true);
  });

  it("❌ 未知方法：返回 -32601", async () => {
    const [response] = await dispatch({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/list",
    });

    expect(response.error?.code).toBe(-32601);
    expect(response.error?.message).toContain("Method not found");
  });

  it("❌ 无 id 的未知报文：直接丢弃，不产生任何回包", async () => {
    const responses = await dispatch({ jsonrpc: "2.0", method: "unknown/notify" });
    expect(responses).toEqual([]);
  });
});
