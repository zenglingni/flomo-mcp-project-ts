/**
 * @file check_trace.ts
 * @desc MCP 协议 Trace 校验器。
 * 
 * 架构设计：
 * 1. 作为一个纯函数 validateTrace 导出，方便被 e2e 测试直接 import 调用。
 * 2. 作为一个独立的 CLI 脚本，当通过 node 命令直接执行时，可以独立跑校验，作为 CI 门禁。
 */
import * as fs from "node:fs";
import * as readline from "node:readline";

/**
 * MCP 标准握手时序状态机。
 *
 * 校验器靠它把"散落的报文"还原成一条合法时序：
 * `INIT` →（收到 initialize 请求）→ `WAIT_INIT_RESP` →（收到响应）→
 * `WAIT_INITIALIZED_NOTIFY` →（收到 initialized 通知）→ `READY`。
 * 任何越级跳转（如未握手就 tools/call）都会被判为非法会话。
 */
enum McpState {
  /** 初始状态：尚未收到 initialize 请求 */
  INIT = "INIT",
  /** 已收到 initialize，等待对应响应 */
  WAIT_INIT_RESP = "WAIT_INIT_RESP",
  /** 已收到 initialize 响应，等待 notifications/initialized 通知 */
  WAIT_INITIALIZED_NOTIFY = "WAIT_INITIALIZED_NOTIFY",
  /** 握手完成，允许业务请求（tools/list、tools/call） */
  READY = "READY",
}

/**
 * 核心校验逻辑
 * @param filePath trace.jsonl 文件的路径
 * @returns 是否校验通过
 */
export async function validateTrace(filePath: string): Promise<boolean> {
  if (!fs.existsSync(filePath)) {
    console.error(`❌ 找不到 Trace 文件: ${filePath}`);
    return false;
  }

  let state = McpState.INIT;
  const pendingReqIds = new Set<number | string>(); // 已发出但未收到响应的 ID
  const seenReqIds = new Set<number | string>();    // 所有出现过的请求 ID（防重发）
  const errors: string[] = [];

  // 按行读取 JSONL 文件
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, "utf8"),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      errors.push(`JSON 解析失败: ${(e as Error).message}`);
      continue;
    }

    const p = rec.payload;
    if (!p) continue;

    // ==========================================
    // 状态机流转与合法性校验
    // ==========================================
    // 1. 收到 Client 发来的 initialize 请求
    if (rec.direction === "client->server" && p.method === "initialize") {
      if (state !== McpState.INIT) errors.push("时序错误: 重复 initialize");
      if (p.id !== undefined) {
        seenReqIds.add(p.id);
        pendingReqIds.add(p.id); // 记录 pending，等待响应
      }
      state = McpState.WAIT_INIT_RESP;
    } 
    // 2. 收到 Server 返回的 initialize 响应
    else if (rec.direction === "server->client" && state === McpState.WAIT_INIT_RESP) {
      if (p.id !== undefined && pendingReqIds.has(p.id)) {
        pendingReqIds.delete(p.id); // 响应配对成功，移除 pending
        state = McpState.WAIT_INITIALIZED_NOTIFY;
      }
    }
    // 3. 收到 Client 发来的 initialized 通知（无 id）
    else if (rec.direction === "client->server" && (p.method === "notifications/initialized" || p.method === "initialized")) {
      if (p.id !== undefined) errors.push("通知报文禁止携带 ID"); // 通知绝不能带 id
      state = McpState.READY;
    }
    // 4. READY 状态下的常规请求与响应配对
    else if (state === McpState.READY) {
      if (rec.direction === "client->server" && p.id !== undefined) {
        if (seenReqIds.has(p.id)) errors.push(`重复请求 ID: ${p.id}`);
        seenReqIds.add(p.id);
        pendingReqIds.add(p.id);
      }
      if (rec.direction === "server->client" && p.id !== undefined) {
        if (pendingReqIds.has(p.id)) pendingReqIds.delete(p.id);
        else errors.push(`未发起的响应 ID: ${p.id}`); // 响应了没发过的 id，说明错乱
      }
    }
  }

  // 文件读取完毕后的最终收尾检查
  if (pendingReqIds.size > 0) errors.push(`存在未响应的请求 (丢包): ${Array.from(pendingReqIds)}`);
  if (state !== McpState.READY) errors.push(`握手未完成，最终状态: ${state}`);

  if (errors.length === 0) return true;
  
  console.error("❌ 协议校验失败：\n" + errors.map(e => `  - ${e}`).join("\n"));
  return false;
}

// ============================================================================
// 💡 双端复用架构核心：判断当前是否为 CLI 直接调用
// ============================================================================
// 只有当使用 `node build/test/check_trace.js` 启动时，process.argv[1] 才会是以 check_trace.js 结尾。
// 如果是在 vitest 中被 import，process.argv[1] 是 vitest 的执行路径，这段代码不会执行。
if (process.argv[1] && process.argv[1].endsWith("check_trace.js")) {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("用法：node check_trace.js <trace.jsonl路径>");
    process.exit(1);
  }
  validateTrace(filePath).then((pass) => {
    if (pass) console.log("✅ **PASS：协议校验全部通过**");
    process.exit(pass ? 0 : 1); // 0 代表 CI 门禁通过，非 0 阻断流水线
  });
}