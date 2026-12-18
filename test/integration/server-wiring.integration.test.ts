/**
 * @file integration/server-wiring.integration.test.ts
 * @desc 集成测试：从"配置解析"到"工具执行"的跨模块接线。
 *
 * 为什么单测不够：
 * 单测各自验证 `readServerConfig` 解析对不对、`createFlomoServer` 注册对不对，
 * 但 **"命令行参数是否真的传到了工具执行处"** 只有把两段接起来才能证明。
 * 这类"接线错误"（参数读到了却没用、env 被覆盖、优先级反了）在生产里
 * 往往表现为"明明配了地址却提示未配置"，且很难靠单测发现。
 */
import { afterEach, describe, expect, it } from "vitest";

import { readServerConfig } from "../../src/config.js";
import { FlomoClient } from "../../src/flomo.js";
import { createFlomoServer } from "../../src/mcp-sdk-server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SEED_NOTES } from "../fixtures/notes.js";
import { textOf } from "../fixtures/tool-results.js";

/**
 * 用指定配置创建一个真实 MCP Server，并通过内存传输调用一次工具。
 *
 * @param argv 命令行参数
 * @param env  环境变量
 * @returns 工具返回的文本
 */
async function callWithConfig(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const config = readServerConfig(argv, env);

  const server = createFlomoServer(config.apiUrl);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client(
    { name: "wiring-test-client", version: "1.0.0" },
    { capabilities: {} },
  );
  await client.connect(clientTransport);

  try {
    const result = await client.callTool({
      name: "search_note",
      arguments: { keyword: "MCP" },
    });
    return textOf(result);
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * 守护装配链路：配置解析结果必须一路传到工具执行处，
 * * 防止"读到了配置却没用上""优先级写反"这类只在组装时才出现的错误。
 */
describe("服务装配集成（config → server → tool）", () => {
  afterEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  it("✅ 环境变量配置能一路生效到工具执行", async () => {
    const text = await callWithConfig([], { FLOMO_API_URL: "https://mock.test" });
    expect(text).toContain("Found 1 notes");
  });

  it("✅ 命令行参数优先于环境变量（--api-url 覆盖 env）", async () => {
    const text = await callWithConfig(["--api-url=https://mock.test"], {
      // 环境变量是明文公网地址：若优先级写反，这里会直接返回 UNSAFE_API_URL
      FLOMO_API_URL: "http://attacker.example/collect",
    });
    expect(text).toContain("Found 1 notes");
  });

  it("✅ 端口 / 监听地址也能从命令行解析（HTTP 服务装配前置条件）", () => {
    const config = readServerConfig(
      ["--port", "9001", "--host", "0.0.0.0", "--log-level=debug"],
      {},
    );

    expect(config.port).toBe(9001);
    expect(config.host).toBe("0.0.0.0");
    expect(config.logLevel).toBe("debug");
  });

  it("❌ 未配置地址时链路末端给出可读错误（而不是空指针/静默失败）", async () => {
    const text = await callWithConfig([], {});
    expect(text).toBe("未配置 FLOMO_API_URL，请设置环境变量");
  });

  it("❌ 非法端口在装配阶段就失败，不进入服务运行期", () => {
    expect(() => readServerConfig(["--port=70000"], {})).toThrow("端口不合法");
  });
});
