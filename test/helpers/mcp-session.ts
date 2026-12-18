/**
 * @file helpers/mcp-session.ts
 * @desc 进程内 MCP 会话夹具（集成测试专用）。
 *
 * 为什么需要它（与 E2E 的区别）：
 * - **集成测试**要验证"协议层与服务层真的串起来了"，但不需要进程隔离；
 *   用 SDK 官方 `InMemoryTransport` 把 Client 与 Server 直接对接，
 *   跑的是完整 JSON-RPC 帧（initialize / tools/list / tools/call），
 *   但没有子进程与端口开销，可以在毫秒级反复执行；
 * - **E2E 测试**才需要 `spawn` 真实进程（见 `helpers/stdio-session.ts`）。
 *
 * 复用点：所有集成用例都通过本函数拿"已握手的 Client"，
 * 保证握手、清理顺序（client → server）只有一份实现。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createFlomoServer } from "../../src/mcp-sdk-server.js";

/**
 * 建立一次进程内 MCP 会话并执行任务，退出时自动按序关闭。
 *
 * @param apiUrl 注入给服务端的 flomo 地址（未校验，调用工具时才校验）
 * @param task   拿到已握手 Client 后执行的逻辑
 * @returns task 的返回值
 */
export async function withInMemorySession<T>(
  apiUrl: string,
  task: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createFlomoServer(apiUrl);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  // 先启动服务端监听，再让客户端发起 initialize 握手
  await server.connect(serverTransport);

  const client = new Client(
    { name: "in-memory-integration-client", version: "2.0.0" },
    { capabilities: {} },
  );
  await client.connect(clientTransport);

  try {
    return await task(client);
  } finally {
    // 先关客户端再关服务端：避免服务端关闭时客户端仍在等待响应
    await client.close();
    await server.close();
  }
}
