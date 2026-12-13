/**
 * @file mcp.controller.test.ts
 * @desc L1 Controller 层单测。
 * 
 * 核心原理：
 * 业务代码在执行时，会调用 server.setRequestHandler 注册回调函数。
 * 我们在测试中，利用 vi.mock 把 Server 类给“劫持”了。
 * 让 setRequestHandler 不再是注册监听，而是偷偷把回调函数存到全局变量里。
 * 然后我们手动拿数据去调用这个回调，实现毫秒级、零网络的精准测试。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// 需要匹配业务代码里使用过的 Schema 对象
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { FlomoClient } from "../src/flomo.js";

// ============================================================================
// 1. 环境隔离（Mock 掉 dotenv）
// ============================================================================
// 💡 防污染神技：Mock 掉 dotenv 模块。
// 如果不 mock，业务代码执行 dotenv.config() 时，会去读取真实的 .env 文件，
// 导致环境变量不能被 vi.stubEnv 完全控制。
vi.mock("dotenv", () => ({
  default: { config: vi.fn() },
  config: vi.fn(),
}));

// 全局变量：用来暂存劫持到的 Handler
let listToolsHandler: any = null;
let callToolHandler: any = null;

// ============================================================================
// 2. 劫持 MCP SDK Server (核心黑科技)
// ============================================================================
vi.mock("@modelcontextprotocol/sdk/server/index.js", async (importOriginal) => {
  // 先拿到原始模块
  const mod = await importOriginal<any>();
  const OrigServer = mod.Server;
  
  return {
    ...mod,
    // 我们导出一个伪造的 Server 类
    Server: class MockServer extends OrigServer {
      // 💡 修复点：删掉 override 关键字。因为在动态 Mock 中，TS 丢失了基类的类型上下文。
      setRequestHandler(schema: unknown, handler: any) {
        // 当业务代码试图注册 ListTools 时，我们把函数偷过来存在全局变量里，不往下传递
        if (schema === ListToolsRequestSchema) listToolsHandler = handler;
        // 当业务代码试图注册 CallTool 时，我们同样偷过来
        if (schema === CallToolRequestSchema) callToolHandler = handler;
      }
    },
  };
});

// ============================================================================
// 3. 隔离真实的 Service 层（Mock FlomoClient）
// ============================================================================
// 防止测试触发真实的 HTTP 请求（因为 Controller 测的是参数校验，不测真实网络）
vi.mock("../src/flomo.js");
const mockWriteNote = vi.fn();
const mockSearchNote = vi.fn();
const mockReadNote = vi.fn();
const mockDeleteNote = vi.fn();

describe("Flomo MCP Controller 层测试", () => {
  
  // 每个测试用例执行前，重置全局状态和 Mock 函数
  beforeEach(() => {
    vi.clearAllMocks();
    listToolsHandler = null;
    callToolHandler = null;
    
    // 💡 精准注入环境变量，模拟业务环境
    vi.stubEnv("FLOMO_API_URL", "https://flomoapp.com/iwh/xxx/");
    
    // 替换 FlomoClient 实例的方法，让它们变成纯粹的 Spy 函数
    (FlomoClient as any).mockImplementation(() => ({
      writeNote: mockWriteNote,
      searchNote: mockSearchNote,
      readNote: mockReadNote,
      deleteNote: mockDeleteNote,
    }));
  });

  // 每个用例执行后，清空桩环境
  afterEach(() => {
    vi.unstubAllEnvs();
    // 💡 清空模块缓存：因为业务代码在顶层读取了 process.env.FLOMO_API_URL。
    // 如果不 resetModules，下一次用例改变环境变量，业务代码也读不到新值。
    vi.resetModules();
  });

  // ==========================================================================
  // 用例集
  // ==========================================================================

  it("✅ listTools：成功返回全部工具定义", async () => {
    // 动态 import 业务代码，触发代码里的 server.setRequestHandler，从而被我们的 MockServer 捕捉到
    await import("../src/mcp-sdk-server.js");
    
    // 手动调用捕捉到的 Handler
    const res = await listToolsHandler({});
    expect(Array.isArray(res.tools)).toBe(true);
  });

  it("✅ write_note：参数合法，正常调用service.writeNote", async () => {
    await import("../src/mcp-sdk-server.js");
    
    // 假设 Service 层返回成功
    mockWriteNote.mockResolvedValue({ ok: true });
    
    // 调用 CallTool Handler
    await callToolHandler({ 
      params: { name: "write_note", arguments: { content: "test" } } 
    });
    
    // 断言：Controller 正确的提取了参数并传给了 Service
    expect(mockWriteNote).toHaveBeenCalledWith({ content: "test" });
  });

  it("❌ write_note：缺少content，返回isError", async () => {
    await import("../src/mcp-sdk-server.js");
    
    // 故意传入空参数，触发业务代码里的 Controller 层校验逻辑 (typeof content !== "string")
    const result = await callToolHandler({ 
      params: { name: "write_note", arguments: {} } 
    });
    
    // 断言：触发了业务代码 try-catch 里的 isError: true
    expect(result.isError).toBe(true);
    // 断言：因为参数校验被拦截了，所以根本没有调用 Service 层
    expect(mockWriteNote).not.toHaveBeenCalled();
  });

  it("❌ 缺少FLOMO_API_URL，调用工具抛出环境变量异常", async () => {
    // 覆盖之前的环境变量，将其置空
    vi.stubEnv("FLOMO_API_URL", "");
    await import("../src/mcp-sdk-server.js");

    // 断言：由于业务代码在 try-catch 外部直接 throw 了 Error，这里应当捕获到 rejects
    await expect(
      callToolHandler({ params: { name: "write_note", arguments: { content: "test" } } })
    ).rejects.toThrow("未配置 FLOMO_API_URL，请在项目根目录 .env 中填写");
  });
});