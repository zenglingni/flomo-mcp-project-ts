/**
 * @file client.e2e.test.ts
 * @desc L3/L4 端到端集成测试。
 * 通过 spawn 拉起真实 Server 进程，通过 stdin/stdout 物理管道进行交互，
 * 并抓取所有双向报文，最后调用独立模块 validateTrace 进行协议门禁校验。
 */
import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { validateTrace } from "./check_trace.js"; // 💡 直接 import 纯函数，不启子进程

const ROOT = process.cwd();
const SERVER_BIN = path.join(ROOT, "build/src/mcp-sdk-server.js");
const TRACE_PATH = path.join(ROOT, "test/trace.jsonl");

describe("Flomo-MCP E2E stdio链路测试", () => {
  it("完整MCP握手 + 工具调用，输出trace并执行协议校验", async () => {
    // 1. 初始化抓包文件
    if (fs.existsSync(TRACE_PATH)) fs.unlinkSync(TRACE_PATH);
    const traceStream = fs.createWriteStream(TRACE_PATH, "utf8");

    // 2. 拉起真实的子进程
    const child = spawn("node", [SERVER_BIN], {
      cwd: ROOT,
      env: { ...process.env, FLOMO_API_URL: "https://mock.test" }, // 走 Mock 分支
      // 💡 核心：必须是 pipe，否则父进程抓不到 stdout 报文
      stdio: ["pipe", "pipe", "pipe"], 
    });

    let serverStderr = "";
    child.stderr.on("data", (data) => { serverStderr += data.toString(); });

    const recvQueue: any[] = [];
    // 事件驱动映射表：发起请求时存入 resolve，收到响应时调用 resolve 唤醒 Promise
    const pendingRequests = new Map<number, (msg: any) => void>();

    const send = (obj: any) => {
      // 写入子进程的 stdin
      child.stdin!.write(JSON.stringify(obj) + "\n");
      // 抓包记录发件
      traceStream.write(JSON.stringify({ direction: "client->server", ts: Date.now(), payload: obj }) + "\n");
    };

    const request = (id: number, method: string, params: any = {}) => {
      return new Promise<any>((resolve) => {
        pendingRequests.set(id, resolve); // 注册回调
        send({ jsonrpc: "2.0", id, method, params }); // 发送报文
      });
    };

    // 监听子进程的 stdout
    child.stdout!.on("data", (buf: Buffer) => {
      const lines = buf.toString("utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          recvQueue.push(msg);
          // 抓包记录收件
          traceStream.write(JSON.stringify({ direction: "server->client", ts: Date.now(), payload: msg }) + "\n");
          
          // 收到对应 id 的响应，唤醒对应的 Promise
          if (msg.id !== undefined && pendingRequests.has(msg.id)) {
            const resolve = pendingRequests.get(msg.id)!;
            pendingRequests.delete(msg.id);
            resolve(msg);
          }
        } catch (e) {}
      }
    });

    try {
      // ====================================================================
      // 3. 执行标准的 MCP 生命周期
      // ====================================================================
      // 握手阶段
      const initResp = await request(1, "initialize", { 
        protocolVersion: "0.1.0",
        capabilities: {},
        clientInfo: { name: "e2e-test-client", version: "1.0.0" }
      });
      expect(initResp.result).toBeDefined();

      // 发送 initialized 通知
      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      // 业务调用：tools/list
      const toolsResp = await request(2, "tools/list");
      expect(toolsResp.result.tools.length).toBeGreaterThan(0);

      // 业务调用：tools/call
      const callResp = await request(3, "tools/call", { name: "search_note", arguments: { keyword: "MCP" } });
      expect(callResp.result.isError).toBeUndefined();

    } finally {
      // ====================================================================
      // 4. 优雅退出与资源清理
      // ====================================================================
      child.stdin.end(); // 关闭输入流，通知子进程结束
      traceStream.end(); // 关闭写文件流

      // 💡 极其关键的异步同步：必须等待文件流 flush 到磁盘
      await new Promise<void>((resolve) => traceStream.on("finish", resolve));
      
      // 确保子进程结束
      if (!child.killed) child.kill();
      await new Promise<void>((resolve) => child.on("close", resolve));
    }

    // ====================================================================
    // 5. L4 协议门禁校验
    // ====================================================================
    // 直接执行函数，没有子进程干扰
    const isTraceValid = await validateTrace(TRACE_PATH);
    if (!isTraceValid) {
      console.error("❌ MCP Server 底层 Stderr:\n", serverStderr);
    }
    expect(isTraceValid).toBe(true);
  }, 15000);
});