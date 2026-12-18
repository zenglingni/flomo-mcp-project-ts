/**
 * @file check-trace.test.ts
 * @desc L4 协议校验器自身的单测（"校验器本身也要被校验"）。
 *
 * 为什么必须测校验器：
 * 一个永远返回 true 的校验器会让整条协议门禁形同虚设，而 CI 依然全绿。
 * 因此这里既喂合法 trace 验证"放行"，也喂各类坏 trace 验证"真的能拦"。
 *
 * 覆盖范围：
 * 1. 合法会话 → 通过；
 * 2. 文件不存在 → 失败（不抛异常）；
 * 3. 握手未完成 / 重复请求 ID / 通知带 ID / 未发起的响应 ID / 丢包 → 全部失败。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validateTrace } from "../check_trace.js";

/** trace 文件里的一行记录。 */
interface TraceRecord {
  direction: "client->server" | "server->client";
  payload: Record<string, unknown>;
}

/** 每个用例独立的临时目录。 */
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "flomo-trace-"));
  // 校验器失败时会往 stderr 打印原因，测试里静默掉避免噪音
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/**
 * 把记录写入临时 trace 文件。
 *
 * @param records 记录列表
 * @returns 文件绝对路径
 */
function writeTrace(records: TraceRecord[]): string {
  const filePath = path.join(tempDir, "trace.jsonl");
  fs.writeFileSync(
    filePath,
    records.map((record) => JSON.stringify(record)).join("\n"),
    "utf8",
  );
  return filePath;
}

/** 一段合法的最小会话：initialize → 响应 → initialized → tools/list → 响应。 */
const VALID_SESSION: TraceRecord[] = [
  {
    direction: "client->server",
    payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
  },
  { direction: "server->client", payload: { jsonrpc: "2.0", id: 1, result: {} } },
  {
    direction: "client->server",
    payload: { jsonrpc: "2.0", method: "notifications/initialized" },
  },
  {
    direction: "client->server",
    payload: { jsonrpc: "2.0", id: 2, method: "tools/list" },
  },
  {
    direction: "server->client",
    payload: { jsonrpc: "2.0", id: 2, result: { tools: [] } },
  },
];

/**
 * 守护校验器自身：合法会话必须放行，五类坏 trace 必须逐类拦下。
 * * 门禁工具如果自己漏判，CI 就会"假绿"，比没有门禁更危险。
 */
describe("check_trace（协议状态机校验器）", () => {
  it("✅ 合法会话通过校验", async () => {
    expect(await validateTrace(writeTrace(VALID_SESSION))).toBe(true);
  });

  it("❌ 文件不存在返回 false（不抛异常）", async () => {
    // 让 CI 在"未产出 trace"时拿到明确的失败信号，而不是一串堆栈
    expect(await validateTrace(path.join(tempDir, "not-exist.jsonl"))).toBe(false);
  });

  it("❌ 握手未完成（缺 initialized 通知）失败", async () => {
    const records = VALID_SESSION.filter(
      (record) =>
        (record.payload as { method?: string }).method !==
        "notifications/initialized",
    );
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });

  it("❌ 重复请求 ID 失败", async () => {
    const records: TraceRecord[] = [
      ...VALID_SESSION,
      {
        direction: "client->server",
        payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: {} },
      },
      { direction: "server->client", payload: { jsonrpc: "2.0", id: 2, result: {} } },
    ];
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });

  it("❌ 通知报文携带 ID 失败", async () => {
    const records: TraceRecord[] = [
      VALID_SESSION[0],
      VALID_SESSION[1],
      {
        direction: "client->server",
        payload: { jsonrpc: "2.0", id: 99, method: "notifications/initialized" },
      },
    ];
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });

  it("❌ 未发起的响应 ID 失败（服务端凭空多回了报文）", async () => {
    const records: TraceRecord[] = [
      ...VALID_SESSION,
      { direction: "server->client", payload: { jsonrpc: "2.0", id: 42, result: {} } },
    ];
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });

  it("❌ 丢包（请求无响应）失败", async () => {
    const records: TraceRecord[] = [
      ...VALID_SESSION,
      {
        direction: "client->server",
        payload: { jsonrpc: "2.0", id: 3, method: "tools/call", params: {} },
      },
    ];
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });

  it("❌ 重复 initialize 失败", async () => {
    const records: TraceRecord[] = [
      ...VALID_SESSION,
      {
        direction: "client->server",
        payload: { jsonrpc: "2.0", id: 10, method: "initialize", params: {} },
      },
      {
        direction: "server->client",
        payload: { jsonrpc: "2.0", id: 10, result: {} },
      },
    ];
    expect(await validateTrace(writeTrace(records))).toBe(false);
  });
});
