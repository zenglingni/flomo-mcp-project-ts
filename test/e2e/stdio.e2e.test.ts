/**
 * @file e2e/stdio.e2e.test.ts
 * @desc 端到端测试：真实子进程 + 真实 stdio 管道 + 协议 Trace 门禁。
 *
 * 与集成测试的分工：
 * - 集成测试用 InMemoryTransport，验证"模块接线"；
 * - 本文件用 `spawn` 拉起**真实 Node 进程**，验证"进程能否起来、
 *   入口是否正确、stdout 是否被日志污染、报文是否会被拆包"——
 *   这些问题在进程内测试里完全不可见。
 *
 * 覆盖两套实现（SDK 版 / 原生版）：证明"换传输实现不影响业务语义"。
 * 全程 `FLOMO_API_URL=https://mock.test`，不会写脏真实账号。
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { validateTrace } from "../check_trace.js";
import { isErrorResult, textOf } from "../fixtures/tool-results.js";
import { startStdioSession } from "../helpers/stdio-session.js";

/** 两套 stdio 实现都要跑同一套断言。 */
const SERVER_CASES: Array<[label: string, entry: string, traceFile: string]> = [
  ["SDK 版服务端", "build/src/mcp-sdk-server.js", "test/trace.jsonl"],
  ["原生 JSON-RPC 服务端", "build/src/mcp-raw-server.js", "test/trace-raw.jsonl"],
];

/**
 * 守护进程级行为：入口能否被正确启动、stdout 是否只承载协议报文、
 * * 报文拆包与 trace 落盘是否正确 —— 这些在进程内测试里完全不可见。
 */
describe.each(SERVER_CASES)("E2E stdio：%s", (_label, serverEntry, traceFile) => {
  it("✅ 握手 + 工具清单 + 完整业务链路 + 协议门禁", async () => {
    const session = await startStdioSession({ serverEntry, traceFile });

    try {
      // ---- 1. 握手 ----
      const initialize = await session.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        // clientInfo.version 是协议必填项，缺了只会收到 error
        clientInfo: { name: "e2e-client", version: "2.0.0" },
      });
      expect(initialize.error).toBeUndefined();
      expect(initialize.result?.serverInfo?.name).toBe("flomo-mcp");

      session.notify("notifications/initialized");

      // ---- 2. 工具清单（用"集合相等"断言，新增工具不会误报）----
      const toolsResponse = await session.request("tools/list");
      expect(
        new Set(toolsResponse.result?.tools?.map((tool) => tool.name)),
      ).toEqual(
        new Set(["write_note", "search_note", "read_note", "delete_note"]),
      );

      // ---- 3. 业务链路：写 → 搜 → 读 → 删 → 再搜 ----
      const write = await session.request("tools/call", {
        name: "write_note",
        arguments: { content: "E2E 写入 #AI" },
      });
      expect(textOf(write.result)).toContain("Write success");

      const search = await session.request("tools/call", {
        name: "search_note",
        arguments: { keyword: "AI" },
      });
      expect(textOf(search.result)).toContain("Found 1 notes");

      const read = await session.request("tools/call", {
        name: "read_note",
        arguments: { id: 1 },
      });
      expect(textOf(read.result)).toContain("Note Details");

      const remove = await session.request("tools/call", {
        name: "delete_note",
        arguments: { id: 2 },
      });
      expect(textOf(remove.result)).toBe("笔记 (ID: 2) 已成功删除");

      // 删除后立即反映：证明两个独立请求共享同一份进程内库
      const afterDelete = await session.request("tools/call", {
        name: "search_note",
        arguments: { keyword: "生活" },
      });
      expect(textOf(afterDelete.result)).toContain("Found 0 notes");

      // ---- 4. 异常分支：isError 结果而非协议错误 ----
      const emptyKeyword = await session.request("tools/call", {
        name: "search_note",
        arguments: { keyword: "" },
      });
      expect(isErrorResult(emptyKeyword.result)).toBe(true);
      expect(textOf(emptyKeyword.result)).toContain("keyword is required");
    } finally {
      const stderr = await session.close();

      // ---- 5. L4 协议门禁：时序、ID 配对、丢包、通知规范 ----
      const traceValid = await validateTrace(path.join(process.cwd(), traceFile));
      if (!traceValid) {
        // 校验失败时把子进程 stderr 打出来，否则只剩一句断言失败很难排障
        console.error("❌ 服务端 stderr：\n", stderr);
      }
      expect(traceValid).toBe(true);
    }
  }, 30_000);
});
