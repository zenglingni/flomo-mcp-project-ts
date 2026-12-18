/**
 * @file mock-server.test.ts
 * @desc 数据集注入启动器的冒烟用例（对应 Python 版 tests/test_mock_server.py）。
 *
 * 测试策略：**真实拉起子进程 + 真实 stdio 协议**，不 import 该模块。
 * 理由：它的价值恰恰在于"进程启动时把数据注入到真实服务端"，
 * import 式测试会绕开启动顺序，等于没测到关键路径。
 *
 * 覆盖范围：
 * 1. 注入生效：检索 `N005` 应命中数据集里第 5 条（默认 3 条种子里不存在）；
 * 2. 数据集缺失时快速失败：非 0 退出 + stderr 明确提示，不静默降级。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/** 项目根目录。 */
const ROOT = process.cwd();

/** 编译后的启动器路径。 */
const MOCK_SERVER = path.join(ROOT, "build", "test", "samples", "mock-server.js");

/** JSON-RPC 响应（宽松结构）。 */
interface JsonRpcResponse {
  id?: number | string | null;
  result?: {
    content?: Array<{ text?: string }>;
    tools?: unknown[];
  };
  error?: unknown;
}

/**
 * 拉起注入数据集的服务端子进程。
 *
 * @param fixture 可选的 FIXTURE 路径（不传则用默认数据集）
 * @returns 子进程句柄与按行读取响应的函数
 */
function spawnMockServer(fixture?: string) {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [MOCK_SERVER],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        FLOMO_API_URL: "https://mock.test",
        ...(fixture ? { FIXTURE: fixture } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let buffer = "";
  const waiters: Array<(line: string) => void> = [];

  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter(trimmed);
      }
    }
  });

  /**
   * 等待下一条服务端报文。
   *
   * @returns 解析后的 JSON-RPC 报文
   */
  const receive = (): Promise<JsonRpcResponse> =>
    new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("等待服务端报文超时（可能启动失败）")),
        15_000,
      );
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line) as JsonRpcResponse);
      });
    });

  /**
   * 发送一条 JSON-RPC 报文。
   *
   * @param payload 报文对象
   */
  const send = (payload: unknown): void => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  return { child, receive, send };
}

describe("样本启动器（数据集注入）", () => {
  it("✅ 注入生效：检索 N005 命中注入数据集里的第 5 条", async () => {
    const { child, receive, send } = spawnMockServer();

    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "mock-server-smoke", version: "1.0.0" },
        },
      });
      await receive();
      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "search_note", arguments: { keyword: "N005" } },
      });
      const response = await receive();
      const text = response.result?.content?.[0]?.text ?? "";

      // N005 是注入数据集独有的标记：默认 3 条种子里不存在。
      // 一旦注入失效，服务依然能启动、依然返回 "Found"，只是悄悄退化成默认数据
      expect(text).toContain("Found 1 notes");
      expect(text).toContain("第5条笔记");
      expect(text).toContain("N005");
    } finally {
      child.stdin.end();
      child.kill();
    }
  }, 30_000);

  it("❌ 数据集缺失：非 0 退出且 stderr 明确提示", async () => {
    const missing = path.join(ROOT, "test", "samples", "not-exist-fixture.json");
    const { child } = spawnMockServer(missing);

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const code = await new Promise<number | null>((resolve) => {
      child.once("close", resolve);
    });

    // 若缺失数据集时静默回落到默认 3 条笔记，样本会"生成成功"但内容错位
    expect(code).not.toBe(0);
    expect(stderr).toContain("数据集文件不存在");
  }, 30_000);
});
