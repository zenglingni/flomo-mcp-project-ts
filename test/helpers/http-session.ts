/**
 * @file helpers/http-session.ts
 * @desc Streamable HTTP 测试夹具：SDK 会话 + 裸 HTTP 请求。
 *
 * 两种请求方式各有不可替代的用途：
 * - `withHttpSession`：走官方 SDK，验证"标准客户端能否正常用"；
 * - `rawPost`：绕过 SDK 直接发报文，用于断言**响应头**（`content-type`、
 *   `mcp-session-id`）与原始 SSE 帧 —— 这些信息 SDK 会把它们解析掉。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/** 单次请求超时（毫秒）：SSE 长连接必须有兜底，否则用例可能永久挂起。 */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 用官方 SDK 建立一次 HTTP 会话并执行任务。
 *
 * 无状态服务端不保存会话，因此每次都独立建连、用完即关。
 *
 * @param url  端点地址
 * @param task 拿到已握手的 Client 后执行的逻辑
 * @returns task 的返回值
 */
export async function withHttpSession<T>(
  url: string,
  task: (client: Client) => Promise<T>,
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client(
    { name: "http-integration-client", version: "2.0.0" },
    { capabilities: {} },
  );

  await client.connect(transport);
  try {
    return await task(client);
  } finally {
    await client.close();
  }
}

/**
 * 绕过 SDK 直接发送一条 JSON-RPC 请求。
 *
 * @param url     端点地址
 * @param payload 报文对象
 * @returns 原始 HTTP 响应（可读取 status / headers / text）
 */
export async function rawPost(
  url: string,
  payload: unknown,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // 官方客户端默认同时声明两种类型；裸 HTTP 断言媒体类型时也必须带上
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/**
 * 构造 initialize 请求体（无状态服务端同样要求先完成一次握手）。
 *
 * @param id 请求 ID，默认 1
 * @returns initialize 报文
 */
export function initializePayload(id = 1): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "raw-probe", version: "1" },
    },
  };
}
