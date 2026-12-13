#!/usr/bin/env node
/**
 * @file mcp-sdk-server.ts
 * @desc MCP Server 入口。负责 MCP 协议解析、路由分发、参数校验。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import dotenv from "dotenv";
import { FlomoClient } from "./flomo.js";

// 💡 关键配置 override: false：防止在测试环境被真实的 .env 文件覆盖掉测试桩
dotenv.config({ override: false });

const apiUrl = process.argv.find(arg => arg.startsWith("--flomo_api_url="))?.split("=")[1] 
  || process.env.FLOMO_API_URL || "";

export const server = new Server(
  { name: "flomo-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

// ==========================================
// 1. 注册工具列表 (ListTools)
// ==========================================
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "write_note", description: "Write note", inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
    { name: "search_note", description: "Search notes", inputSchema: { type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"] } },
    { name: "read_note", description: "Read note", inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } },
    { name: "delete_note", description: "Delete note", inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } }
  ]
}));

// ==========================================
// 2. 处理工具调用 (CallTool)
// ==========================================
server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
  const { name, arguments: toolArgs } = request.params;

  // 💡 防呆校验：环境变量缺失直接抛错。这个 throw 会被单测捕获到。
  if (!apiUrl) throw new Error("未配置 FLOMO_API_URL，请在项目根目录 .env 中填写");

  const flomo = new FlomoClient({ apiUrl });

  try {
    switch (name) {
      case "write_note": {
        const content = toolArgs?.content;
        if (typeof content !== "string" || !content) throw new Error("Content is required");
        
        const res = await flomo.writeNote({ content });
        return { content: [{ type: "text", text: `Write success: ${JSON.stringify(res)}` }] };
      }
      
      case "search_note": {
        const keyword = toolArgs?.keyword;
        if (typeof keyword !== "string" || !keyword) throw new Error("Keyword is required");
        
        const searchRes = await flomo.searchNote({ keyword });
        return { content: [{ type: "text", text: `Found ${searchRes.total} notes.` }] };
      }
      
      case "read_note": {
        const readId = Number(toolArgs?.id);
        if (isNaN(readId)) throw new Error("ID must be a valid number");
        
        const note = await flomo.readNote({ id: readId });
        return { content: [{ type: "text", text: `Note Details: ${JSON.stringify(note)}` }] };
      }
      
      case "delete_note": {
        const delId = Number(toolArgs?.id);
        if (isNaN(delId)) throw new Error("ID must be a valid number");
        
        const delRes = await flomo.deleteNote({ id: delId });
        return { content: [{ type: "text", text: delRes.message }] };
      }
      
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error: any) {
    // 💡 MCP 规范：捕获到的业务异常全部转成 isError: true，让大模型自我纠错，不断开协议连接
    return { content: [{ type: "text", text: `Execution failed: ${error.message}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
main().catch(console.error);