#!/usr/bin/env node
/**
 * @file client.ts
 * @desc MCP本地测试客户端
 * 功能：自动fork子进程启动flomo-mcp server，建立stdio链路，自动调用工具做回归测试
 * 特点：
 *  1. import.meta.url 获取绝对路径，消除相对路径pwd依赖bug
 *  2. dotenv读取.env，不再硬编码IWH地址
 *  3. 15s超时兜底，防止子进程卡死
 *  4. 继承宿主全部环境变量，Mac环境避免命令找不到
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// 加载项目根目录 .env
dotenv.config();

async function main() {
  // ESM模式下获取当前脚本绝对路径（替代 __dirname）
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  // 💡 核心修复：使用 process.cwd() 获取根目录，绝对路径拼接，彻底告别 __dirname 的嵌套地狱
  const ROOT = process.cwd();
  const serverEntry = path.join(ROOT, "build/src/mcp-sdk-server.js");

  // 从环境变量读取IWH地址
  const flomoApiUrl = process.env.FLOMO_API_URL;
  if (!flomoApiUrl) {
    console.error("❌ .env 中缺少 FLOMO_API_URL");
    process.exit(1);
  }

  // 构造Stdio传输：启动node子进程运行mcp server
  const transport = new StdioClientTransport({
    command: "node",
    args: [serverEntry],
    env: {
      ...process.env,          // 继承宿主所有环境（PATH、HOME等）
      FLOMO_API_URL: flomoApiUrl, // 把读取到的IWH变量注入子进程环境
    },
    stderr: "inherit", // 将子进程stderr直接透传到当前终端，方便看服务内部日志
  });

  // 初始化MCP Client实例
  const client = new Client(
    {
      name: "flomo-mcp-client",
      version: "0.1.0",
    },
    {
      capabilities: {},
    }
  );

  // 超时定时器：15s没有完成测试，强制关闭链路退出，防止卡死
  const timeout = setTimeout(async () => {
    console.error("\n⏰ 测试超时，强制关闭transport");
    await transport.close();
    process.exit(1);
  }, 15000);

  try {
    // 和子进程内的MCP Server建立握手连接（initialize阶段）
    await client.connect(transport);
    console.log("✅ MCP Client connected");

    // 请求工具列表，校验服务是否正常注册工具
    const { tools } = await client.listTools();
    console.log("\n📋 Available tools:");
    for (const t of tools) {
      console.log(`- ${t.name}: ${t.description}`);
    }

    // 测试 1：调用 write_note，真实写入flomo
    console.log("\n🔧 call write_note");
    const writeRes = await client.callTool({
      name: "write_note",
      arguments: { content: "TS flomo-mcp test note，从.env读取配置 #MCP #dotenv" },
    });
    // 根据isError区分成功失败打印
    if (writeRes.isError) {
      console.log("❌ write result:", writeRes);
    } else {
      console.log("✅ write result:", writeRes);
      console.log(`callTool返回: ${JSON.stringify(writeRes)}`);
      console.log(`callTool返回1: ${JSON.stringify(writeRes, null, 2)}`);
    }
    /*
    ((.venv) ) (base) zengzini@zengzinideMacBook-Air flomo-mcp % node build/client.js         
◇ injected env (3) from .env
◇ injected env (0) from .env
✅ MCP Client connected

📋 Available tools:
- write_note: Write note to flomo（调用真实flomo iwh webhook）
- search_note: Search notes in flomo by keyword（本地内存模拟）
- read_note: Read a specific note from flomo by its ID（本地内存模拟）
- delete_note: Delete a note in flomo by its ID（本地内存模拟）

🔧 call write_note
✅ write result: {
  content: [
    {
      type: 'text',
      text: 'Write success: {"success":true,"message":"笔记提交到flomo成功","rawResponse":"{\\"code\\":0,\\"message\\":\\"\\\\u5df2\\\\u8bb0\\\\u5f55\\",\\"memo\\":{\\"creator_id\\":3026241,\\"source\\":\\"incoming_webhook\\",\\"memo_from\\":\\"api\\",\\"content\\":\\"<p>TS flomo-mcp test note\\\\uff0c\\\\u4ece.env\\\\u8bfb\\\\u53d6\\\\u914d\\\\u7f6e #MCP #dotenv<\\\\/p>\\",\\"tags\\":[\\"MCP\\",\\"dotenv\\"],\\"updated_at\\":\\"2026-12-13 10:28:04\\",\\"created_at\\":\\"2026-12-13 10:28:04\\",\\"linked_memos\\":[],\\"linked_count\\":0,\\"slug\\":\\"MjcwMDQ2NDcz\\"}}"}'
    }
  ]
}
callTool返回: {"content":[{"type":"text","text":"Write success: {\"success\":true,\"message\":\"笔记提交到flomo成功\",\"rawResponse\":\"{\\\"code\\\":0,\\\"message\\\":\\\"\\\\u5df2\\\\u8bb0\\\\u5f55\\\",\\\"memo\\\":{\\\"creator_id\\\":3026241,\\\"source\\\":\\\"incoming_webhook\\\",\\\"memo_from\\\":\\\"api\\\",\\\"content\\\":\\\"<p>TS flomo-mcp test note\\\\uff0c\\\\u4ece.env\\\\u8bfb\\\\u53d6\\\\u914d\\\\u7f6e #MCP #dotenv<\\\\/p>\\\",\\\"tags\\\":[\\\"MCP\\\",\\\"dotenv\\\"],\\\"updated_at\\\":\\\"2026-12-13 10:28:04\\\",\\\"created_at\\\":\\\"2026-12-13 10:28:04\\\",\\\"linked_memos\\\":[],\\\"linked_count\\\":0,\\\"slug\\\":\\\"MjcwMDQ2NDcz\\\"}}\"}"}]}
callTool返回1: {
  "content": [
    {
      "type": "text",
      "text": "Write success: {\"success\":true,\"message\":\"笔记提交到flomo成功\",\"rawResponse\":\"{\\\"code\\\":0,\\\"message\\\":\\\"\\\\u5df2\\\\u8bb0\\\\u5f55\\\",\\\"memo\\\":{\\\"creator_id\\\":3026241,\\\"source\\\":\\\"incoming_webhook\\\",\\\"memo_from\\\":\\\"api\\\",\\\"content\\\":\\\"<p>TS flomo-mcp test note\\\\uff0c\\\\u4ece.env\\\\u8bfb\\\\u53d6\\\\u914d\\\\u7f6e #MCP #dotenv<\\\\/p>\\\",\\\"tags\\\":[\\\"MCP\\\",\\\"dotenv\\\"],\\\"updated_at\\\":\\\"2026-12-13 10:28:04\\\",\\\"created_at\\\":\\\"2026-12-13 10:28:04\\\",\\\"linked_memos\\\":[],\\\"linked_count\\\":0,\\\"slug\\\":\\\"MjcwMDQ2NDcz\\\"}}\"}"
    }
  ]
}

🔧 call search_note
✅ search result: {
  content: [
    {
      type: 'text',
      text: 'Found 1 notes for "MCP":\n' +
        '[\n' +
        '  {\n' +
        '    "id": 1,\n' +
        '    "content": "今天学习了 MCP 协议 #AI",\n' +
        '    "tag": "AI",\n' +
        '    "created_at": "2026-12-11 10:00:00"\n' +
        '  }\n' +
        ']'
    }
  ]
}

🔌 transport closed
((.venv) ) (base) zengzini@zengzinideMacBook-Air flomo-mcp % 
*/

    // 测试 2：调用 search_note，本地mock搜索
    console.log("\n🔧 call search_note");
    const searchRes = await client.callTool({
      name: "search_note",
      arguments: { keyword: "MCP" },
    });
    if (searchRes.isError) {
      console.log("❌ search result:", searchRes);
    } else {
      console.log("✅ search result:", searchRes);
    }

  } catch (err) {
    // 捕获客户端侧外层异常（连接失败、子进程启动失败等）
    console.error("❌ Client outer exception:", err);
  } finally {
    // 无论成功失败，都清除定时器、关闭传输通道，杀死子进程
    clearTimeout(timeout);
    await transport.close();
    console.log("\n🔌 transport closed");
  }
}

// 执行测试主函数
main();
