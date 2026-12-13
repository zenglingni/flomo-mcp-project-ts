#!/usr/bin/env node
/**
 * @file mcp-raw-server.ts
 * @desc 原生 MCP Server 实现 (不依赖任何官方 SDK)。
 * 
 * 核心原理：
 * 1. 通过 process.stdin 监听标准输入流，按行 (Line) 读取 Client 发来的 JSON-RPC 2.0 报文。
 * 2. 手动解析报文中的 method、params、id。
 * 3. 执行业务逻辑后，手动拼装 JSON-RPC 响应报文，通过 process.stdout 写回给 Client。
 * 4. 严格遵守：日志绝不能用 console.log，因为会污染 stdout 的协议流，必须用 console.error。
 */
import * as readline from "node:readline";
import dotenv from "dotenv";
import { FlomoClient } from "./flomo.js";

dotenv.config();

// 获取 API URL
const apiUrl = process.argv.find(arg => arg.startsWith("--flomo_api_url="))?.split("=")[1] 
  || process.env.FLOMO_API_URL || "";

// ============================================================================
// 1. 定义底层 JSON-RPC 协议结构 (纯手写)
// ============================================================================
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: any;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

// ============================================================================
// 2. 封装统一的响应发送函数
// ============================================================================
function sendResponse(response: JsonRpcResponse) {
  // 💡 核心规范：JSON-RPC 报文必须是一行，末尾必须加 \n 换行符
  process.stdout.write(JSON.stringify(response) + "\n");
}

function sendError(id: number | string | null, code: number, message: string) {
  sendResponse({
    jsonrpc: "2.0",
    id,
    error: { code, message }
  });
}

// ============================================================================
// 3. 业务逻辑：定义工具列表与路由执行
// ============================================================================
const toolsList = [
  { 
    name: "write_note", 
    description: "Write note to flomo", 
    inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } 
  },
  { 
    name: "search_note", 
    description: "Search notes", 
    inputSchema: { type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"] } 
  },
  { 
    name: "read_note", 
    description: "Read note", 
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } 
  },
  { 
    name: "delete_note", 
    description: "Delete note", 
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } 
  }
];

async function handleToolCall(toolName: string, args: any) {
  if (!apiUrl) throw new Error("未配置 FLOMO_API_URL");
  const flomo = new FlomoClient({ apiUrl });

  switch (toolName) {
    case "write_note": {
      if (!args?.content) throw new Error("Content is required");
      const res = await flomo.writeNote({ content: args.content });
      return { content: [{ type: "text", text: `Write success: ${JSON.stringify(res)}` }] };
    }
    case "search_note": {
      if (!args?.keyword) throw new Error("Keyword is required");
      const res = await flomo.searchNote({ keyword: args.keyword });
      return { content: [{ type: "text", text: `Found ${res.total} notes.` }] };
    }
    case "read_note": {
      const id = Number(args?.id);
      if (isNaN(id)) throw new Error("ID must be a valid number");
      const res = await flomo.readNote({ id });
      return { content: [{ type: "text", text: `Note Details: ${JSON.stringify(res)}` }] };
    }
    case "delete_note": {
      const id = Number(args?.id);
      if (isNaN(id)) throw new Error("ID must be a valid number");
      const res = await flomo.deleteNote({ id });
      return { content: [{ type: "text", text: res.message }] };
    }
    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

// ============================================================================
// 4. 核心：监听标准输入流，手动处理协议分发
// ============================================================================
const rl = readline.createInterface({
  input: process.stdin, // 监听父进程传过来的标准输入
  output: undefined,    // 💡 设为 undefined，因为输出不依赖 readline 内部机制，我们自己往 stdout 写
  terminal: false
});

// 监听每一行报文
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed);
  } catch (e) {
    // JSON 解析失败，返回 JSON-RPC 标准的解析错误 (-32700)
    sendError(null, -32700, "Parse error");
    return;
  }

  const { id, method, params } = req;

  // ==========================================
  // 状态机路由 1: initialize
  // ==========================================
  if (method === "initialize") {
    // 注意：如果 Client 发来的是通知（没有 id），就不需要回复；但 MCP 的 initialize 一定是带 id 的请求
    if (id !== undefined) {
      sendResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "0.1.0",
          capabilities: { tools: {} }, // 声明支持工具
          serverInfo: { name: "raw-flomo-mcp", version: "1.0.0" }
        }
      });
    }
    return;
  }

  // ==========================================
  // 状态机路由 2: initialized 通知
  // ==========================================
  if (method === "initialized" || method === "notifications/initialized") {
    // 通知没有 id，不需要返回任何内容，直接忽略
    return;
  }

  // ==========================================
  // 状态机路由 3: 业务请求（必须带 id）
  // ==========================================
  if (id === undefined) {
    // 如果不是已知的通知，又没有 id，说明报文错误，但不回复（因为没 id 无法对应）
    console.error(`⚠️ 收到无效请求：没有 id`);
    return;
  }

  try {
    if (method === "tools/list") {
      sendResponse({ jsonrpc: "2.0", id, result: { tools: toolsList } });
    } 
    else if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments;
      
      const result = await handleToolCall(toolName, args);
      sendResponse({ jsonrpc: "2.0", id, result });
    } 
    else {
      // 未实现的方法
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error: any) {
    // 业务执行失败，虽然可以用 JSON-RPC 的 error 返回，但 MCP 规范推荐工具错误放在 result 的 isError 里
    sendResponse({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: `Execution failed: ${error.message}` }],
        isError: true
      }
    });
  }
});

// 💡 友情提示：绝不能用 console.log("Server started")，否则会作为第一行报文发给 Client 导致解析崩溃！
console.error("✅ Raw MCP Server 已启动，正在监听 Stdio...");
