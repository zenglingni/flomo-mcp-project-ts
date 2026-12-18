/**
 * @file tool-registry.test.ts
 * @desc L1 Controller 层单测（对应 Python 版 tests/test_controller.py + tests/test_delete_note.py）。
 *
 * 验证对象是"工具契约 + 统一执行入口"这一层，也就是三套传输层共用的唯一业务分发点：
 * 1. 工具注册表：数量、名称、顺序、Schema 类型；
 * 2. 四个工具的参数透传与返回文本拼装；
 * 3. 未配置地址 / 地址不安全 / 业务异常 / 参数非法的降级方式；
 * 4. 进度钩子的调用顺序（1/3→2/3→3/3、1/2→2/2）。
 *
 * 测试策略：这一层不打桩任何东西 —— Service 走真实的 mock 分支（不触网），
 * 因此断言的是**真实行为**而不是"Mock 被调用过"。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FlomoClient, SEED_NOTES } from "../../src/flomo.js";
import {
  executeTool,
  getClient,
  JSON_TOOL_NAMES,
  selectToolDefinitions,
  STREAM_TOOL_NAMES,
  TOOL_DEFINITIONS,
} from "../../src/tool-registry.js";

/** 走 Mock 分支的地址（不触网）。 */
const MOCK_URL = "https://mock.test";

/**
 * 守护契约本身：工具数量、名称、顺序、Schema 类型。
 * * 这些字段会直接进入模型提示词，任何漂移都会改变模型的调用行为，因此逐字段钉死。
 */
describe("工具注册表（tools/list 契约）", () => {
  it("✅ 恰好注册 4 个工具，且顺序与定义一致", () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      "write_note",
      "search_note",
      "read_note",
      "delete_note",
    ]);
  });

  it("✅ description 与 Python 版逐字一致", () => {
    // 模型看到的工具语义不应随传输方式/实现语言改变，因此文案被钉死
    expect(TOOL_DEFINITIONS.map((tool) => tool.description)).toEqual([
      "Write note to flomo",
      "Search notes in flomo",
      "Read a specific note by ID",
      "Delete a note by ID",
    ]);
  });

  it("✅ 参数 Schema：write/search 用 string，read/delete 用 integer", () => {
    const byName = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

    expect(byName.get("write_note")?.inputSchema).toEqual({
      type: "object",
      properties: {
        content: { type: "string", description: "笔记正文，可用 #标签 形式附带标签" },
      },
      required: ["content"],
    });
    expect(byName.get("read_note")?.inputSchema.properties.id.type).toBe("integer");
    expect(byName.get("delete_note")?.inputSchema.required).toEqual(["id"]);
  });

  it("✅ 按端点筛选工具：流式 2 个 / JSON 2 个，合集等于全集", () => {
    const streamTools = selectToolDefinitions(STREAM_TOOL_NAMES).map((t) => t.name);
    const jsonTools = selectToolDefinitions(JSON_TOOL_NAMES).map((t) => t.name);

    expect(streamTools).toEqual(["write_note", "search_note"]);
    expect(jsonTools).toEqual(["read_note", "delete_note"]);
    expect([...streamTools, ...jsonTools].sort()).toEqual(
      TOOL_DEFINITIONS.map((t) => t.name).sort(),
    );
  });

  it("✅ 未知工具名筛选返回空数组（不抛异常）", () => {
    expect(selectToolDefinitions(["not_exist"])).toEqual([]);
  });
});

/**
 * 守护唯一 Service 出口：四个工具都必须先过配置校验与地址校验，
 * * 避免出现"write 报错但 search 静默用空库"这类行为不一致。
 */
describe("getClient（统一 Service 出口）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("✅ 合法地址返回 FlomoClient 实例", () => {
    expect(getClient(MOCK_URL)).toBeInstanceOf(FlomoClient);
  });

  it("❌ 未配置地址：抛可读提示", () => {
    expect(() => getClient("")).toThrow("未配置 FLOMO_API_URL，请设置环境变量");
  });

  it("❌ 地址不安全：抛 UNSAFE_API_URL 并输出告警", () => {
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    expect(() => getClient("http://attacker.example/collect")).toThrow(
      "UNSAFE_API_URL",
    );
    // 地址劫持必须留下结构化告警，便于 CI 检索
    expect(String(stderrSpy.mock.calls[0][0])).toContain("SECURITY_ALERT");
  });
});

/**
 * 守护分发与错误语义：成功文本格式、参数校验顺序、异常是否被包成 isError、
 * * 以及进度钩子的调用时序（阶段顺序错了客户端进度条就会倒着走）。
 */
describe("executeTool（tools/call 分发）", () => {
  beforeEach(() => {
    // 内存库是类级共享的，删除类断言会改数据，必须每个用例前还原
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  afterEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
  });

  it("✅ write_note：返回带 Write success 前缀的文本", async () => {
    const result = await executeTool(MOCK_URL, "write_note", { content: "hello" });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(
      'Write success: {"success":true,"message":"mock写入成功"}',
    );
  });

  it("✅ search_note：返回条数 + 数据本体（不能只回条数）", async () => {
    const result = await executeTool(MOCK_URL, "search_note", { keyword: "MCP" });

    expect(result.content[0].text).toContain("Found 1 notes: ");
    // 只给条数的话，模型还得再调一次 read_note 才知道内容
    expect(result.content[0].text).toContain("今天学习了 MCP 协议");
  });

  it("✅ search_note：未命中时返回空数组文本", async () => {
    const result = await executeTool(MOCK_URL, "search_note", { keyword: "无此词" });
    expect(result.content[0].text).toBe("Found 0 notes: []");
  });

  it("✅ read_note：返回 Note Details 前缀的完整笔记", async () => {
    const result = await executeTool(MOCK_URL, "read_note", { id: 1 });

    expect(result.content[0].text).toBe(
      'Note Details: {"id":1,"content":"今天学习了 MCP 协议 #AI","tag":"AI"}',
    );
  });

  it("✅ read_note：字符串形式的整数也能被接受", async () => {
    const result = await executeTool(MOCK_URL, "read_note", { id: "2" });
    expect(result.content[0].text).toContain('"id":2');
  });

  it("✅ delete_note：只回 message，不额外包前缀", async () => {
    const result = await executeTool(MOCK_URL, "delete_note", { id: 2 });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("笔记 (ID: 2) 已成功删除");
  });

  it("✅ delete_note：删除后 read 立刻找不到（真删除）", async () => {
    await executeTool(MOCK_URL, "delete_note", { id: 2 });

    const readBack = await executeTool(MOCK_URL, "read_note", { id: 2 });
    expect(readBack.isError).toBe(true);
    expect(readBack.content[0].text).toBe(
      "Execution failed: 找不到 ID 为 2 的笔记",
    );
  });

  it("⚠️ delete_note：重复删除同一条时幂等失败（第二次提示无法删除）", async () => {
    const first = await executeTool(MOCK_URL, "delete_note", { id: 2 });
    expect(first.isError).toBeFalsy();

    const second = await executeTool(MOCK_URL, "delete_note", { id: 2 });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain("无法删除");
  });

  // ---- 参数校验 ----
  it("❌ write_note：缺少 content 时返回 isError", async () => {
    const result = await executeTool(MOCK_URL, "write_note", {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Execution failed: content is required");
  });

  it("❌ write_note：content 为空串时由 Service 拒绝", async () => {
    const result = await executeTool(MOCK_URL, "write_note", { content: "" });
    expect(result.content[0].text).toBe("Execution failed: invalid content");
  });

  it("❌ search_note：空关键词返回 isError 且保留原始原因", async () => {
    const result = await executeTool(MOCK_URL, "search_note", { keyword: "" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Execution failed: keyword is required",
    );
  });

  it("❌ read_note：id 非整数时给出类型错误提示", async () => {
    const result = await executeTool(MOCK_URL, "read_note", { id: "abc" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("valid integer");
  });

  it("❌ read_note：id 为 0 时由 Service 拒绝", async () => {
    const result = await executeTool(MOCK_URL, "read_note", { id: 0 });
    expect(result.content[0].text).toBe(
      "Execution failed: note id is required",
    );
  });

  it("❌ read_note：ID 不存在时保留中文业务提示", async () => {
    const result = await executeTool(MOCK_URL, "read_note", { id: 99 });
    expect(result.content[0].text).toBe(
      "Execution failed: 找不到 ID 为 99 的笔记",
    );
  });

  it("❌ delete_note：id=3 权限不足（与「不存在」区分开）", async () => {
    const result = await executeTool(MOCK_URL, "delete_note", { id: 3 });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("权限不足");
  });

  it("❌ delete_note：ID 不存在时提示无法删除", async () => {
    const result = await executeTool(MOCK_URL, "delete_note", { id: 99 });
    expect(result.content[0].text).toContain("无法删除");
  });

  it("❌ 未知工具：返回 Unknown tool", async () => {
    const result = await executeTool(MOCK_URL, "drop_database", {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Execution failed: Unknown tool: drop_database",
    );
  });

  it("❌ arguments 不是对象时按「缺参数」处理，不抛 TypeError", async () => {
    const result = await executeTool(MOCK_URL, "read_note", undefined);
    expect(result.content[0].text).toBe(
      "Execution failed: id must be a valid integer",
    );
  });

  // ---- 配置 / 安全分支：不加 Execution failed 前缀 ----
  it("❌ 未配置地址：原文返回，不加 Execution failed 前缀", async () => {
    const result = await executeTool("", "read_note", { id: 1 });

    expect(result.isError).toBe(true);
    // 让模型直接看到"配置缺失"，而不是被包装成笼统的执行失败
    expect(result.content[0].text).toBe("未配置 FLOMO_API_URL，请设置环境变量");
  });

  it("❌ 地址不安全：原文返回 UNSAFE_API_URL", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = await executeTool("http://attacker.example/collect", "read_note", {
      id: 1,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("UNSAFE_API_URL");
    vi.restoreAllMocks();
  });

  // ---- 进度钩子 ----
  it("✅ write_note 进度：1/3 → 2/3 → 3/3", async () => {
    const steps: string[] = [];

    await executeTool(MOCK_URL, "write_note", { content: "进度" }, {
      reportProgress: (progress, total, message) => {
        steps.push(`${progress}/${total} ${message}`);
      },
    });

    expect(steps).toEqual([
      "1/3 校验参数与配置",
      "2/3 提交到 flomo",
      "3/3 写入完成",
    ]);
  });

  it("✅ search_note 进度：1/2 → 2/2", async () => {
    const steps: string[] = [];

    await executeTool(MOCK_URL, "search_note", { keyword: "MCP" }, {
      reportProgress: (progress, total, message) => {
        steps.push(`${progress}/${total} ${message}`);
      },
    });

    expect(steps).toEqual(["1/2 开始检索", "2/2 检索完成"]);
  });

  it("✅ read/delete 不产生任何进度（一次性语义）", async () => {
    const steps: number[] = [];
    // 收集所有上报的 progress 值；本用例期望它始终为空
    const reportProgress = (progress: number): void => {
      steps.push(progress);
    };

    await executeTool(MOCK_URL, "read_note", { id: 1 }, { reportProgress });
    await executeTool(MOCK_URL, "delete_note", { id: 2 }, { reportProgress });

    expect(steps).toEqual([]);
  });
});
