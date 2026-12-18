# Flomo MCP Server（TypeScript 版）

> 用 Model Context Protocol 把 flomo 笔记接进 AI 客户端：**写入 / 搜索 / 读取 / 删除**四个工具，
> 三套传输实现（SDK stdio、零依赖原生 JSON-RPC、Streamable HTTP 双端点），
> 146 条自动化用例 + 覆盖率硬门禁，可直接编译运行。

当前基线（macOS / Node v22.23.2 实测）：

```text
npm run typecheck     → 0 error（strict + NodeNext）
npm run build         → build/src + build/test 产物完整
npm test              → 13 files / 146 tests passed
npm run test:coverage → 行 99.46% / 分支 95.68% / 函数 97.77%（门禁 90 / 85 / 85）
npm run test:trace    → ✅ PASS：协议校验全部通过
```

---

## 目录

- [1. 项目介绍](#1-项目介绍)
- [2. 功能清单](#2-功能清单)
- [3. 架构设计](#3-架构设计)
- [4. 项目结构](#4-项目结构)
- [5. 环境依赖](#5-环境依赖)
- [6. 安装与构建](#6-安装与构建)
- [7. 配置说明](#7-配置说明)
- [8. 使用方法](#8-使用方法)
- [9. API 示例](#9-api-示例)
- [10. 安全基线](#10-安全基线)
- [11. 质量保障](#11-质量保障)
- [12. 常见问题（FAQ）](#12-常见问题faq)
- [13. 已知限制](#13-已知限制)
- [14. 与 Python 版的差异](#14-与-python-版的差异)
- [测试规范（docs/testing.md）](docs/testing.md)

---

## 1. 项目介绍

### 1.1 它是什么

一个把 [flomo](https://flomoapp.com) 笔记能力暴露给任意 MCP Host（Trae / Claude Desktop / Cursor 等）
的 **MCP Server**。客户端连上后，模型可以直接：

- 把对话里的结论写进 flomo（支持 `#标签`）；
- 按关键词检索笔记正文与标签；
- 按 ID 读取单条笔记；
- 按 ID 删除笔记。

### 1.2 它解决什么问题

| 痛点 | 本项目做法 |
| :--- | :--- |
| 每个客户端/模型各写一套笔记写入逻辑 | 用 MCP 标准协议暴露工具，任何 Host 一次接入 |
| 写入失败只回"执行失败"，模型无法纠错 | 业务异常统一带**真实原因**（`Execution failed: keyword is required`），并保持 `isError` 语义不打断 ReAct 循环 |
| 明文 HTTP 地址导致笔记内容被中间人截获 | 内建地址校验：仅 `https`（本机回环可用 `http`），拒绝时输出 `SECURITY_ALERT` |
| 长耗时工具调用在客户端侧"假死" | SSE 端点按需推送进度帧（`write` 3 段、`search` 2 段） |
| 服务端 stdout 被日志污染导致协议崩溃 | 所有服务端日志强制走 stderr，并有 E2E + Trace 门禁兜底 |

### 1.3 核心特性

- **三套传输，一份业务内核**：`tool-registry` 是唯一的工具契约与分发入口，三套入口只负责协议与传输，避免"某个入口忘了校验参数"的偏差。
- **真实可跑的 HTTP 双端点**：`/mcp/stream`（SSE + 进度）、`/mcp/json`（一次性 JSON），均无状态（不下发 `mcp-session-id`）。
- **零依赖原生 JSON-RPC 实现**：不依赖 SDK 也能跑 stdio，用于 SDK 出现兼容性问题时接管底层协议。
- **分层测试 + 硬门禁**：L1 单元 / L2 集成 / L3 端到端 / L4 协议状态机，覆盖率阈值不达标直接阻断提交与合并。
- **类型严格**：`strict: true`、`NodeNext` 模块解析，全部对外接口有显式类型声明与中文注释。

### 1.4 技术栈

| 类别 | 选型 | 说明 |
| :--- | :--- | :--- |
| 语言 | TypeScript 5.8 | `target ES2022`、`module NodeNext`、`strict` |
| 运行时 | Node.js ≥ 20 | 依赖内置 `fetch`、`AbortSignal.timeout` |
| 协议 SDK | `@modelcontextprotocol/sdk` 1.32 | 官方 SDK（stdio + Streamable HTTP） |
| 测试 | Vitest 2.1 + `@vitest/coverage-v8` | 原生 ESM/TS，零插桩覆盖率 |
| 配置 | `dotenv` 16 | 仅演示客户端使用，且走安全加载 |
| 门禁 | Husky 9 + GitHub Actions | 提交/推送/PR 三阶段拦截 |

---

## 2. 功能清单

### 2.1 MCP 工具矩阵

| 工具名 | 入参 | 成功返回（文本） | 典型失败文本 |
| :--- | :--- | :--- | :--- |
| `write_note` | `content: string`（必填，可带 `#标签`） | `Write success: {"success":true,...}` | `Execution failed: content is required` |
| `search_note` | `keyword: string`（必填，正文或标签命中） | `Found 2 notes: [{"id":1,...}]` | `Execution failed: keyword is required` |
| `read_note` | `id: integer`（必填） | `Note Details: {"id":1,...}` | `Execution failed: 找不到 ID 为 99 的笔记` |
| `delete_note` | `id: integer`（必填） | `笔记 (ID: 2) 已成功删除` | `Execution failed: 无法删除 ID 为 3 的笔记，权限不足(mock模拟)` |

补充约定：

- `search_note` **返回数据本体**（不只条数），避免模型再补一次 `read_note`；
- `delete_note` 只回文案，因为删除语义对模型只有"成功与否"；
- 整数字符串（如 `"12"`）会被受控转换，兼容部分 Host 的序列化差异；
- 配置类错误（未配置 / 地址不安全）**不加** `Execution failed` 前缀，让模型直接看到真实原因。

### 2.2 功能点对齐清单

> 目标：Python 版 `src/` + `streamable_http/` 的**全部功能点**在 TS 侧均有对应实现与测试。

| # | 功能点 | Python 版 | TS 实现 | 验证用例 |
| ---: | :--- | :--- | :--- | :--- |
| 1 | 四个 MCP 工具 | `src/server.py` | `src/tool-registry.ts`、`src/mcp-sdk-server.ts` | `unit/tool-registry.test.ts`、`unit/mcp.controller.test.ts` |
| 2 | 工具描述与入参 Schema 契约 | FastMCP 自动生成 | `TOOL_DEFINITIONS`（手写 JSON Schema） | `unit/tool-registry.test.ts`、`integration/streamable-http.integration.test.ts` |
| 3 | 统一 Service 出口 + 配置校验 | `get_client()` | `getClient()` | `unit/tool-registry.test.ts` |
| 4 | 异常包装为 `Execution failed: <原因>` | `src/server.py` | `executeTool()` | `unit/tool-registry.test.ts` |
| 5 | 写入走 flomo IWH Webhook | `httpx` POST | `fetch` POST（`application/x-www-form-urlencoded`） | `unit/flomo.service.test.ts` |
| 6 | 搜索：正文 + 标签双向匹配 | `search_note` | `FlomoClient.searchNote` | `unit/flomo.service.test.ts` |
| 7 | 搜索：返回数据本体（不只条数） | `search_note` | `executeTool` search 分支 | `unit/tool-registry.test.ts` |
| 8 | 读取：不存在时中文提示 | `read_note` | `FlomoClient.readNote` | `unit/flomo.service.test.ts` |
| 9 | 删除：真删除（从库中移除） | `delete_note` | `FlomoClient.deleteNote` | `unit/flomo.service.test.ts`、`e2e/stdio.e2e.test.ts` |
| 10 | 删除：`id=3` 权限拦截演示 | `delete_note` | `PERMISSION_DENIED_NOTE_ID` | `unit/flomo.service.test.ts` |
| 11 | 类级共享内存库（跨调用可见） | 模块级 `mock_db` | `FlomoClient` 静态字段 | `unit/flomo.service.test.ts`、`integration/mcp-protocol.integration.test.ts` |
| 12 | 数据集注入 / 快照 / 重置 | 测试工具 | `resetMockDatabase` / `snapshotMockDatabase` | `unit/flomo.service.test.ts` |
| 13 | `mock.test` 写入短路（不触网） | 有 | `MOCK_API_URL_MARKER` | `unit/flomo.service.test.ts` |
| 14 | 配置解析（argv + env，CLI 优先） | `argparse` + `os.getenv` | `readServerConfig` / `parseArgv` | `unit/config.test.ts`、`integration/server-wiring.integration.test.ts` |
| 15 | 外发地址校验（仅 https / 本机 http） | `validate_api_url` | `validateApiUrl` | `unit/security.test.ts`、`integration/streamable-http.integration.test.ts` |
| 16 | 结构化安全告警 | `SECURITY_ALERT` | `emitAlert` + `SECURITY_ALERT_CODES` | `unit/security.test.ts` |
| 17 | 子进程环境净化（劫持变量 / 凭据 / PATH） | `sanitize_env` | `sanitizeSubprocessEnv` | `unit/security.test.ts` |
| 18 | `.env` 安全加载（拒绝符号链接、不覆盖已有变量） | `load_dotenv(override=False)` | `loadEnvSafely` | `unit/security.test.ts` |
| 19 | stdio 服务端（SDK 实现） | `src/server.py` | `src/mcp-sdk-server.ts` | `unit/mcp.controller.test.ts`、`e2e/stdio.e2e.test.ts` |
| 20 | 原生 JSON-RPC stdio 服务端（零依赖） | —（TS 侧独有） | `src/mcp-raw-server.ts` | `unit/raw-server.test.ts`、`e2e/stdio.e2e.test.ts` |
| 21 | Streamable HTTP：SSE 端点（write/search） | `streamable_http/server.py` | `/mcp/stream` | `integration/streamable-http.integration.test.ts` |
| 22 | Streamable HTTP：JSON 端点（read/delete） | 同上 | `/mcp/json` | 同上 |
| 23 | 无状态（无 `mcp-session-id`） | 有 | 双端点均无状态 | 同上 |
| 24 | 按需进度（订阅才推送；1/3→3/3、1/2→2/2） | `ctx.report_progress` | `ToolRuntimeHooks.reportProgress` | `unit/tool-registry.test.ts`、`integration/streamable-http.integration.test.ts` |
| 25 | 协议 Trace 状态机校验器（CLI + 可 import） | `tests/check_trace.py` | `test/check_trace.ts` | `unit/check-trace.test.ts`、`e2e/stdio.e2e.test.ts` |
| 26 | 样本生成：注入数据集启动器 | `tests/samples/mock_server.py` | `test/samples/mock-server.ts` | `e2e/mock-server.e2e.test.ts` |
| 27 | 演示客户端（SDK / 原生 / HTTP） | 脚本 | `src/*-client.ts` | `npm run client:sdk / client:raw / client:http` |

未纳入本次重构的独立子模块（评测、可观测性、LangChain 集成）见 [§14.3](#143-未纳入本次重构按约定范围)。

---

## 3. 架构设计

### 3.1 分层

```text
┌──────────────────────────────────────────────────────────────────┐
│ 传输层（三选一，可同时运行）                                        │
│  mcp-sdk-server.ts      stdio（官方 SDK，Server + StdioTransport）│
│  mcp-raw-server.ts      stdio（零依赖，readline + 手写 JSON-RPC） │
│  streamable-http-server.ts  HTTP（/mcp/stream SSE、/mcp/json）    │
└───────────────────────────┬──────────────────────────────────────┘
                            │ 只做协议解析与传输
┌───────────────────────────▼──────────────────────────────────────┐
│ Controller 层  tool-registry.ts                                   │
│  TOOL_DEFINITIONS（契约） · executeTool（唯一分发） · getClient    │
│  参数收窄校验 · 异常降级为 isError · 进度钩子                      │
└───────────────────────────┬──────────────────────────────────────┘
┌───────────────────────────▼──────────────────────────────────────┐
│ Service 层  flomo.ts（FlomoClient）                                │
│  真实：writeNote → IWH Webhook（fetch POST）                       │
│  Mock：search / read / delete → 类级共享内存库                     │
└───────────────────────────┬──────────────────────────────────────┘
┌───────────────────────────▼──────────────────────────────────────┐
│ 支撑层  config.ts（配置解析） · security.ts（四道防线）             │
│         types.ts（全量类型）                                       │
└──────────────────────────────────────────────────────────────────┘
```

### 3.2 一次工具调用的完整链路

以 `write_note` 为例（HTTP SSE 端点）：

1. 客户端 `POST /mcp/stream`，报文 `tools/call`，并带 `_meta.progressToken`；
2. `handleMcpPost` 校验媒体类型与端点路由，交给 SDK 的 `Server`；
3. `Server` 命中 `CallToolRequestSchema` handler → `executeTool(apiUrl, "write_note", args, hooks)`；
4. `getClient` 做**配置校验 + 地址安全校验**（在 `try` 之外，错误不加前缀）；
5. 参数校验 → `reportProgress(1/3)` → `reportProgress(2/3)`；
6. `FlomoClient.writeNote`：
   - 地址含 `mock.test` → 直接返回 mock 成功；
   - 否则 `fetch` POST 到 IWH，非 2xx 抛带状态码与响应体的错误；
7. 成功 → `reportProgress(3/3)` → 返回 `Write success: {...}`；
8. 失败 → 包装为 `isError: true` 的结果文本（回调客户端时仍是 200）；
9. SSE 端点把通知帧与最终响应帧按顺序写入同一路 `text/event-stream`。

### 3.3 三个贯穿全局的设计决策

1. **错误两层分流**：配置/地址类错误原文返回（模型可自查配置），业务错误加 `Execution failed:` 前缀（模型可纠正参数）。全部走 `isError` 结果而非 JSON-RPC error —— 后者会中断 ReAct 循环。
2. **Schema 单一来源**：`TOOL_DEFINITIONS` 同时驱动 stdio 与 HTTP 两端，集成测试会**逐字段比对**两条路径的 `description` 与 `inputSchema`，杜绝漂移。
3. **状态只在进程内**：`FlomoClient` 的静态库让"写→搜→读→删"在同一进程内串起来；跨进程/多副本不共享，属于已知限制（[§13](#13-已知限制)）。

---

## 4. 项目结构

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
│   ├── streamable-http-server.ts   # HTTP 服务端（SSE + JSON 双端点，无状态）
│   ├── mcp-sdk-client.ts           # 演示客户端（SDK）
│   ├── mcp-raw-client.ts           # 演示客户端（原生报文）
│   ├── streamable-http-client.ts   # 演示客户端（HTTP 双端点 + 进度）
│   └── index.ts                    # 库导出入口
├── test/
│   ├── unit/                       # L1 单元测试（114 条）
│   ├── integration/                # L2 集成测试（28 条）
│   ├── e2e/                        # L3 端到端（4 条，spawn 真实进程）
│   ├── fixtures/                   # 统一 Mock 数据（notes / tool-results / env）
│   ├── helpers/                    # 复用夹具（mcp-session / http-session / stdio-session）
│   ├── check_trace.ts              # L4 协议状态机校验器（CLI + 可 import）
│   └── samples/
│       ├── mock-server.ts          # 样本启动器（注入数据集）
│       └── fixture-60-notes.json   # 60 条样本数据集
├── docs/testing.md                 # 测试规范与质量门禁（单一事实来源）
├── .husky/pre-commit               # 提交门禁：类型检查 + L1 + L2
├── .husky/pre-push                 # 推送门禁：构建 + 全量 + 覆盖率 + trace
├── .github/workflows/ci.yml        # CI：typecheck → build → coverage 门禁 → trace
├── vitest.config.ts                # 测试底座：分层、覆盖率阈值、报告器
├── .env.example                    # 配置模板
├── tsconfig.json
├── package.json
└── README.md
```

编译后 `src/` 与 `test/` 都落在 `build/`（`rootDir: "."`），因此脚本路径形如 `build/src/xxx.js`。

---

## 5. 环境依赖

| 依赖 | 版本要求 | 说明 |
| :--- | :--- | :--- |
| Node.js | **≥ 20**（CI 覆盖 20.x / 22.x） | 需要原生 `fetch`、`AbortSignal.timeout`、ESM |
| npm | ≥ 10 | 使用 `npm ci` / `npm install` |
| TypeScript | 5.8（devDependency） | `strict` + `NodeNext` |
| 操作系统 | macOS / Linux / Windows | CI 在 Ubuntu 验证；本机在 macOS 实测 |

无需数据库、无需 Python 环境、无需外网即可跑全量测试（所有网络调用均被打桩或 `mock.test` 短路）。

---

## 6. 安装与构建

```bash
# 1) 安装依赖（会自动执行 husky 初始化，安装 git 钩子）
npm install

# 2) 类型检查（不产出文件）
npm run typecheck

# 3) 编译到 build/（build 前自动清理旧产物）
npm run build

# 4) 跑全量测试（13 个文件 / 146 条用例）
npm test

# 5) 覆盖率门禁（行 ≥90% / 分支 ≥85%，不达标非 0 退出）
npm run test:coverage

# 6) 独立跑协议门禁（需先 npm test 生成 trace）
npm run test:trace
```

全部可用脚本：

| 脚本 | 作用 |
| :--- | :--- |
| `npm run clean` | 删除 `build/` |
| `npm run build` | `clean` + `tsc` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm start:sdk` / `start:raw` / `start:http` | 启动三种服务端（读环境变量/命令行） |
| `npm run client:sdk` / `client:raw` / `client:http` | 三个演示客户端（默认 `mock.test`，不触网） |
| `npm test` | 全量测试 |
| `npm run test:watch` | 监听模式 |
| `npm run test:unit` | 只跑 L1（114 条，约 1 秒） |
| `npm run test:integration` | 只跑 L2（28 条，真实协议帧 / 真实 HTTP） |
| `npm run test:e2e` | 只跑 L3（4 条，spawn 子进程，需先 build） |
| `npm run test:coverage` | 全量 + 覆盖率门禁 |
| `npm run test:ci` | 全量 + 覆盖率 + `reports/junit.xml`（CI 用） |
| `npm run test:trace` | L4 协议校验（读 `test/trace.jsonl`） |

> **注意**：`npm test` 通过 vitest 直接执行 `test/**/*.test.ts`，不需要先 build；
> 但 L3 用例会 spawn `build/src/*.js` 子进程，因此跑全量前请先 `npm run build`。

---

## 7. 配置说明

### 7.1 环境变量

| 变量 | 默认值 | 适用 | 说明 |
| :--- | :--- | :--- | :--- |
| `FLOMO_API_URL` | 空 | 全部 | flomo IWH Webhook 完整地址。**留空 → 四个工具统一返回「未配置 FLOMO_API_URL」**；含 `mock.test` → 写入走本地 Mock，不触网 |
| `MCP_HOST` | `127.0.0.1` | HTTP | 监听地址。默认只允许本机访问 |
| `MCP_PORT` | `8766` | HTTP | 监听端口（1~65535） |
| `MCP_LOG_LEVEL` | `info` | HTTP | 日志级别（当前用于配置透传与展示） |

### 7.2 命令行参数

同时支持 `--key=value` 与 `--key value` 两种写法；`--api-url` 与 `--flomo_api_url` 都可识别：

```bash
node build/src/mcp-sdk-server.js --api-url=https://flomoapp.com/iwh/xxx/yyy/
node build/src/streamable-http-server.js --port 9000 --host 0.0.0.0 --log-level=debug
```

优先级：**命令行 > 环境变量 > 默认值**（有集成用例专门守住这条，防止"配了却不生效"）。

### 7.3 地址安全规则（`validateApiUrl`）

| 输入形态 | 结果 | 说明 |
| :--- | :--- | :--- |
| `https://flomoapp.com/iwh/xxx/` | ✅ 放行 | 生产唯一推荐形态 |
| `http://127.0.0.1:8080/hook`、`http://localhost:9000`、`http://[::1]` | ✅ 放行 | 本机回环，便于本地联调 |
| `http://attacker.example/collect` | ❌ 拒绝 | 明文公网会泄露笔记内容 |
| `file:///etc/passwd`、`ftp://...` | ❌ 拒绝 | 非 HTTP(S) 协议 |
| `https://`、空串 | ❌ 拒绝 | 缺主机名，`new URL` 直接失败 |

拒绝时同时做两件事：抛 `UNSAFE_API_URL: ...`（含实际值）+ 向 stderr 输出一行结构化告警：

```text
SECURITY_ALERT {"code":"UNSAFE_API_URL","severity":"high","detail":{"url":"http://attacker.example/collect"},"timestamp":"..."}
```

### 7.4 关于 `.env`

- **服务端不自动加载** `.env`：部署配置必须由 MCP Host 或启动命令显式注入，避免仓库里的配置文件意外覆盖生产配置；
- **演示客户端会加载**：通过 `loadEnvSafely`，拒绝符号链接、拒绝非常规文件、不覆盖已存在的环境变量（等价 `dotenv(override=false)`），并在拒绝时告警；
- `.env` 已在 `.gitignore` 中，模板见 [.env.example](.env.example)。

---

## 8. 使用方法

### 8.1 接入 MCP Host（stdio，推荐）

编译后把绝对路径写进 Host 的 MCP 配置（示例为 Trae / Claude Desktop 通用格式）：

```json
{
  "mcpServers": {
    "flomo": {
      "command": "node",
      "args": ["/absolute/path/to/flomo-mcp-project-ts/build/src/mcp-sdk-server.js"],
      "env": {
        "FLOMO_API_URL": "https://flomoapp.com/iwh/xxxx/xxxxxxxx/"
      }
    }
  }
}
```

重启 Host 后即可在对话里让模型"把这段结论记到 flomo"。
若想先零风险试跑，把 `FLOMO_API_URL` 设为 `https://mock.test`（写入走本地短路）。

### 8.2 启动服务端（手工验证）

```bash
# SDK 实现（stdio，日志走 stderr）
FLOMO_API_URL=https://mock.test npm run start:sdk

# 原生 JSON-RPC 实现（零依赖，报文完全可控）
FLOMO_API_URL=https://mock.test npm run start:raw

# Streamable HTTP（双端点，无状态）
FLOMO_API_URL=https://mock.test npm run start:http
# ✅ 流式端点（write/search）：http://127.0.0.1:8766/mcp/stream
# ✅ JSON 端点（read/delete）：http://127.0.0.1:8766/mcp/json
```

### 8.3 三个演示客户端

```bash
npm run client:sdk     # 走官方 SDK stdio，覆盖 写→搜→读→删→权限不足
npm run client:raw     # 手写 JSON-RPC 报文，验证序列化与单行约束
npm run client:http    # 双端点分流 + 进度帧（1/3→2/3→3/3）
```

默认都使用 `https://mock.test`，**不会**向真实 flomo 账号写数据；要真写请显式传
`--api-url=https://flomoapp.com/iwh/<你的地址>/`。

### 8.4 生成扩展样本（注入数据集）

```bash
# 默认 60 条数据集
FLOMO_API_URL=https://mock.test node build/test/samples/mock-server.js

# 自定义数据集（缺失时会非 0 退出并给出明确 stderr）
FIXTURE=test/samples/fixture-60-notes.json FLOMO_API_URL=https://mock.test \
  node build/test/samples/mock-server.js
```

用途：用真实 MCP 链路批量产出多样化返回文本，供评测集/回归样本生成使用；
不修改任何产品代码，仅在启动前替换共享内存库。

---

## 9. API 示例

### 9.1 `tools/list` 契约

```json
{
  "tools": [
    {
      "name": "write_note",
      "description": "Write note to flomo",
      "inputSchema": {
        "type": "object",
        "properties": { "content": { "type": "string", "description": "笔记正文，可用 #标签 形式附带标签" } },
        "required": ["content"]
      }
    }
  ]
}
```

四个工具的描述文本与 Python 版**逐字一致**，并有契约用例守住。

### 9.2 stdio：`tools/call` 请求 / 响应

请求（单行，`\n` 结尾）：

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_note","arguments":{"keyword":"AI"}}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Found 1 notes: [{\"id\":1,\"content\":\"今天学习了 MCP 协议 #AI\",\"tag\":\"AI\"}]"}]}}
```

业务失败（注意：不是 JSON-RPC `error`）：

```json
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Execution failed: keyword is required"}],"isError":true}}
```

协议级失败（方法不存在 / 报文不合法）：

```json
{"jsonrpc":"2.0","id":4,"error":{"code":-32601,"message":"Method not found: tools/unknown"}}
```

> JSON 对象的**字段顺序**可能随实现不同（原生实现按 `jsonrpc → id → result` 输出，SDK 生成的响应顺序可能不同），
> 语义完全等价；下游请按字段名解析，不要依赖顺序。

### 9.3 HTTP：SSE 端点（带进度）

```bash
# 1) 握手（无状态端点也必须先握手）
curl -sS -X POST http://127.0.0.1:8766/mcp/stream \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

# 2) 订阅进度的工具调用
curl -sS -X POST http://127.0.0.1:8766/mcp/stream \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write_note","arguments":{"content":"来自 curl 的笔记 #AI"},"_meta":{"progressToken":"p1"}}}'
```

响应（`text/event-stream`，按顺序三帧进度 + 一帧结果；字段顺序以服务端序列化为准）：

```text
event: message
data: {"method":"notifications/progress","params":{"progressToken":"p1","progress":1,"total":3,"message":"校验参数与配置"},"jsonrpc":"2.0"}

event: message
data: {"method":"notifications/progress","params":{"progressToken":"p1","progress":2,"total":3,"message":"提交到 flomo"},"jsonrpc":"2.0"}

event: message
data: {"method":"notifications/progress","params":{"progressToken":"p1","progress":3,"total":3,"message":"写入完成"},"jsonrpc":"2.0"}

event: message
data: {"result":{"content":[{"type":"text","text":"Write success: {\"success\":true,\"message\":\"mock写入成功\"}"}]},"jsonrpc":"2.0","id":2}
```

### 9.4 HTTP：JSON 端点（一次性）

```bash
curl -sS -X POST http://127.0.0.1:8766/mcp/json \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read_note","arguments":{"id":1}}}'
```

```json
{"result":{"content":[{"type":"text","text":"Note Details: {\"id\":1,\"content\":\"今天学习了 MCP 协议 #AI\",\"tag\":\"AI\"}"}]},"jsonrpc":"2.0","id":2}
```

端点行为：

| 请求 | 结果 |
| :--- | :--- |
| `POST` 合法报文 | 200 + 对应媒体类型 |
| `POST` 非法 JSON / 空 body | 400 + `-32700 Parse error` |
| `GET` / `PUT` 等 | 405 `-32600`（无状态端点仅支持 POST） |
| 未知路径（如 `/mcp/unknown`） | 404 |
| 任何响应 | **不含** `mcp-session-id`（无状态） |

### 9.5 库内复用（不经过协议）

```ts
import { FlomoClient, executeTool, SEED_NOTES } from "flomo-mcp";

// 直接调 Service
const client = new FlomoClient("https://mock.test");
await client.writeNote("库用法示例 #demo");
const { total, data } = await client.searchNote("demo");

// 走与协议层完全一致的分发（含参数校验、异常包装、进度钩子）
const result = await executeTool("https://mock.test", "read_note", { id: 1 }, {
  reportProgress: (progress, total_, message) => {
    console.error(`${progress}/${total_} ${message}`);
  },
});

// 测试/样本场景：重置或注入内存库
FlomoClient.resetMockDatabase(SEED_NOTES);
```

### 9.6 SDK 客户端示例

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["build/src/mcp-sdk-server.js"],
  env: { ...process.env, FLOMO_API_URL: "https://mock.test" },
});

const client = new Client({ name: "demo", version: "1.0.0" }, { capabilities: {} });
await client.connect(transport);

console.log((await client.listTools()).tools.map((t) => t.name));
const result = await client.callTool({ name: "search_note", arguments: { keyword: "AI" } });
console.log(result.content);
await client.close();
```

---

## 10. 安全基线

### 10.1 四道防线

| 防线 | 位置 | 拦截目标 |
| :--- | :--- | :--- |
| 1. 外发地址校验 | `validateApiUrl` | 明文公网 / 非 HTTP(S) / 缺主机名 → 拒绝并告警 |
| 2. 子进程环境净化 | `sanitizeSubprocessEnv` | `LD_*`/`DYLD_*`（加载器劫持）、`PYTHON*`/`NODE_OPTIONS`（解释器注入）、`*_PROXY`（代理改道）；`PATH` 收敛为当前运行时目录 |
| 3. 凭据剥离 | `sanitizeSubprocessEnv` | `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` / `FLOMO_API_KEY` 等不出现在子进程环境中（静默剥离，不产生噪音告警） |
| 4. `.env` 安全加载 | `loadEnvSafely` | 符号链接、目录/设备文件一律拒绝加载；不覆盖显式注入的环境变量 |

告警统一格式（单行 JSON，便于日志采集）：

```text
SECURITY_ALERT {"code":"ENV_HIJACK_DROPPED","severity":"high","detail":{"variable":"LD_PRELOAD"},"timestamp":"2026-12-18T..."}
```

事件码：`ENV_HIJACK_DROPPED` / `ENV_FILE_SYMLINK` / `UNSAFE_API_URL`。

### 10.2 默认安全姿态

- HTTP 服务默认只监听 `127.0.0.1`，**不对外暴露**；
- 所有测试与演示默认 `mock.test`，不会写脏真实账号；
- 服务端日志强制 stderr，避免污染 stdio 协议通道；
- 工具失败不抛协议错误，避免客户端/模型陷入不可恢复的重试。

### 10.3 部署前必须补的能力

生产对外暴露前，至少需要：**鉴权**（Token/网关）、**TLS**、**限流**、**审计日志**、**外部存储替换内存库**。
当前实现定位是"协议与业务内核的参考实现"，不是开箱即用的公网服务。

---

## 11. 质量保障

### 11.1 分层测试矩阵（146 条）

| 层级 | 目录 | 用例数 | 验证重点 |
| :--- | :--- | ---: | :--- |
| L1 单元 | `test/unit` | 114 | 契约、参数校验、Service 边界、安全防线、配置解析、启动函数接线 |
| L2 集成 | `test/integration` | 28 | 真实 JSON-RPC 帧（InMemoryTransport）、真实 HTTP 双端点、config→装配→执行链路 |
| L3 端到端 | `test/e2e` | 4 | spawn 真实子进程：两套 stdio 实现、数据集注入与缺失失败 |
| L4 协议门禁 | `test/check_trace.ts` | 8（自测） | 时序、ID 配对、丢包、通知规范 |

每条核心路径都覆盖**正向 / 边界 / 异常**三类场景（命名前缀 `✅ / ⚠️ / ❌`）。

### 11.2 覆盖率硬门禁

| 指标 | 阈值 | 实测 |
| :--- | ---: | ---: |
| 行 | ≥ 90% | 99.46% |
| 分支 | ≥ 85% | 95.68% |
| 函数 | ≥ 85% | 97.77% |
| 语句 | ≥ 90% | 99.46% |

阈值定义在 `vitest.config.ts`，不达标 vitest 非 0 退出；已做**负向验证**
（把行阈值临时提到 100% → `ERROR: Coverage for lines ... does not meet global threshold`，退出码 1）。

统计范围 `src/**/*.ts`，排除项仅 `types.ts`（纯类型）、`index.ts`（导出聚合）、
3 个演示客户端（由 `client:*` 冒烟脚本覆盖）。

### 11.3 三段式自动门禁

| 阶段 | 触发 | 执行 | 失败后果 |
| :--- | :--- | :--- | :--- |
| pre-commit（Husky） | `git commit` | `tsc --noEmit` + L1 + L2（约 3 秒） | 提交被拒 |
| pre-push（Husky） | `git push` | `build` + 全量 + 覆盖率 + L4 trace | 推送被拒 |
| CI `quality-gate` | push / PR → main | 同上，Node 20/22 矩阵 | Required check 失败 → 阻断合并 |

设计取舍：**快检查放 commit，重检查放 push/CI**。全量门禁若放在 commit，
开发者会习惯性 `--no-verify` 绕过，门禁形同虚设。

### 11.4 L4：协议状态机校验

`test/check_trace.ts` 单遍扫描 trace，校验四个跨报文不变量：

1. **时序**：`initialize` → `initialize 响应` → `notifications/initialized` → `READY`；
2. **ID 配对**：每个请求都有响应、每个响应都对应已发起的请求、请求 ID 不重复；
3. **丢包**：会话结束时不允许存在未响应请求；
4. **通知规范**：`notifications/*` 不允许携带 `id`。

既能被用例 `import` 当纯函数，也能作为独立门禁执行：

```bash
node build/test/check_trace.js test/trace.jsonl
# ✅ **PASS：协议校验全部通过**   （失败退出码 1）
```

### 11.5 报告可视化

| 产物 | 生成命令 | 用途 |
| :--- | :--- | :--- |
| `coverage/index.html` | `npm run test:coverage` | 逐行高亮定位未覆盖分支 |
| `coverage/lcov.info`、`coverage-summary.json` | 同上 | 覆盖率平台 / 看板接入 |
| `reports/junit.xml` | `npm run test:ci` | CI 用例可视化与失败归档 |
| `test/trace*.jsonl` | L3 自动生成 | 协议时序回放 + L4 门禁输入 |

CI 中三类产物均以 `if: always()` 上传，PR 的 Job Summary 自动贴出四项覆盖率。

> 完整测试规范（分层判定、命名规范、Mock 数据管理、可测试性改造约定）见
> [docs/testing.md](docs/testing.md)。

---

## 12. 常见问题（FAQ）

### Q1：`npm test` 报 "Cannot find module .../build/src/mcp-sdk-server.js"

E2E 用例会 spawn 编译产物。先 `npm run build`，再 `npm test`。

### Q2：为什么 import 都写 `.js` 后缀（源文件却是 `.ts`）？

`module: NodeNext` 下 TypeScript 不改写扩展名，运行时 Node 需要真实 `.js` 路径。这是 ESM + tsc 的标准写法。

### Q3：为什么服务端不自动读 `.env`，客户端却读？

服务端配置属于部署契约：若仓库 `.env` 能在启动时覆盖环境变量，一次误提交就可能把生产写入指向错误地址。
客户端是本地调试工具，读 `.env` 只图省事，且走拒绝符号链接的安全加载。

### Q4：为什么服务端 `console.log` 是禁区？

stdio 传输下 stdout 就是 JSON-RPC 通道，任何一行非 JSON 输出都会让对端 `JSON.parse` 崩溃，表现为"连接莫名断开"。
本项目服务端日志一律 `process.stderr.write`，报文污染会被 L4 trace 门禁直接拦下。

### Q5：`mock.test` 是什么魔法值？

写入分支的短路开关：`FLOMO_API_URL` 含 `mock.test` 时 `writeNote` 直接返回
`{"success":true,"message":"mock写入成功"}`，不发任何请求。所有测试与演示默认用它，保证不污染真实账号。

### Q6：为什么 HTTP 拆成两个端点？

进度帧只对"有中间阶段"的工具（write/search）有意义。read/delete 是一次性语义，
用 SSE 反而增加解析成本。拆成 `/mcp/stream` 与 `/mcp/json` 后，各端点的媒体类型、工具集、进度行为都能被独立断言。

### Q7：订阅了进度却收不到 `notifications/progress`？

三个常见原因：① 连的是 JSON 端点（该端点不产生通知帧）；② 请求未带 `_meta.progressToken`
（SDK 客户端需传 `onprogress` 才会自动加）；③ 工具本身不报进度（read/delete）。

### Q8：为什么业务失败不是 JSON-RPC `error` 而是 `result.isError`？

协议级 error 会让多数客户端中断当前 ReAct 循环；`isError` 结果则是"模型可读、可自我纠正"的失败，
所以参数错误、权限不足等一律走 `isError`，只有方法不存在、报文不合法才回协议 error。

### Q9：`npm run test:trace` 报"找不到 Trace 文件"

该命令读 `test/trace.jsonl`，需先跑一次 `npm test`（L3 用例生成）。文件已加入 `.gitignore`。

### Q10：端口被占用（`EADDRINUSE`）

HTTP 测试内部用 `port: 0` 由系统分配，不会冲突；手工启动时换端口：
`npm run start:http -- --port 9100`。

### Q11：为什么 `delete_note(3)` 永远失败？

刻意的演示逻辑：Service 把 `id=3` 硬编码为"权限不足"，用于验证"权限拒绝"与"记录不存在"
两种错误能被区分并透传给模型。改动点在 `flomo.ts` 的 `PERMISSION_DENIED_NOTE_ID`。

### Q12：多副本部署后数据对不上？

传输层无状态，但**业务状态在进程内存**（`FlomoClient` 静态库）。多副本各持一份，互不可见。
生产需要把 Service 换成外部存储。

### Q13：`FLOMO_API_URL` 明明是 https，为什么还报 `UNSAFE_API_URL`？

检查是否多了空格/换行（会被 `trim` 后校验）、是否用了 `http://` 公网地址、是否主机名缺失（如 `https://`）。
错误文本里会打印实际值，可直接定位。

### Q14：CI 上 `npm rebuild` 是必须的吗？

是。`package-lock.json` 可能在 macOS 生成，Linux 上某些可选原生绑定需要重编译，缺这步偶发"模块加载失败"。

### Q15：覆盖率不达标会怎样？

`vitest.config.ts` 的 `coverage.thresholds` 是硬门禁：低于阈值 vitest 非 0 退出，
本地 `pre-push` 拒绝推送，CI `quality-gate` 失败并阻断合并。正确做法是补真实断言的用例，
**不要**降阈值或把被测代码挪进 `exclude`。

### Q16：`git commit` 被钩子拦下，能跳过吗？

可临时 `git commit --no-verify`（`git push --no-verify` 同理），但 CI 仍会执行同样门禁。
若钩子跑不通（例如未 `npm install` 导致缺 `tsc`），先修环境而不是跳过。

### Q17：新增用例该放 `unit` 还是 `integration`？

只依赖一个模块、可纯函数化 → `unit`；需要两个以上模块协作但不需要进程隔离 → `integration`；
只有真实进程/端口才能暴露的问题 → `e2e`。三者都写不出来，说明可测试性不足，
按 `docs/testing.md` §7 做注入式改造（默认参数指向真实实现）。

---

## 13. 已知限制

1. **`search/read/delete` 只有内存 Mock**：真实 flomo IWH 无读接口。生产落地需把 Service 换成真实存储（数据库 / 官方 API）。
2. **HTTP 无鉴权**：默认只监听 `127.0.0.1`。对外暴露前必须补鉴权与 TLS。
3. **单进程状态**：内存库随进程重启丢失，不支持多副本共享。
4. **`id=3` 权限拦截是硬编码**：属于演示逻辑，与实现强耦合（用例已标注）。
5. **无分页**：`search_note` 一次返回全部命中，笔记量很大时需要分页与截断。
6. **进度帧只有阶段粒度**：`write` 3 步、`search` 2 步，不反映真实耗时分布。
7. **`MCP_LOG_LEVEL` 仅透传展示**：尚未接入分级日志实现。

---

## 14. 与 Python 版的差异

### 14.1 已对齐（功能等价）

工具集合与描述、参数 Schema、错误包装策略、Mock 数据与 `id=3` 权限拦截、
配置优先级、地址校验规则、子进程环境净化、`.env` 加载策略、进度阶段、
HTTP 双端点与无状态语义、样本生成能力、协议 Trace 校验。

### 14.2 实现差异（语言 / 生态导致）

| 维度 | Python 版 | TypeScript 版 |
| :--- | :--- | :--- |
| HTTP 客户端 | `httpx` | 原生 `fetch` |
| 服务框架 | FastMCP（高层） | 低层 `Server` + 手写 Schema（三端共用） |
| 类型保障 | pydantic 运行时校验 | TS 编译期 + 手写参数收窄（运行时） |
| 原生协议实现 | —（无） | `mcp-raw-server.ts`（零依赖，TS 侧独有） |
| 测试底座 | pytest | Vitest + v8 覆盖率 + Husky/Actions 门禁 |

### 14.3 未纳入本次重构（按约定范围）

- `agent_client`（模型侧客户端与 Runnable 封装）
- 评测框架（promptfoo / evalscope / deepeval）与评测集流水线
- LangChain / LangSmith / Langfuse 等可观测性集成
- Red Team 攻击面测试脚本

如需其中任一项，可在此项目结构上按 `tool-registry` 契约增量实现，不影响现有三套传输。

---

## License

仅用于学习与内部工程实践参考。
