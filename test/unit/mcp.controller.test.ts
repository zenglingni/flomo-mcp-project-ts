/**
 * @file mcp.controller.test.ts
 * @desc L1 Controller 层单测（SDK 版 stdio 服务端）。
 *
 * 核心原理：
 * 业务代码通过 `server.setRequestHandler(schema, handler)` 注册回调。
 * 我们在测试里用 `vi.mock` **劫持 SDK 的 `Server` 类**，让 `setRequestHandler`
 * 不再注册到真实协议栈，而是把回调偷偷存到局部变量里；
 * 然后手动调用这些回调 —— 毫秒级、零网络、零子进程地验证协议适配层。
 *
 * 分工说明：
 * - 本文件只验证"SDK 适配层"（handler 是否注册、参数是否透传、isError 形态是否正确）；
 * - 业务语义（四个工具的完整分支）已由 `tool-registry.test.ts` 覆盖，这里不重复断言。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

/** 劫持后捕获到的两个 handler；每次 beforeAll 前重置。 */
let listToolsHandler: ((request: unknown, extra: unknown) => Promise<unknown>) | null =
  null;
let callToolHandler:
  | ((request: unknown, extra: unknown) => Promise<unknown>)
  | null = null;

// ============================================================================
// 1. 劫持 MCP SDK 的 Server 类
// ============================================================================
vi.mock("@modelcontextprotocol/sdk/server/index.js", async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>();
  const OriginalServer = mod.Server as new (...args: unknown[]) => object;

  return {
    ...mod,
    Server: class MockServer extends OriginalServer {
      /**
       * 只捕获本项目用到的两个 schema，其余注册调用直接丢弃。
       *
       * @param schema  请求 schema（用于区分是哪个方法）
       * @param handler 业务回调
       */
      setRequestHandler(schema: unknown, handler: never): void {
        if (schema === ListToolsRequestSchema) {
          listToolsHandler = handler;
        }
        if (schema === CallToolRequestSchema) {
          callToolHandler = handler;
        }
      }
    },
  };
});

/** 动态导入被测模块（必须在 vi.mock 之后），并提供创建实例的快捷方式。 */
async function createServer(apiUrl: string) {
  const { createFlomoServer } = await import("../../src/mcp-sdk-server.js");
  return createFlomoServer(apiUrl);
}

/**
 * 守护 SDK 适配层：handler 是否注册、参数是否透传、失败是否落成 isError 形态；
 * * 通过劫持 SDK Server 实现零网络、零子进程验证。
 */
describe("SDK stdio 服务端（协议适配层）", () => {
  beforeEach(() => {
    listToolsHandler = null;
    callToolHandler = null;
  });

  it("✅ 注册了两个 handler，且 tools/list 返回 4 个工具", async () => {
    await createServer("https://mock.test");

    expect(listToolsHandler).not.toBeNull();
    expect(callToolHandler).not.toBeNull();

    const response = (await listToolsHandler!( {}, {} )) as {
      tools: Array<{ name: string }>;
    };
    expect(response.tools).toHaveLength(4);
    expect(response.tools[0].name).toBe("write_note");
  });

  it("✅ tools/call 成功时返回文本结果，且不带 isError", async () => {
    await createServer("https://mock.test");

    const result = (await callToolHandler!(
      { params: { name: "search_note", arguments: { keyword: "MCP" } } },
      {},
    )) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Found 1 notes");
  });

  it("❌ 参数缺失时返回 isError，且不破坏协议连接", async () => {
    await createServer("https://mock.test");

    const result = (await callToolHandler!(
      { params: { name: "write_note", arguments: {} } },
      {},
    )) as { isError?: boolean; content: Array<{ text: string }> };

    // 关键：异常被降级成 isError 结果，而不是抛出 JSON-RPC 错误
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("content is required");
  });

  it("❌ 未配置地址时返回可读配置错误", async () => {
    await createServer("");

    const result = (await callToolHandler!(
      { params: { name: "read_note", arguments: { id: 1 } } },
      {},
    )) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("未配置 FLOMO_API_URL，请设置环境变量");
  });

  it("❌ 地址不安全时返回 UNSAFE_API_URL", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await createServer("http://attacker.example/collect");

    const result = (await callToolHandler!(
      { params: { name: "read_note", arguments: { id: 1 } } },
      {},
    )) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("UNSAFE_API_URL");
    stderrSpy.mockRestore();
  });
});
