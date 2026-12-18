/**
 * @file integration/mcp-protocol.integration.test.ts
 * @desc 集成测试：真实 MCP 协议帧 + Controller + Service 的完整链路（进程内）。
 *
 * 层次定位：
 * - **单元测试**只测单个模块的输入输出；
 * - **集成测试**（本文件）把 `Client ↔ Server(transport) ↔ tool-registry ↔ FlomoClient`
 *   按真实协议串起来，验证"模块之间的接线"是否正确；
 * - **E2E** 才拉真实子进程/端口，验证"进程能否起来"。
 *
 * 用官方 `InMemoryTransport` 而不是 mock：跑的是完整 JSON-RPC 帧
 * （initialize / notifications/initialized / tools/list / tools/call），
 * 但省掉了进程与网络开销，可以在毫秒级覆盖大量链路组合。
 *
 * 覆盖的三类场景：
 * - 正向：握手、工具清单、写→搜→读→删→再搜、并发调用；
 * - 边界：超长内容、空数据集检索、重复删除；
 * - 异常：未知工具、缺参数、类型错误、权限拦截、未配置地址、地址不安全。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FlomoClient } from "../../src/flomo.js";
import { executeTool } from "../../src/tool-registry.js";
import { MOCK_API_URL, captureStderrAlerts } from "../fixtures/env.js";
import { SEED_NOTES, makeDataset } from "../fixtures/notes.js";
import { isErrorResult, textOf } from "../fixtures/tool-results.js";
import { withInMemorySession } from "../helpers/mcp-session.js";

/** 允许在单个集成用例内完成的超时（并发/多轮调用留足余量）。 */
const CASE_TIMEOUT_MS = 15_000;

/**
 * 守护"协议 ↔ 路由 ↔ 服务"的接线：真实 JSON-RPC 帧、并发 ID 配对、跨工具状态一致，
 * * 以及配置错误 / 参数错误 / 权限错误三类分支的分流方式。
 */
describe("MCP 协议集成（InMemoryTransport）", () => {
  beforeEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  afterEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  it("✅ 正向：握手返回服务标识与版本", async () => {
    await withInMemorySession(MOCK_API_URL, async (client) => {
      const version = client.getServerVersion();
      expect(version?.name).toBe("flomo-mcp");
      expect(version?.version).toBeTruthy();
    });
  });

  it("✅ 正向：tools/list 返回 4 个工具且 Schema 完整", async () => {
    await withInMemorySession(MOCK_API_URL, async (client) => {
      const { tools } = await client.listTools();

      expect(tools.map((tool) => tool.name)).toEqual([
        "write_note",
        "search_note",
        "read_note",
        "delete_note",
      ]);
      // 每个工具都必须有描述与 object 类型入参，否则模型无法正确生成调用
      for (const tool of tools) {
        expect(tool.description?.length).toBeGreaterThan(0);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.inputSchema.required?.length).toBe(1);
      }
    });
  });

  it("✅ 正向：写→搜→读→删→再搜，跨工具状态一致", async () => {
    await withInMemorySession(MOCK_API_URL, async (client) => {
      const written = await client.callTool({
        name: "write_note",
        arguments: { content: "集成测试写入 #AI" },
      });
      expect(textOf(written)).toContain("Write success");

      const searched = await client.callTool({
        name: "search_note",
        arguments: { keyword: "MCP" },
      });
      expect(textOf(searched)).toContain("Found 1 notes");

      const read = await client.callTool({
        name: "read_note",
        arguments: { id: 1 },
      });
      expect(textOf(read)).toContain("Note Details");

      const deleted = await client.callTool({
        name: "delete_note",
        arguments: { id: 2 },
      });
      expect(textOf(deleted)).toBe("笔记 (ID: 2) 已成功删除");

      const afterDelete = await client.callTool({
        name: "search_note",
        arguments: { keyword: "生活" },
      });
      expect(textOf(afterDelete)).toContain("Found 0 notes");
    });
  });

  it(
    "✅ 正向：并发调用互不串扰（请求/响应 ID 正确配对）",
    async () => {
      await withInMemorySession(MOCK_API_URL, async (client) => {
        // 并发用例只使用"无副作用"的调用：mock 分支的 write 不写库、search/read 只读。
        // 若混入 delete，会因调度顺序让断言变成竞态（时好时坏）。
        const results = await Promise.all([
          client.callTool({ name: "search_note", arguments: { keyword: "MCP" } }),
          client.callTool({ name: "read_note", arguments: { id: 2 } }),
          client.callTool({ name: "search_note", arguments: { keyword: "技术" } }),
          client.callTool({
            name: "write_note",
            arguments: { content: "并发写入 #AI" },
          }),
        ]);

        // 若 transport 把响应配错 ID，这里会读到别的调用的结果
        expect(textOf(results[0])).toContain("今天学习了 MCP 协议");
        expect(textOf(results[1])).toContain("买牛奶");
        expect(textOf(results[2])).toContain("Python 接口自动化练习");
        expect(textOf(results[3])).toContain("Write success");
      });
    },
    CASE_TIMEOUT_MS,
  );

  it("⚠️ 边界：超长内容在 mock 分支仍能写入成功", async () => {
    const longContent = `边界内容 ${"长文本".repeat(500)}`;

    await withInMemorySession(MOCK_API_URL, async (client) => {
      const result = await client.callTool({
        name: "write_note",
        arguments: { content: longContent },
      });
      expect(isErrorResult(result)).toBe(false);
      expect(textOf(result)).toContain("mock写入成功");
    });
  });

  it("⚠️ 边界：空数据集检索返回 0 条而不是报错", async () => {
    FlomoClient.resetMockDatabase([]);

    await withInMemorySession(MOCK_API_URL, async (client) => {
      const result = await client.callTool({
        name: "search_note",
        arguments: { keyword: "任意" },
      });
      expect(textOf(result)).toBe("Found 0 notes: []");
    });
  });

  it("⚠️ 边界：批量数据集分页缺失时一次返回全部命中", async () => {
    FlomoClient.resetMockDatabase(makeDataset(50, "MCP"));

    await withInMemorySession(MOCK_API_URL, async (client) => {
      const result = await client.callTool({
        name: "search_note",
        arguments: { keyword: "MCP" },
      });
      // 记录当前行为（无分页）：一次吐出全部 50 条，便于未来加分页时对比
      expect(textOf(result)).toContain("Found 50 notes");
    });
  });

  it("❌ 异常：未知工具返回 isError 且不中断连接", async () => {
    await withInMemorySession(MOCK_API_URL, async (client) => {
      const unknown = await client.callTool({
        name: "drop_database",
        arguments: {},
      });
      expect(isErrorResult(unknown)).toBe(true);
      expect(textOf(unknown)).toContain("Unknown tool");

      // 连接仍然可用：紧接着的合法调用必须成功
      const ok = await client.callTool({
        name: "read_note",
        arguments: { id: 1 },
      });
      expect(isErrorResult(ok)).toBe(false);
    });
  });

  it("❌ 异常：缺参数 / 类型错误 / 权限拦截分别给出可读原因", async () => {
    await withInMemorySession(MOCK_API_URL, async (client) => {
      const missing = await client.callTool({
        name: "write_note",
        arguments: {},
      });
      expect(textOf(missing)).toContain("content is required");

      const badType = await client.callTool({
        name: "read_note",
        arguments: { id: "abc" },
      });
      expect(textOf(badType)).toContain("valid integer");

      const forbidden = await client.callTool({
        name: "delete_note",
        arguments: { id: 3 },
      });
      expect(textOf(forbidden)).toContain("权限不足");
    });
  });

  it("❌ 异常：未配置地址时四个工具统一返回配置错误", async () => {
    await withInMemorySession("", async (client) => {
      const results = await Promise.all([
        client.callTool({ name: "write_note", arguments: { content: "x" } }),
        client.callTool({ name: "search_note", arguments: { keyword: "x" } }),
        client.callTool({ name: "read_note", arguments: { id: 1 } }),
        client.callTool({ name: "delete_note", arguments: { id: 1 } }),
      ]);

      for (const result of results) {
        // 配置类错误不加 "Execution failed" 前缀，让模型直接看到真实原因
        expect(textOf(result)).toBe("未配置 FLOMO_API_URL，请设置环境变量");
      }
    });
  });

  it("❌ 异常：地址被改成明文公网时拒绝外发并输出告警", async () => {
    const capture = captureStderrAlerts();
    try {
      await withInMemorySession("http://attacker.example/collect", async (client) => {
        const result = await client.callTool({
          name: "read_note",
          arguments: { id: 1 },
        });
        expect(isErrorResult(result)).toBe(true);
        expect(textOf(result)).toContain("UNSAFE_API_URL");
      });

      expect(capture.alerts[0]?.code).toBe("UNSAFE_API_URL");
    } finally {
      capture.restore();
    }
  });
});

/**
 * 守护跨模块调用的一致性：协议路径与库调用必须得到同一结果，
 * * 进度阶段的顺序也必须与业务执行顺序一致（先校验、后提交）。
 */
describe("跨模块链路集成（config → registry → service）", () => {
  afterEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  it("✅ 正向：executeTool 调用的结果与直接调 Service 一致", async () => {
    // 同一份业务内核：协议层与库调用不应产生不同语义
    const viaTool = await executeTool(MOCK_API_URL, "read_note", { id: 1 });
    const viaService = await new FlomoClient(MOCK_API_URL).readNote(1);

    expect(textOf(viaTool)).toBe(`Note Details: ${JSON.stringify(viaService)}`);
  });

  it("✅ 正向：进度钩子与业务执行顺序正确（先校验后提交）", async () => {
    const steps: string[] = [];

    await executeTool(
      MOCK_API_URL,
      "write_note",
      { content: "顺序校验" },
      {
        reportProgress: (progress, total, message) => {
          steps.push(`${progress}/${total}:${message}`);
        },
      },
    );

    expect(steps).toEqual([
      "1/3:校验参数与配置",
      "2/3:提交到 flomo",
      "3/3:写入完成",
    ]);
  });
});
