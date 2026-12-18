#!/usr/bin/env node
/**
 * @file mock-server.ts
 * @desc 样本生成专用 MCP Server 启动器：真实服务端代码 + 注入数据集。
 *       对应 Python 版 `tests/samples/mock_server.py`。
 *
 * ## 为什么需要它
 * `search` / `read` / `delete` 走的是进程内内存库，默认只有 3 条种子笔记。
 * 用默认数据产出的返回文本去重后样本量极少，撑不起批量评测。
 * 本启动器**不修改任何产品代码**，只在启动前替换 `FlomoClient` 的共享内存库，
 * 从而用真实 MCP stdio 链路产出足够多样的返回文本。
 *
 * ## 为什么放在 test/samples 而不是 src/
 * 它只服务于"生成评估样本"，不属于产品能力。放进 `src/` 会让生产代码背上测试后门；
 * 放在 `test/` 下即使用错也影响不到线上。
 *
 * ## 用法
 * ```bash
 * FLOMO_API_URL=https://mock.test node build/test/samples/mock-server.js
 * FIXTURE=test/samples/fixture-60-notes.json FLOMO_API_URL=https://mock.test \
 *   node build/test/samples/mock-server.js
 * ```
 * `FIXTURE` 未设置时回落到 `test/samples/fixture-60-notes.json`。
 *
 * ## 约定
 * 数据集缺失时**必须快速失败**（非 0 退出 + 明确 stderr）：
 * 若静默回落到默认 3 条笔记，样本生成会"成功"但内容错位，比直接报错更难发现。
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { FlomoClient } from "../../src/flomo.js";
import { startStdioServer } from "../../src/mcp-sdk-server.js";
import type { Note } from "../../src/types.js";

/** 服务端启动时使用的默认 mock 地址（写入短路，不触网）。 */
const DEFAULT_API_URL = "https://mock.test";

/** 数据集路径：显式 FIXTURE 优先，否则用仓库内的默认 60 条样本。 */
const fixturePath = path.resolve(
  process.cwd(),
  process.env.FIXTURE ?? path.join("test", "samples", "fixture-60-notes.json"),
);

if (!fs.existsSync(fixturePath)) {
  // 快速失败：数据集缺失跑出来的样本是错的，不能当成"可用输出"
  console.error(`数据集文件不存在: ${fixturePath}`);
  process.exit(1);
}

const notes = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Note[];

// 关键一步：在启动服务端之前替换共享内存库。
// 服务端每次工具调用都会新建 FlomoClient，而库是类级共享的，
// 因此这里赋值后所有工具调用都会读到这份注入数据。
FlomoClient.resetMockDatabase(notes);

process.stderr.write(
  `✅ 已注入 ${notes.length} 条笔记（来源：${fixturePath}）\n`,
);

await startStdioServer(process.env.FLOMO_API_URL ?? DEFAULT_API_URL);
