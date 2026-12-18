/**
 * @file e2e/mock-server.e2e.test.ts
 * @desc 端到端测试：数据集注入启动器（样本生成能力）。
 *
 * 只测两件事，但都只能靠真实进程验证：
 * 1. **注入生效**：`N005` 是注入数据集独有的标记，默认 3 条种子里不存在；
 *    若注入失效，服务依然能启动、依然返回 "Found"，只是悄悄退化成默认数据；
 * 2. **缺失快速失败**：数据集不存在时必须非 0 退出 + 明确 stderr，
 *    不允许静默回落到默认数据（否则样本"生成成功"但内容错位）。
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { textOf } from "../fixtures/tool-results.js";
import { startStdioSession } from "../helpers/stdio-session.js";

/** 编译后的样本启动器。 */
const MOCK_SERVER_ENTRY = "build/test/samples/mock-server.js";

/**
 * 守护样本启动器：数据集注入必须生效；数据集缺失必须快速失败，
 * * 不允许静默回落到默认 3 条种子（否则"生成成功"但内容错位）。
 */
describe("E2E 样本启动器（数据集注入）", () => {
  it("✅ 注入生效：检索 N005 命中数据集里的第 5 条", async () => {
    const session = await startStdioSession({ serverEntry: MOCK_SERVER_ENTRY });

    try {
      await session.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mock-server-smoke", version: "1.0.0" },
      });
      session.notify("notifications/initialized");

      const response = await session.request("tools/call", {
        name: "search_note",
        arguments: { keyword: "N005" },
      });
      const text = textOf(response.result);

      expect(text).toContain("Found 1 notes");
      expect(text).toContain("第5条笔记");
      expect(text).toContain("N005");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("❌ 数据集缺失：非 0 退出且 stderr 明确提示", async () => {
    const missing = path.join(
      process.cwd(),
      "test",
      "samples",
      "not-exist-fixture.json",
    );

    // 这个用例关心"进程退出码"，因此不复用 stdio 会话夹具（它不暴露退出码）
    const child = spawn(
      process.execPath,
      [path.join(process.cwd(), MOCK_SERVER_ENTRY)],
      {
        cwd: process.cwd(),
        env: { ...process.env, FLOMO_API_URL: "https://mock.test", FIXTURE: missing },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("close", resolve);
    });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("数据集文件不存在");
  }, 30_000);
});
