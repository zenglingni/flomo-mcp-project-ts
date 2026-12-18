/**
 * @file helpers/stdio-session.ts
 * @desc stdio 子进程会话夹具（E2E 专用）：拉进程、按行收发 JSON-RPC、可选落盘 trace。
 *
 * 为什么抽成夹具：
 * 之前 stdio E2E 与样本启动器测试各写了一遍"spawn + 行缓冲 + pending 配对"，
 * 两处都有同一类隐患（拆包、未 flush、僵尸进程）。集中一份实现后：
 * 1. 拆包处理（stdout 可能把一条报文切成多块）只写一次；
 * 2. 退出流程统一为"关 stdin → 等 close → 超时强杀"；
 * 3. trace 落盘与 flush 只有一处实现，L4 门禁不会读到半截文件。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** 单条请求的响应超时（毫秒）。 */
const RESPONSE_TIMEOUT_MS = 10_000;

/** JSON-RPC 响应（宽松结构，便于断言不同方法）。 */
export interface JsonRpcResponse {
  /** 协议版本 */
  jsonrpc: string;
  /** 与请求对应的 ID */
  id: number | string | null;
  /** 成功结果 */
  result?: {
    /** 工具结果内容块 */
    content?: Array<{ type: string; text?: string }>;
    /** 工具失败标记 */
    isError?: boolean;
    /** tools/list 返回的工具定义 */
    tools?: Array<{ name: string }>;
    /** initialize 返回的服务信息 */
    serverInfo?: { name: string; version: string };
  };
  /** 失败错误 */
  error?: { code: number; message: string };
}

/** 启动参数。 */
export interface StdioSessionOptions {
  /** 服务端入口（相对项目根目录，如 `build/src/mcp-sdk-server.js`） */
  serverEntry: string;
  /** 注入给子进程的 flomo 地址，默认 mock 地址 */
  apiUrl?: string;
  /** 额外注入的环境变量（如 `FIXTURE`） */
  env?: Record<string, string>;
  /** trace 输出文件（相对项目根目录）；不传则不抓包 */
  traceFile?: string;
}

/** 会话句柄。 */
export interface StdioSession {
  /** 发送请求并等待同 ID 响应 */
  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponse>;
  /** 发送通知（无 ID，不等待响应） */
  notify(method: string): void;
  /** 关闭会话并返回子进程 stderr（失败排障用） */
  close(): Promise<string>;
}

/**
 * 拉起一个 stdio 服务端子进程并建立会话。
 *
 * @param options 启动参数
 * @returns 会话句柄
 */
export async function startStdioSession(
  options: StdioSessionOptions,
): Promise<StdioSession> {
  const cwd = process.cwd();
  const tracePath = options.traceFile
    ? path.join(cwd, options.traceFile)
    : undefined;

  if (tracePath && fs.existsSync(tracePath)) {
    // 不清理会读到上一次会话，出现"重复请求 ID"这类假失败
    fs.unlinkSync(tracePath);
  }
  const traceStream = tracePath
    ? fs.createWriteStream(tracePath, "utf8")
    : undefined;

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [path.join(cwd, options.serverEntry)],
    {
      cwd,
      env: {
        ...process.env,
        FLOMO_API_URL: options.apiUrl ?? "https://mock.test",
        ...(options.env ?? {}),
      },
      // stdin/stdout 必须 pipe 才能承载协议；stderr 单独收集用于排障
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  /** 请求 ID → resolve 回调 */
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  /** stdout 拆包缓冲 */
  let buffer = "";
  let nextId = 1;

  /**
   * 记录一条报文到 trace（可选）。
   *
   * @param direction 方向
   * @param payload   报文
   */
  const record = (
    direction: "client->server" | "server->client",
    payload: unknown,
  ): void => {
    traceStream?.write(`${JSON.stringify({ direction, payload })}\n`);
  };

  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    // 最后一段可能不完整，留到下一次拼接
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const message = JSON.parse(trimmed) as JsonRpcResponse;
      record("server->client", message);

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

  return {
    /**
     * 发送一次请求并等待**同 ID** 的响应。
     *
     * 用自增 ID + Map 配对，因此多个请求可以在同一管道内并发（stdio 是并发管道，
     * 不是串行 RPC）；超时时间与子进程 stderr 一起抛出，便于定位启动失败。
     *
     * @param method JSON-RPC 方法名
     * @param params 方法参数
     * @returns 对应 ID 的响应报文
     */
    request(method, params = {}) {
      const id = nextId;
      nextId += 1;

      return new Promise<JsonRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          // 超时通常是子进程启动失败（stderr 里有真实原因），一并抛出让断言更好读
          reject(
            new Error(
              `${method} 响应超时（id=${id}）；stderr：${stderr || "(空)"}`,
            ),
          );
        }, RESPONSE_TIMEOUT_MS);

        pending.set(id, (response) => {
          clearTimeout(timer);
          resolve(response);
        });

        const payload = { jsonrpc: "2.0", id, method, params };
        child.stdin.write(`${JSON.stringify(payload)}\n`);
        record("client->server", payload);
      });
    },

    /**
     * 发送通知（无 `id`，不等待响应）。
     *
     * 典型用途：`notifications/initialized` —— 按 MCP 规范它不能带 id，
     * 也不能有回包，否则 Trace 门禁会判为通知规范违规。
     *
     * @param method 通知方法名
     */
    notify(method) {
      const payload = { jsonrpc: "2.0", method, params: {} };
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      record("client->server", payload);
    },

    /**
     * 关闭会话：关 stdin → 等 trace flush → 等子进程退出（3 秒兜底强杀）。
     *
     * 顺序不能变：先 flush trace 再读文件，否则会读到半截 JSONL；
     * 先关 stdin 而不是直接 kill，才能让服务端优雅退出、stderr 完整回传。
     *
     * @returns 子进程 stderr（失败排障用）
     */
    async close() {
      child.stdin.end();
      // 必须等 trace 流真正 flush 到磁盘，否则随后读取会丢包（经典竞态）
      if (traceStream) {
        traceStream.end();
        await new Promise<void>((resolve) =>
          traceStream.on("finish", resolve),
        );
      }
      await new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        // 兜底：stdio Server 正常会因 stdin 关闭而退出，卡住时强制结束
        setTimeout(() => {
          if (!child.killed) {
            child.kill();
          }
        }, 3_000);
      });
      return stderr;
    },
  };
}
