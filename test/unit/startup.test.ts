/**
 * @file unit/startup.test.ts
 * @desc 单元测试：两个服务端"启动函数"的接线（可测试性改造后的直接验证）。
 *
 * 为什么要单独测启动函数：
 * 它们是 `main` 逻辑的入口，一旦写成"硬编码 `process.stdin` / `new StdioServerTransport()`"，
 * 就只能靠 spawn 子进程验证（慢且看不到断言）。改造为**可注入 IO / 传输层**后，
 * 这里可以在毫秒内验证："启动函数确实把 Server 接到了传入的传输层上"。
 *
 * 入口守卫（`if (invokedDirectly)`）属于进程入口分支，用 `/* v8 ignore *\/` 标注，
 * 由 e2e（真实 spawn）覆盖真实执行路径。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FlomoClient } from "../../src/flomo.js";
import { startStdioServer } from "../../src/mcp-sdk-server.js";
import { startRawServer } from "../../src/mcp-raw-server.js";
import { MOCK_API_URL } from "../fixtures/env.js";
import { SEED_NOTES } from "../fixtures/notes.js";
import { textOf } from "../fixtures/tool-results.js";

beforeEach(() => {
  FlomoClient.resetMockDatabase(SEED_NOTES);
});

afterEach(() => {
  FlomoClient.resetMockDatabase(SEED_NOTES);
});

/**
 * 守护启动函数接线：验证它真的把 Server 接到了传入的传输层上，
 * * 而不是"new 了对象但没 connect"这种只有跑起来才会暴露的问题。
 */
describe("startStdioServer（SDK 版启动函数）", () => {
  /**
   * 用注入的内存传输启动服务，并返回一个已握手的客户端。
   *
   * @param apiUrl 注入地址（传 undefined 走默认参数分支）
   * @returns 客户端与启动 Promise
   */
  async function boot(apiUrl?: string): Promise<{
    client: Client;
    started: Promise<void>;
  }> {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    const started = startStdioServer(apiUrl, serverTransport);

    const client = new Client(
      { name: "startup-test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    return { client, started };
  }

  it("✅ 显式地址：启动后即可列出工具并调用", async () => {
    const { client, started } = await boot(MOCK_API_URL);

    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(4);

      const result = await client.callTool({
        name: "read_note",
        arguments: { id: 1 },
      });
      expect(textOf(result)).toContain("Note Details");
    } finally {
      await client.close();
      await started;
    }
  });

  it("⚠️ 边界：不传地址时走默认解析，未配置时工具返回配置错误", async () => {
    const saved = process.env.FLOMO_API_URL;
    delete process.env.FLOMO_API_URL;

    const { client, started } = await boot(undefined);
    try {
      const result = await client.callTool({
        name: "search_note",
        arguments: { keyword: "MCP" },
      });
      // 默认参数 = readServerConfig().apiUrl；未配置时链路末端给出可读错误
      expect(textOf(result)).toBe("未配置 FLOMO_API_URL，请设置环境变量");
    } finally {
      await client.close();
      await started;
      if (saved !== undefined) {
        process.env.FLOMO_API_URL = saved;
      }
    }
  });
});

/**
 * 守护原生服务端的读取/回写契约：逐行解析、拆包安全、空行与通知不回包、错误码正确。
 */
describe("startRawServer（原生版启动函数）", () => {
  /**
   * 用内存流启动原生服务，返回"输出收集器 + 写一行报文"的能力。
   *
   * @returns 输入流、输出行数组、发送函数
   */
  function boot(): {
    input: PassThrough;
    outputs: string[];
    logs: string[];
    send: (payload: unknown) => void;
  } {
    const input = new PassThrough();
    const outputs: string[] = [];
    const logs: string[] = [];

    startRawServer(
      { apiUrl: MOCK_API_URL },
      {
        input,
        write: (chunk) => outputs.push(chunk),
        log: (chunk) => logs.push(chunk),
      },
    );

    return {
      input,
      outputs,
      logs,
      send: (payload) => input.write(`${JSON.stringify(payload)}\n`),
    };
  }

  /**
   * 等待收集到第 count 条协议响应。
   *
   * @param outputs 输出行数组
   * @param count   期望条数
   */
  async function waitFor(
    outputs: string[],
    count = 1,
  ): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (outputs.length < count) {
      if (Date.now() > deadline) {
        throw new Error(`等待响应超时，已收到 ${outputs.length}/${count} 条`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("✅ 正向：逐行读入并回写 initialize / tools/list / tools/call", async () => {
    const session = boot();

    session.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "1" } },
    });
    await waitFor(session.outputs, 1);
    expect(JSON.parse(session.outputs[0].trim()).result.serverInfo.name).toBe(
      "flomo-mcp",
    );

    session.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await waitFor(session.outputs, 2);
    expect(JSON.parse(session.outputs[1].trim()).result.tools).toHaveLength(4);

    session.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "read_note", arguments: { id: 1 } },
    });
    await waitFor(session.outputs, 3);
    expect(JSON.parse(session.outputs[2].trim()).result.content[0].text).toContain(
      "Note Details",
    );

    session.input.end();
  });

  it("⚠️ 边界：空行与纯通知不产生任何响应", async () => {
    const session = boot();

    session.input.write("\n   \n");
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // 给足事件循环时间：若误回包，这里会捕获到多余输出
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(session.outputs).toHaveLength(0);
    session.input.end();
  });

  it("❌ 异常：非法 JSON 返回 -32700 且 id 为 null", async () => {
    const session = boot();

    session.input.write("{ not json\n");
    await waitFor(session.outputs, 1);

    const response = JSON.parse(session.outputs[0].trim());
    expect(response.id).toBeNull();
    expect(response.error.code).toBe(-32700);

    session.input.end();
  });

  it("❌ 异常：业务请求缺 id 时只写日志、不回包", async () => {
    const session = boot();

    session.send({ jsonrpc: "2.0", method: "tools/list" });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(session.outputs).toHaveLength(0);
    expect(session.logs.join("")).toContain("无法配对的报文");

    session.input.end();
  });
});
