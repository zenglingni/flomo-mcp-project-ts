import { spawn } from "child_process";
import * as readline from "readline";

// ✅ 改成：
const serverProc = spawn("node", ["build/src/mcp-raw-server.js"], { 
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "inherit"]
});

let requestId = 1;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();

const rl = readline.createInterface({
  input: serverProc.stdout!,
  output: undefined, // 💡 修复：必须为 undefined，不能为 null
  terminal: false
});

rl.on("line", (line) => {
  console.log("\n【← 收到服务端原始报文】", line);
  try {
    const msg = JSON.parse(line);
    console.log("\n【← 收到服务端格式化报文】", JSON.stringify(msg, null, 2));
    console.log("    message id：", msg.id);

    if ("id" in msg && (msg.result || msg.error)) {
      const cb = pending.get(msg.id);
      if (!cb) return;
      pending.delete(msg.id);

      if (msg.error) {
        cb.reject(new Error(JSON.stringify(msg.error)));
      } else {
        cb.resolve(msg.result);
      }
    }
  } catch (err: any) {
    // 💡 修复：显式声明 any 处理 unknown
    console.error("❌ JSON解析失败：", err.message, "原始行：", line);
  }
});

// 💡 修复：补全参数类型声明
function sendRequest(method: string, params: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = requestId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    const jsonStr = JSON.stringify(payload);
    console.log("\n【→ 发送报文】", jsonStr);
    serverProc.stdin!.write(jsonStr + "\n");
    pending.set(id, { resolve, reject });
  });
}

async function main() {
  try {
    console.log("===== 1. initialize 握手阶段 =====");
    await sendRequest("initialize", {
      protocolVersion: "0.1.0",
      capabilities: {},
      clientInfo: { name: "raw-client", version: "1.0.0" }
    });

    const notify = { jsonrpc: "2.0", method: "notifications/initialized", params: {} };
    serverProc.stdin!.write(JSON.stringify(notify) + "\n");

    console.log("\n===== 2. tools/list 获取工具列表 =====");
    await sendRequest("tools/list", {});

    console.log("\n===== 3. tools/call 调用工具 =====");
    await sendRequest("tools/call", {
      name: "search_note", // 改成测试 search_note 避免真实请求
      arguments: { keyword: "MCP" }
    });

  } catch (e) {
    console.error("\n❌ 客户端捕获异常：", e);
  } finally {
    // 💡 优雅关闭：关闭子进程的输入流，等待子进程退出后，自身退出
    serverProc.stdin!.end();
    serverProc.on("close", (code) => {
      console.log(`\n🛑 MCP 服务子进程退出，代码: ${code}`);
      process.exit(0);
    });
  }
}


main();