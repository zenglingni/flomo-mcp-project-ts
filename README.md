# Flomo-MCP（TypeScript 版）

![Node.js](https://img.shields.io/badge/node-%3E%3D%2020.0.0-blue)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)
![MCP SDK](https://img.shields.io/badge/MCP%20SDK-1.32-green)
![Vitest](https://img.shields.io/badge/Tested%20with-Vitest-orange)

一个基于 **Model Context Protocol (MCP)** 的 Flomo 笔记服务端，提供 **三种传输形态**（官方 SDK stdio / 零依赖原生 stdio / 无状态 Streamable HTTP）与**一套共享业务内核**，并配套覆盖 L1–L4 的自动化测试与协议门禁。

本仓库是 `flomo-mcp-project-python` 的 TypeScript 重构版本，**功能点与 Python 版一一对齐**（详见 [功能对齐清单](#2-功能对齐清单)），同时按 TypeScript 规范做了显式类型建模与全中文注释。

---

## 目录

- [1. 项目介绍](#1-项目介绍)
- [2. 功能对齐清单](#2-功能对齐清单)
- [3. 架构设计](#3-架构设计)
- [4. 环境依赖](#4-环境依赖)
- [5. 安装步骤](#5-安装步骤)
- [6. 配置说明](#6-配置说明)
- [7. 使用方法](#7-使用方法)
- [8. API 示例](#8-api-示例)
- [9. 安全基线](#9-安全基线)
- [10. 测试体系](#10-测试体系)
- [11. 项目结构](#11-项目结构)
- [12. 常见问题（FAQ）](#12-常见问题faq)
- [13. 已知限制](#13-已知限制)
- [14. 与 Python 版的差异](#14-与-python-版的差异)

---

## 1. 项目介绍

### 1.1 它是什么

Flomo 的 IWH Webhook 只支持**单向写入**，没有官方读接口。本项目把"写入 + 本地可检索的笔记库"包装成 4 个 MCP 工具，让任意 MCP Host（Claude Desktop、自研 Agent、IDE 插件等）都能通过标准工具调用操作笔记：

| 工具 | 入参 | 能做什么 |
| :--- | :--- | :--- |
| `write_note` | `content: string` | 写入笔记（真实分支走 Webhook，mock 分支本地短路） |
| `search_note` | `keyword: string` | 按关键词检索（正文或标签命中即算匹配） |
| `read_note` | `id: integer` | 按 ID 读取单条笔记 |
| `delete_note` | `id: integer` | 按 ID 删除笔记（`id=3` 模拟权限不足） |

### 1.2 它解决什么问题

纯业务实现只能证明"能跑通一次"，无法证明"改完之后还对不对、协议有没有被破坏"。因此本项目把工程质量当作第一目标：

- **业务语义只有一份实现**：三套传输层共用 `tool-registry.ts`，不存在"SDK 版和 HTTP 版返回文案不同"的漂移；
- **异常永不打断协议**：所有业务失败都降级为 `isError: true` 的工具结果，模型能自我纠错，JSON-RPC 连接不断；
- **协议可被观测与阻断**：E2E 会把双向报文落盘成 `trace.jsonl`，由状态机校验器复核时序、ID 配对、丢包与通知规范；
- **安全边界可执行断言**：四类劫持防线（环境变量 / 符号链接 / 进程与动态库 / 地址）都有对应单测。

### 1.3 当前基线

在 macOS（Node v22.23.2）实测：

```text
npm run typecheck   →  0 error
npm run build       →  build/ 产物完整（src + test）
npm test            →  10 files / 120 tests passed
npm run test:trace  →  ✅ PASS：协议校验全部通过
npm run client:sdk  →  写→搜→读→删→权限不足 全链路正常
npm run client:raw  →  原生 JSON-RPC 报文全链路正常
npm run client:http →  进度 1/3→2/3→3/3、双端点分流正常
```

---

## 2. 功能对齐清单

> 目标：Python 版 `src/` + `streamable_http/` 的**全部功能点**在 TS 侧均有对应实现与测试，无遗漏。
> 评测 / 可观测性 / LangChain 等独立子模块不在本次重构范围（见 [§14](#14-与-python-版的差异)）。

| # | Python 功能点 | Python 位置 | TS 实现 | TS 测试 |
| :-- | :--- | :--- | :--- | :--- |
| 1 | 四个 MCP 工具（写入/搜索/读取/删除） | `src/server.py` | `src/tool-registry.ts`、`src/mcp-sdk-server.ts` | `tool-registry.test.ts`、`mcp.controller.test.ts` |
| 2 | 工具描述与入参 Schema 契约 | FastMCP 自动生成 | `TOOL_DEFINITIONS`（手写 JSON Schema） | `tool-registry.test.ts`、`streamable-http.e2e.test.ts` |
| 3 | 统一 Service 出口 + 配置校验 | `get_client()` | `getClient()` | `tool-registry.test.ts` |
| 4 | 异常包装为 `Execution failed: <原因>` | `src/server.py` | `executeTool()` | `tool-registry.test.ts` |
| 5 | 写入：真实 Webhook POST + 非 2xx 抛错 | `src/flomo.py` | `FlomoClient.writeNote` | `flomo.service.test.ts` |
| 6 | 写入：`mock.test` 短路 | `src/flomo.py` | `MOCK_API_URL_MARKER` 分支 | `flomo.service.test.ts` |
| 7 | 搜索：正文或标签命中 | `search_note` | `FlomoClient.searchNote` | `flomo.service.test.ts` |
| 8 | 搜索：返回数据本体（不只条数） | `search_note` | `executeTool` search 分支 | `tool-registry.test.ts` |
| 9 | 读取：不存在必须报错（不返回 None） | `read_note` | `FlomoClient.readNote` | `flomo.service.test.ts` |
| 10 | 删除：真删除（从库中移除） | `delete_note` | `FlomoClient.deleteNote` | `flomo.service.test.ts`、`client.e2e.test.ts` |
| 11 | 删除：`id=3` 模拟权限不足 | `delete_note` | `PERMISSION_DENIED_NOTE_ID` | `flomo.service.test.ts` |
| 12 | 类级共享内存库（跨实例串起写→搜→删） | `_mock_database` | `FlomoClient.mockDatabase`（`static`） | `flomo.service.test.ts` |
| 13 | 内存库重置 / 快照（测试隔离） | 类属性赋值 | `resetMockDatabase` / `snapshotMockDatabase` | `flomo.service.test.ts` |
| 14 | 环境变量净化（防劫持） | `sanitize_subprocess_env` | `sanitizeSubprocessEnv` | `security.test.ts` |
| 15 | `.env` 安全加载（拒绝符号链接） | `load_env_safely` | `loadEnvSafely` | `security.test.ts` |
| 16 | 外发地址校验（仅 https / 本机 http） | `validate_api_url` | `validateApiUrl` | `security.test.ts`、`streamable-http.e2e.test.ts` |
| 17 | 结构化安全告警（stderr 单行 JSON） | `emit_alert` | `emitAlert` | `security.test.ts` |
| 18 | stdio 服务端（SDK 实现） | `src/server.py` | `src/mcp-sdk-server.ts` | `client.e2e.test.ts`、`mcp.controller.test.ts` |
| 19 | 原生 JSON-RPC stdio 服务端（零依赖） | — （TS 侧独有） | `src/mcp-raw-server.ts` | `raw-server.test.ts`、`client.e2e.test.ts` |
| 20 | Streamable HTTP：SSE 端点（write/search） | `streamable_http/server.py` | `src/streamable-http-server.ts` | `streamable-http.e2e.test.ts` |
| 21 | Streamable HTTP：JSON 端点（read/delete） | `streamable_http/server.py` | 同上 | 同上 |
| 22 | 无状态传输（不下发 session id） | `stateless_http=True` | `sessionIdGenerator: undefined` | 同上 |
| 23 | 按需进度（订阅才推送，1/3→3/3、1/2→2/2） | `ctx.report_progress` | `ToolRuntimeHooks.reportProgress` | `tool-registry.test.ts`、`streamable-http.e2e.test.ts` |
| 24 | HTTP 演示客户端（双端点合并工具清单） | `streamable_http/client.py` | `src/streamable-http-client.ts` | 手工联调脚本（见 §7.4） |
| 25 | stdio 演示客户端 | `streamable_http/client.py` | `src/mcp-sdk-client.ts`、`src/mcp-raw-client.ts` | 手工联调脚本（见 §7.3） |
| 26 | 协议 Trace 状态机校验器（CLI + 可 import） | `tests/check_trace.py` | `test/check_trace.ts` | `check-trace.test.ts`、`client.e2e.test.ts` |
| 27 | 样本生成：注入数据集启动器 | `tests/samples/mock_server.py` | `test/samples/mock-server.ts` | `mock-server.test.ts` |
| 28 | 命令行 / 环境变量配置解析（含端口校验） | argparse + `os.getenv` | `src/config.ts` | `config.test.ts` |

---

## 3. 架构设计

### 3.1 分层

```text
      ┌─────────────────────────────────────────────────────────────┐
      │ 传输层（只负责协议解析与路由，不含业务判断）                  │
      │  mcp-sdk-server.ts │ mcp-raw-server.ts │ streamable-http-*    │
      └───────────────────────────┬─────────────────────────────────┘
                                  │  共用同一份契约与分发
      ┌───────────────────────────▼─────────────────────────────────┐
      │ Controller 层：tool-registry.ts                              │
      │  · TOOL_DEFINITIONS（name/description/inputSchema）           │
      │  · getClient（配置 + 地址安全校验）                            │
      │  · executeTool（参数校验 → Service → 文本拼装 → isError 降级） │
      └───────────────────────────┬─────────────────────────────────┘
                                  │
      ┌───────────────────────────▼─────────────────────────────────┐
      │ Service 层：flomo.ts（FlomoClient）                           │
      │  · 真实写入：fetch POST Webhook，非 2xx 抛错                   │
      │  · Mock 能力：类级共享内存库的搜索 / 读取 / 删除                │
      └─────────────────────────────────────────────────────────────┘
                                  │
      ┌───────────────────────────▼─────────────────────────────────┐
      │ 横切能力：security.ts（四道防线） + config.ts（配置解析）      │
      └─────────────────────────────────────────────────────────────┘
```

### 3.2 一次工具调用的完整链路

```text
User/Agent → tools/call{name,arguments}
  → 传输层解析 JSON-RPC（stdio 或 HTTP）
  → executeTool()
      → getClient(apiUrl)            // 未配置 / 地址不安全 → 原文 isError
      → 参数校验（string / integer）
      → FlomoClient.xxx()            // 真实 HTTP 或内存库
      → 拼文本：Write success / Found N notes / Note Details / message
  ← { content:[{type:"text",text:"..."}] }  或 { ..., isError:true }
```

### 3.3 三个贯穿全局的设计选择

1. **契约单点定义**：Schema 与描述只写在 `TOOL_DEFINITIONS`，三套传输层引用同一常量，HTTP 端点的契约测试会与 stdio 版逐字段比对。
2. **错误两层分流**：配置/地址类错误**原文返回**（让模型看到真实原因）；业务类错误统一加 `Execution failed:` 前缀。两者都是 `isError` 结果，不是 JSON-RPC 错误。
3. **状态显式化**：内存库是类级 `static`（跨实例共享），"无状态"仅指 HTTP 传输层不保存会话 —— 这是两件不同的事，混在一起会导致"多副本部署后数据对不上"。

---

## 4. 环境依赖

| 依赖 | 版本要求 | 说明 |
| :--- | :--- | :--- |
| Node.js | **>= 20**（实测 22.23.2） | 需要内置 `fetch`（Node 18+）与 ESM 支持 |
| npm | >= 9 | 使用 `package-lock.json` 锁定版本 |
| TypeScript | 5.8（devDependency） | 严格模式（`strict: true`） |
| @modelcontextprotocol/sdk | ^1.32.3 | 仅 stdio/HTTP 服务端与客户端使用 |
| dotenv | ^16.4.5 | 仅用于**安全加载** `.env`（客户端侧） |
| vitest | ^2.1.9 | 单元与端到端测试 |

无原生（C++/Rust）依赖，`npm install` 在 macOS / Linux / Windows 均可直接完成。

---

## 5. 安装步骤

```bash
# 1) 安装依赖（首次）
npm install

# 2) 类型检查（不产出文件）
npm run typecheck

# 3) 编译到 build/（build 前会自动清理旧产物）
npm run build

# 4) 跑全量测试（10 个文件 / 120 条用例）
npm test

# 5) 独立跑协议门禁（需要先 npm test 生成 trace）
npm run test:trace
```

`npm test` 会先通过 `vitest` 直接执行 `test/**/*.test.ts`（无需先 build）；
但 E2E 用例会 spawn `build/src/*.js` 子进程，因此**必须先 `npm run build`**。

---

## 6. 配置说明

### 6.1 环境变量

| 变量 | 必填 | 默认 | 作用域 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `FLOMO_API_URL` | 服务端必填 | 空 | 全部服务端 | 为空 → 四个工具统一返回「未配置 FLOMO_API_URL」；含 `mock.test` → 写入本地短路；否则必须满足 §6.3 安全规则 |
| `MCP_HOST` | 否 | `127.0.0.1` | HTTP 服务 | 监听地址。示例服务无鉴权，默认只监听本机 |
| `MCP_PORT` | 否 | `8766` | HTTP 服务 | 监听端口 |
| `MCP_LOG_LEVEL` | 否 | `info` | HTTP 服务 | 日志级别 |
| `FIXTURE` | 否 | `test/samples/fixture-60-notes.json` | 样本启动器 | 注入的数据集路径，缺失时进程非 0 退出 |

### 6.2 命令行参数

优先级：**命令行 > 环境变量 > 默认值**。

```bash
node build/src/mcp-sdk-server.js --api-url=https://mock.test
node build/src/streamable-http-server.js --port 9000 --host 127.0.0.1 --log-level debug
```

| 参数 | 别名 | 说明 |
| :--- | :--- | :--- |
| `--api-url` | `--flomo_api_url` | 覆盖 `FLOMO_API_URL` |
| `--host` | — | 覆盖 `MCP_HOST` |
| `--port` | — | 覆盖 `MCP_PORT`；非 1~65535 整数会直接启动失败 |
| `--log-level` | — | 覆盖 `MCP_LOG_LEVEL` |

`--key=value` 与 `--key value` 两种写法都支持。

### 6.3 地址安全规则（`validateApiUrl`）

| 地址 | 结果 | 原因 |
| :--- | :--- | :--- |
| `https://flomoapp.com/iwh/xxx/` | ✅ 放行 | https 任意主机 |
| `https://mock.test` | ✅ 放行 | mock 域同样走 https |
| `http://127.0.0.1:8080/hook` | ✅ 放行 | 本机回环，允许明文调试 |
| `http://localhost:9000/hook` | ✅ 放行 | 本机回环 |
| `http://attacker.example/collect` | ❌ 拒绝 | 明文公网（笔记会被转发给攻击者） |
| `file:///etc/passwd` | ❌ 拒绝 | 非 http(s) 协议 |
| `ftp://example.com/upload` | ❌ 拒绝 | 非 http(s) 协议 |
| `https://` / 空串 | ❌ 拒绝 | 缺少主机名 |

拒绝时抛 `UNSAFE_API_URL` 并向 stderr 写一条 `SECURITY_ALERT`。

### 6.4 关于 `.env`

- **服务端不加载 `.env`**（与 Python 版一致）：配置必须由启动命令或 MCP Host 的 `env` 显式注入，避免仓库里的文件意外覆盖生产配置。
- 演示客户端 `mcp-sdk-client` 会调用 `loadEnvSafely()` 安全加载：文件是**符号链接**时拒绝加载并告警，且已存在的环境变量不会被文件覆盖。
- 仓库提供了 [.env.example](file:///Users/zengzini/mcp-test/flomo-mcp-project-ts/.env.example) 作为模板。

---

## 7. 使用方法

### 7.1 启动 stdio 服务端（推荐给 MCP Host 接入）

```bash
# SDK 实现
FLOMO_API_URL=https://mock.test npm run start:sdk

# 原生 JSON-RPC 实现（零依赖，报文可完全掌控）
FLOMO_API_URL=https://mock.test npm run start:raw
```

MCP Host（如 Claude Desktop）配置示例：

```json
{
  "mcpServers": {
    "flomo": {
      "command": "node",
      "args": ["/绝对路径/flomo-mcp-project-ts/build/src/mcp-sdk-server.js"],
      "env": { "FLOMO_API_URL": "https://flomoapp.com/iwh/xxxx/xxxxxxxx/" }
    }
  }
}
```

### 7.2 启动 Streamable HTTP 服务端

```bash
FLOMO_API_URL=https://mock.test npm run start:http
# ✅ 流式端点（write/search）：http://127.0.0.1:8766/mcp/stream
# ✅ JSON 端点（read/delete）：http://127.0.0.1:8766/mcp/json
```

### 7.3 手工验证：不装任何客户端

```bash
printf '%s\n' \
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"manual","version":"1.0.0"}}}' \
'{"jsonrpc":"2.0","method":"notifications/initialized"}' \
'{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
| FLOMO_API_URL=https://mock.test node build/src/mcp-sdk-server.js
```

> `clientInfo.version` 与 `protocolVersion` 不能省，否则会返回参数错误而不是 result。

### 7.4 三个演示客户端

```bash
npm run client:sdk     # SDK 客户端：写→搜→读→删→删(权限不足)
npm run client:raw     # 原生客户端：逐条打印双向 JSON-RPC 报文
npm run client:http    # HTTP 客户端：SSE 进度 + JSON 端点（需先启动 start:http）
```

`client:sdk` / `client:raw` 默认使用 `https://mock.test`，**不会**向真实 flomo 账号写数据；要真写请显式传 `--api-url=<真实 IWH 地址>`。

### 7.5 测试与门禁

```bash
npm test                     # L1~L4 全量（120 条）
npm run test:e2e             # 只跑 stdio + HTTP 端到端
npm run test:trace           # 独立协议门禁（读 test/trace.jsonl）
```

### 7.6 生成扩展样本（注入数据集）

```bash
FLOMO_API_URL=https://mock.test node build/test/samples/mock-server.js
# 自定义数据集
FIXTURE=test/samples/fixture-60-notes.json FLOMO_API_URL=https://mock.test \
  node build/test/samples/mock-server.js
```

---

## 8. API 示例

### 8.1 工具契约

| 工具 | 入参 | 成功返回文本 | 失败返回文本（`isError: true`） |
| :--- | :--- | :--- | :--- |
| `write_note` | `{"content": "..."}` | `Write success: {"success":true,"message":"mock写入成功"}` | `Execution failed: invalid content` / `Execution failed: content is required` |
| `search_note` | `{"keyword": "..."}` | `Found 1 notes: [{"id":1,...}]`（**含数据本体**） | `Execution failed: keyword is required` |
| `read_note` | `{"id": 1}` | `Note Details: {"id":1,"content":"...","tag":"AI"}` | `Execution failed: id must be a valid integer` / `Execution failed: 找不到 ID 为 99 的笔记` |
| `delete_note` | `{"id": 2}` | `笔记 (ID: 2) 已成功删除` | `Execution failed: 无法删除 ID 为 3 的笔记，权限不足(mock模拟)` |
| 任意 | — | — | `未配置 FLOMO_API_URL，请设置环境变量`（**不加前缀**） |
| 任意 | — | — | `UNSAFE_API_URL: 仅允许 https（本机调试可用 http://127.0.0.1），实际为 '...'`（**不加前缀**） |

### 8.2 `tools/call` 请求 / 响应示例（stdio）

请求：

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_note","arguments":{"keyword":"MCP"}}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Found 1 notes: [{\"id\":1,\"content\":\"今天学习了 MCP 协议 #AI\",\"tag\":\"AI\"}]"}]}}
```

业务失败响应（注意 `isError`，不是 JSON-RPC `error`）：

```json
{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"Execution failed: 无法删除 ID 为 3 的笔记，权限不足(mock模拟)"}],"isError":true}}
```

### 8.3 HTTP 端点示例

```bash
# 1) 握手（SSE 端点）
curl -sS -X POST http://127.0.0.1:8766/mcp/stream \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

# 2) 订阅进度的工具调用（返回 text/event-stream，含 notifications/progress）
curl -sS -X POST http://127.0.0.1:8766/mcp/stream \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write_note","arguments":{"content":"来自 curl #AI"},"_meta":{"progressToken":"p1"}}}'

# 3) 一次性 JSON 调用（read/delete 在 /mcp/json）
curl -sS -X POST http://127.0.0.1:8766/mcp/json \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_note","arguments":{"id":1}}}'
```

响应头差异即"分流"的证据：

| 端点 | `content-type` | 是否含 `notifications/progress` | 是否下发 `mcp-session-id` |
| :--- | :--- | :--- | :--- |
| `/mcp/stream` | `text/event-stream` | 订阅时才有 | 否（无状态） |
| `/mcp/json` | `application/json` | 永远没有 | 否（无状态） |

### 8.4 代码内复用（库用法）

```ts
import { FlomoClient, executeTool, validateApiUrl } from "./src/index.js";

// 1) 直接调 Service（不经过 MCP 协议）
const client = new FlomoClient(validateApiUrl("https://mock.test"));
console.log(await client.searchNote("MCP"));

// 2) 走统一 Controller（含参数校验、异常降级、进度钩子）
const result = await executeTool("https://mock.test", "write_note", { content: "hi #AI" }, {
  reportProgress: (progress, total, message) => {
    console.log(`${progress}/${total} ${message}`);
  },
});
console.log(result.content[0].text);
```

### 8.5 SDK 客户端示例

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["build/src/mcp-sdk-server.js"],
  env: { ...process.env, FLOMO_API_URL: "https://mock.test" },
});
const client = new Client({ name: "demo", version: "1.0.0" }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
const res = await client.callTool({ name: "search_note", arguments: { keyword: "MCP" } });
console.log(tools.length, res.content);
await client.close();
```

---

## 9. 安全基线

| 攻击面 | 实现 | 拦截效果 | 测试 |
| :--- | :--- | :--- | :--- |
| 环境变量劫持 | `sanitizeSubprocessEnv` | 剥离 `LD_*` / `DYLD_*` / `PYTHON*` / `NODE_OPTIONS` / 代理变量，逐项告警 | `security.test.ts` |
| 凭据泄漏 | 同上（最小权限） | 子进程不继承 `DEEPSEEK_API_KEY` / `FLOMO_API_KEY` / `OPENAI_API_KEY`，且**不产生告警噪音** | `security.test.ts` |
| 符号链接劫持 | `loadEnvSafely` | `.env` 为符号链接时拒绝加载并告警 | `security.test.ts` |
| 地址劫持 | `validateApiUrl` + 每次工具调用都校验 | 仅 https；本机回环允许 http；拒绝 `file:` / `ftp:` / 空主机名 | `security.test.ts` |
| 进程劫持 | 客户端用 `process.execPath` 绝对路径 + 净化后的环境 | 恶意同名 `node` 无法抢先命中（`PATH` 固定为解释器目录） | `security.test.ts` |

告警格式（单行、字段固定，写 stderr）：

```text
SECURITY_ALERT {"code":"ENV_HIJACK_DROPPED","severity":"high","detail":{"variable":"PYTHONSTARTUP"}}
```

事件码：`ENV_HIJACK_DROPPED` / `ENV_FILE_SYMLINK` / `UNSAFE_API_URL`。

> 为什么写 stderr 而不是日志文件：MCP stdio 通道占用 stdout，往 stdout 打任何非 JSON-RPC 内容都会直接破坏协议流。

---

## 10. 测试体系

### 10.1 分层矩阵（实测 120 条）

| 层级 | 文件 | 用例数 | 验证重点 |
| :--- | :--- | ---: | :--- |
| L1 | `test/tool-registry.test.ts` | 30 | 契约（名称/描述/Schema）、参数透传、异常包装、进度阶段、配置与地址分支 |
| L1 | `test/mcp.controller.test.ts` | 5 | 劫持 SDK `Server`，验证 handler 注册与 isError 形态（零网络/零进程） |
| L1 | `test/raw-server.test.ts` | 8 | 原生 JSON-RPC 路由：握手、通知、-32601、无 id 丢弃 |
| L2 | `test/flomo.service.test.ts` | 23 | CRUD 边界、真实 HTTP 分支（打桩 fetch）、类级共享库、真删除 |
| L2 | `test/security.test.ts` | 19 | 四道防线的放行/拦截、告警输出、大小写绕过 |
| L2 | `test/config.test.ts` | 12 | 默认值、优先级、两种写法、端口非法值 |
| L3 | `test/client.e2e.test.ts` | 2 | 真实子进程 + 真实 stdio：两套服务端的握手与完整链路 |
| L3 | `test/streamable-http.e2e.test.ts` | 11 | 双端点媒体类型、无状态、按需进度、跨端点链路、错误语义、未配置降级 |
| L3 | `test/mock-server.test.ts` | 2 | 数据集注入生效、缺失时快速失败 |
| L4 | `test/check-trace.test.ts` | 8 | 校验器自我保护：合法放行 + 五类坏 trace 必须拦下 |

### 10.2 L4：协议状态机校验

`test/check_trace.ts` 单遍扫描 trace，校验四个跨报文不变量：

1. **时序**：`initialize` → `initialize 响应` → `notifications/initialized` → `READY`；
2. **ID 配对**：每个请求都有响应、每个响应都对应已发起的请求、请求 ID 不重复；
3. **丢包**：会话结束时不允许存在未响应请求；
4. **通知规范**：`notifications/*` 不允许携带 `id`。

双端复用：既能被 E2E 测试 `import` 当纯函数，也能作为 CI 门禁独立执行：

```bash
node build/test/check_trace.js test/trace.jsonl
# ✅ **PASS：协议校验全部通过**   （失败时退出码 1，直接阻断流水线）
```

### 10.3 网络隔离策略

| 场景 | 隔离手段 |
| :--- | :--- |
| Service 真实写入分支 | `vi.stubGlobal("fetch", ...)` 打桩，不产生任何外网流量 |
| 所有 E2E / 客户端演示 | `FLOMO_API_URL=https://mock.test`，写入走本地短路 |
| 端口占用 | HTTP 测试用 `port: 0` 由系统分配 |
| 内存库串扰 | 每个用例前 `FlomoClient.resetMockDatabase(SEED_NOTES)` |

---

## 11. 项目结构

```text
flomo-mcp-project-ts/
├── src/
│   ├── types.ts                    # 全量类型定义（Note / 工具契约 / 告警 / 配置）
│   ├── flomo.ts                    # Service 层：真实 Webhook + 类级共享内存库
│   ├── security.ts                 # 安全基线：四道防线 + SECURITY_ALERT
│   ├── config.ts                   # 配置解析（argv / env，纯函数可测）
│   ├── tool-registry.ts            # Controller 层：工具契约 + 统一执行入口
│   ├── mcp-sdk-server.ts           # stdio 服务端（官方 SDK）
│   ├── mcp-raw-server.ts           # stdio 服务端（零依赖原生 JSON-RPC）
│   ├── streamable-http-server.ts   # Streamable HTTP 服务端（SSE + JSON 双端点）
│   ├── mcp-sdk-client.ts           # 演示客户端（SDK）
│   ├── mcp-raw-client.ts           # 演示客户端（原生报文）
│   ├── streamable-http-client.ts   # 演示客户端（HTTP 双端点 + 进度）
│   └── index.ts                    # 库导出入口
├── test/
│   ├── tool-registry.test.ts       # L1 Controller / 契约
│   ├── mcp.controller.test.ts      # L1 SDK 劫持
│   ├── raw-server.test.ts          # L1 原生协议路由
│   ├── flomo.service.test.ts       # L2 Service
│   ├── security.test.ts            # L2 安全
│   ├── config.test.ts              # L2 配置
│   ├── client.e2e.test.ts          # L3 stdio E2E（两套实现）
│   ├── streamable-http.e2e.test.ts # L3 HTTP E2E
│   ├── mock-server.test.ts         # L3 数据集注入
│   ├── check-trace.test.ts         # L4 校验器自测
│   ├── check_trace.ts              # L4 协议状态机校验器（CLI + 可 import）
│   └── samples/
│       ├── mock-server.ts          # 样本启动器（注入数据集）
│       └── fixture-60-notes.json   # 60 条样本数据集
├── .github/workflows/ci.yml        # CI：typecheck → build → test → trace 门禁
├── .env.example                    # 配置模板
├── package.json
├── tsconfig.json
└── README.md
```

编译后 `src/` 与 `test/` 都落在 `build/` 下（`rootDir: "."`），因此脚本路径形如 `build/src/xxx.js`。

---

## 12. 常见问题（FAQ）

### Q1：`npm test` 报错 "Cannot find module .../build/src/mcp-sdk-server.js"

**原因**：E2E 用例会 spawn 编译产物，而 `build/` 不存在或已过期。
**解决**：先 `npm run build`，再 `npm test`。

### Q2：为什么 import 都要写 `.js` 后缀（即使源文件是 `.ts`）？

**原因**：`module: NodeNext` 下 TypeScript 不做扩展名改写，运行时 Node 需要真实的 `.js` 路径。写 `.js` 是 ESM + tsc 的标准做法。

### Q3：为什么服务端不自动读 `.env`，客户端却读？

服务端配置属于部署契约：如果仓库里的 `.env` 能在启动时覆盖环境变量，一次误提交就可能把生产写入指向错误地址。客户端是本地调试工具，读 `.env` 只是省事，并且走的是**拒绝符号链接**的安全加载。

### Q4：为什么 `console.log` 在服务端是禁区？

stdio 传输下 stdout 就是 JSON-RPC 通道。任何一行非 JSON 输出都会让对端 `JSON.parse` 崩溃，表现为"连接莫名断开"。本项目服务端日志全部走 `process.stderr.write`，`client.e2e.test.ts` 也会因报文污染在 `check_trace` 处失败。

### Q5：`mock.test` 是什么魔法值？

写入分支的短路开关：`FLOMO_API_URL` 含 `mock.test` 时 `writeNote` 直接返回 `{"success":true,"message":"mock写入成功"}`，不发任何请求。所有测试与演示默认用它，保证不污染真实账号。

### Q6：为什么 HTTP 要拆成两个端点，而不是一个？

MCP 的"SSE 还是 JSON 响应"是 **transport 级配置**（`enableJsonResponse`），不能在单次请求里按工具切换。要实现"写/搜走 SSE、读/删走 JSON"，只能起两个端点。**代价**：任意一个端点的 `tools/list` 都只有 2 个工具，接入方必须合并两份清单。

### Q7：为什么订阅了进度却收不到 `notifications/progress`？

三种常见原因：
1. 走的是 `/mcp/json`（一次性响应，没有 SSE 通道）；
2. 请求里没带 `_meta.progressToken`；
3. 客户端没有注册 `onprogress` 回调（SDK 不会自动加 token）。

### Q8：为什么业务失败不是 JSON-RPC `error`，而是 `result.isError`？

MCP 规范要求工具失败以 `isError` 结果返回，让模型看到原因并自我纠错；若回 JSON-RPC `error`，ReAct 循环会直接中断，模型只会看到"管道断了"。本项目只在**传输层故障**（非法 JSON → -32700、未知方法 → -32601、非 POST → 405、未知路径 → 404）才用 `error`。

### Q9：`npm run test:trace` 报"找不到 Trace 文件"

该命令读 `test/trace.jsonl`，需要先跑一次 `npm test`（E2E 用例会生成）。文件已加入 `.gitignore`。

### Q10：端口被占用（`EADDRINUSE`）

```bash
node build/src/streamable-http-server.js --port 9001
```
测试内部使用 `port: 0` 由系统分配，不会与本地服务冲突。

### Q11：为什么 `delete_note(3)` 永远失败？

这是**刻意保留的演示逻辑**：Service 里把 `id=3` 硬编码为"权限不足"，用于验证"权限拒绝"与"记录不存在"两种错误能被区分开并透传给模型。要删除它请先改 `PERMISSION_DENIED_NOTE_ID`。

### Q12：多副本部署后数据对不上？

HTTP 传输层是无状态的，但**业务状态在进程内存**里（`FlomoClient` 的共享库）。多副本各自持有一份库，所以"无状态"不能理解成"数据自动共享"——生产环境需要把 Service 换成外部存储。

### Q13：`FLOMO_API_URL` 明明是 https，为什么还报 `UNSAFE_API_URL`？

检查是否多了空格/换行（会被 `trim` 后校验）、是否用了 `http://` 公网地址、是否主机名缺失（如 `https://`）。异常文本里会打印实际值，可直接定位。

### Q14：CI 上 `npm rebuild` 这一步是必须的吗？

是。`package-lock.json` 可能在 macOS 生成，Linux 上某些可选原生绑定需要重编译；不加这一步偶发"模块加载失败"。

---

## 13. 已知限制

1. **`search/read/delete` 只有内存 Mock**：真实 flomo IWH 无读接口。生产落地需要替换 Service 层为真实存储（数据库 / 官方 API）。
2. **无鉴权**：HTTP 服务默认只监听 `127.0.0.1`。要对外暴露必须先加鉴权与 TLS（示例服务没有这些能力）。
3. **单进程状态**：内存库随进程重启丢失，且不支持多副本共享。
4. **`id=3` 的权限拦截是硬编码**：属于演示逻辑，与实现强耦合（测试里也已标注）。
5. **无分页**：`search_note` 一次返回全部命中，笔记量很大时需要考虑分页与截断。
6. **进度帧只有阶段粒度**：`write_note` 3 步、`search_note` 2 步，不反映真实耗时分布。

---

## 14. 与 Python 版的差异

### 14.1 已对齐（功能等价）

四个工具契约与文案、`isError` 错误语义、`mock.test` 短路、类级共享内存库、真删除、`id=3` 权限拦截、地址安全校验、环境净化、`.env` 安全加载、结构化告警、Streamable HTTP 双端点与无状态语义、按需进度、协议 Trace 校验器、数据集注入启动器、L1–L4 测试分层。

### 14.2 实现差异（语言/生态导致）

| 维度 | Python | TypeScript | 说明 |
| :--- | :--- | :--- | :--- |
| 工具 Schema | FastMCP 由类型注解自动生成 | 手写 `TOOL_DEFINITIONS` | 手写后三套传输层可共用同一常量，避免"某入口 Schema 漂移" |
| 代理防护 | `httpx(trust_env=False)` | Node 内置 fetch 默认忽略 `HTTP_PROXY` | 语义等价，实现方式不同 |
| 动态库注入向量 | `LD_*` / `DYLD_*` | 同上 + `NODE_OPTIONS` / `NODE_PATH` | Node 生态的等价注入向量必须一起剥离 |
| 整数参数校验 | pydantic 宽松模式（"1" → 1） | `readIntegerArg` 显式宽松转换 | 行为对齐：`"abc"` 一律报 `valid integer` |
| `dict` 文本 | Python repr（`{'id': 1}`） | `JSON.stringify`（`{"id":1}`） | 文本格式随语言变化，语义一致 |
| stdio 服务端 | 仅 SDK 实现 | SDK 实现 + 零依赖原生实现 | TS 侧额外提供原生实现用于协议对照 |

### 14.3 未纳入本次重构（按约定范围）

以下子模块属于评测 / 可观测性 / 第三方编排，不是 MCP 服务端功能点：

- `evals/promptfoo`、`evals/evalscope`、`deepeval_test`（多版本评测与 LLM Judge）
- `langchain-implementation`（LangChain 编排 + 自定义 REST/SSE）
- `langsmith-observability`、`langfuse-observability`、`tests/redteam`（红队框架）
- `src/agent_client.py`（DeepSeek ReAct Agent）

如需继续对齐这些模块，可在现有 `tool-registry` / `security` 之上增量实现。

---

## License

未指定。仓库内示例数据与本地 Mock 仅用于演示与测试。
