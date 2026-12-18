/**
 * @file client.e2e.test.ts
 * @desc L3/L4 端到端集成测试：真实子进程 + 真实 stdio 管道 + 协议 Trace 门禁。
 *
 * 为什么要真起进程（而不是 import 后直接调函数）：
 * L1/L2 已经把函数级逻辑覆盖完了，这里唯一要验证的是"进程真的能起来、
 * 真的能在管道上完成握手并调用工具"——这类问题（import 路径错、入口没写、
 * stdout 被日志污染导致报文错位）只有换成真实进程才会暴露。
 *
 * 覆盖范围：
 * 1. 两套 stdio 实现（SDK 版 / 原生版）都能启动并完成握手；
 * 2. tools/list 至少包含 4 个业务工具；
 * 3. 跨工具链路：写 → 搜 → 读 → 删 → 再搜（证明服务端内存库是真共享的）；
 * 4. 业务失败以 isError 结果返回，连接不中断；
 * 5. 双向报文落盘后，交给 L4 状态机校验器复核时序与 ID 配对。
 *
 * 全程把 FLOMO_API_URL 指向 mock 地址，因此即便真的走到 Service 也不会写脏真实账号。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { validateTrace } from "./check_trace.js";

/** 项目根目录（`npm test` 固定从根目录启动）。 */
const ROOT = process.cwd();

/** 一条 JSON-RPC 响应（测试断言用的宽松结构）。 */
interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
  };
  error?: { code: number; message: string };
}

/** 一次完整会话的采集结果。 */
interface SessionResult {
  /** 握手响应 */
  initialize: JsonRpcResponse;
  /** 工具清单 */
  tools: Array<{ name: string }>;
  /** 工具调用响应，按调用顺序 */
  calls: JsonRpcResponse[];
  /** 子进程 stderr（断言失败时用于排障） */
  stderr: string;
}

/**
 * 拉起真实 Server 子进程，完整跑一遍 MCP 会话并落盘 trace。
 *
 * @param serverEntry 服务端入口相对路径（相对项目根目录）
 * @param traceFile   trace 输出文件（相对项目根目录）
 * @returns 会话采集结果
 */
async function runSession(
  serverEntry: string,
  traceFile: string,
): Promise<SessionResult> {
  const tracePath = path.join(ROOT, traceFile);
  if (fs.existsSync(tracePath)) {
    fs.unlinkSync(tracePath);
  }
  const traceStream = fs.createWriteStream(tracePath, "utf8");

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [path.join(ROOT, serverEntry)],
    {
      cwd: ROOT,
      // 子进程环境显式注入 mock 地址：不依赖开发机上的 .env，用例可复现
      env: { ...process.env, FLOMO_API_URL: "https://mock.test" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  /** 已发出但未收到响应的请求 ID → resolve 回调 */
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  /** stdout 可能被拆包，这里按行缓冲 */
  let buffer = "";

  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    // 最后一段可能是不完整的一行，留到下次拼接
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const message = JSON.parse(trimmed) as JsonRpcResponse;
      // 双向落盘：只有同时记下两个方向，L4 才能做 ID 配对与丢包检测
      traceStream.write(
        `${JSON.stringify({ direction: "server->client", payload: message })}\n`,
      );

      if (message.id === null || message.id === undefined) {
        continue;
      }
      const resolve = pending.get(Number(message.id));
      if (resolve) {
        pending.delete(Number(message.id));
        resolve(message);
      }
    }
  });

  let nextId = 1;

  /**
   * 发送一条带 id 的请求并等待对应响应。
   *
   * @param method 方法名
   * @param params 参数
   * @returns 服务端响应
   */
  const request = (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<JsonRpcResponse> => {
    const id = nextId;
    nextId += 1;

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${method} 响应超时（id=${id}）`)),
        10_000,
      );
      pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });

      const payload = { jsonrpc: "2.0", id, method, params };
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      traceStream.write(
        `${JSON.stringify({ direction: "client->server", payload })}\n`,
      );
    });
  };

  /**
   * 发送一条通知（无 id，不期待响应）。
   *
   * @param method 方法名
   */
  const notify = (method: string): void => {
    const payload = { jsonrpc: "2.0", method, params: {} };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    traceStream.write(
      `${JSON.stringify({ direction: "client->server", payload })}\n`,
    );
  };

  try {
    const initialize = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      // clientInfo.version 是协议必填项，缺了会直接收到 error 而不是 result
      clientInfo: { name: "e2e-test-client", version: "2.0.0" },
    });
    notify("notifications/initialized");

    const toolsResponse = await request("tools/list");
    const tools = toolsResponse.result?.tools ?? [];

    const calls: JsonRpcResponse[] = [];
    calls.push(
      await request("tools/call", {
        name: "write_note",
        arguments: { content: "E2E 写入 #AI" },
      }),
    );
    calls.push(
      await request("tools/call", {
        name: "search_note",
        arguments: { keyword: "AI" },
      }),
    );
    calls.push(
      await request("tools/call", { name: "read_note", arguments: { id: 1 } }),
    );
    calls.push(
      await request("tools/call", {
        name: "delete_note",
        arguments: { id: 2 },
      }),
    );
    calls.push(
      await request("tools/call", {
        name: "search_note",
        arguments: { keyword: "生活" },
      }),
    );
    // 业务失败：必须以 isError 结果返回，且不影响后续调用
    calls.push(
      await request("tools/call", {
        name: "search_note",
        arguments: { keyword: "" },
      }),
    );

    return { initialize, tools, calls, stderr };
  } finally {
    child.stdin.end();
    traceStream.end();
    // 必须等文件流真正 flush 到磁盘，否则随后读取会丢包（经典竞态）
    await new Promise<void>((resolve) => traceStream.on("finish", resolve));
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      // 兜底：stdio Server 正常会因 stdin 关闭而退出，卡住时强制结束
      setTimeout(() => {
        if (!child.killed) {
          child.kill();
        }
      }, 3_000);
    });
  }
}

/** 两套 stdio 实现都要跑同一套断言：证明"换传输实现不影响业务语义"。 */
const SERVER_CASES: Array<[label: string, entry: string, traceFile: string]> = [
  ["SDK 版服务端", "build/src/mcp-sdk-server.js", "test/trace.jsonl"],
  ["原生 JSON-RPC 服务端", "build/src/mcp-raw-server.js", "test/trace-raw.jsonl"],
];

describe.each(SERVER_CASES)("E2E stdio 链路：%s", (_label, serverEntry, traceFile) => {
  it("✅ 握手 + 工具清单 + 完整业务链路 + 协议门禁", async () => {
    const session = await runSession(serverEntry, traceFile);

    // ---- 1. 握手 ----
    expect(session.initialize.error).toBeUndefined();
    expect(session.initialize.result).toBeDefined();

    // ---- 2. 工具清单：用"至少包含"断言，新增工具不会让用例变红 ----
    expect(new Set(session.tools.map((tool) => tool.name))).toEqual(
      new Set(["write_note", "search_note", "read_note", "delete_note"]),
    );

    // ---- 3. 业务链路 ----
    const [write, search, read, remove, searchAfterDelete, emptyKeyword] =
      session.calls;

    expect(write.result?.content?.[0]?.text).toContain("Write success");
    expect(search.result?.content?.[0]?.text).toContain("Found 1 notes");
    expect(read.result?.content?.[0]?.text).toContain("Note Details");
    expect(remove.result?.content?.[0]?.text).toBe("笔记 (ID: 2) 已成功删除");
    // 删除后立即反映：证明两个请求共享同一份进程内库
    expect(searchAfterDelete.result?.content?.[0]?.text).toContain(
      "Found 0 notes",
    );
    // 业务失败：isError 结果而非协议错误
    expect(emptyKeyword.result?.isError).toBe(true);
    expect(emptyKeyword.result?.content?.[0]?.text).toContain(
      "keyword is required",
    );

    // ---- 4. L4 协议门禁：时序、ID 配对、丢包、通知规范 ----
    const traceValid = await validateTrace(path.join(ROOT, traceFile));
    if (!traceValid) {
      // 校验失败时把子进程 stderr 打出来，否则只剩一句断言失败很难排障
      console.error("❌ 服务端 stderr：\n", session.stderr);
    }
    expect(traceValid).toBe(true);
  }, 30_000);
});
