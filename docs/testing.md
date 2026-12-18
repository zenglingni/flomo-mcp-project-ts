# 测试规范与质量门禁

> 本文是本项目的测试"单一事实来源"：分层策略、命名规范、Mock 数据管理、覆盖率门禁、
> 提交流水线、可测试性改造约定都在这里。改测试之前先读这一页。

## 1. 测试底座

| 项 | 选型 | 理由 |
| :--- | :--- | :--- |
| 运行器 | **Vitest 2.x** | 原生 ESM + TS 支持（本项目 `"type": "module"`、源码用 `node16` 解析），零编译步骤即可执行；API 与 Jest 兼容，迁移成本低 |
| 断言 | Vitest 内置 `expect` | 与运行器同包，避免 jest + ts-jest + babel 的版本三角冲突 |
| 覆盖率 | `@vitest/coverage-v8` | V8 原生覆盖率，无需 babel 插桩，TS 源码行号映射稳定 |
| 报告 | `default` + `junit`（CI）+ `html`/`lcov`（覆盖率） | 终端可读、CI 可视化、看板可消费 |

统一入口只有 `vitest.config.ts`：用例发现、执行参数、覆盖率阈值、报告产物都在该文件中，
**不允许**在测试文件里写 `testTimeout` 之类的散装配置。

```bash
npm test               # 全量（unit + integration + e2e）
npm run test:unit      # L1 单元
npm run test:integration  # L2 集成
npm run test:e2e       # L3 端到端（需先 npm run build）
npm run test:coverage  # 全量 + 覆盖率门禁
npm run test:ci        # 全量 + 覆盖率 + JUnit（CI 用）
```

## 2. 分层策略

| 层级 | 目录 | 用例数 | 隔离手段 | 验证目标 |
| :--- | :--- | ---: | :--- | :--- |
| L1 单元 | `test/unit` | 114 | 打桩 fetch / 注入内存流 / 注入 InMemoryTransport | 单模块的输入输出、边界、异常分支 |
| L2 集成 | `test/integration` | 28 | 真实 JSON-RPC 帧 + 真实 HTTP（同进程） | 跨模块接线：协议 ↔ 路由 ↔ 服务、配置 ↔ 装配 |
| L3 端到端 | `test/e2e` | 4 | `spawn` 真实子进程 + 真实 stdio/端口 | 进程能否启动、入口是否正确、stdout 是否被污染 |
| L4 协议门禁 | `test/check_trace.ts` | 8（自测） | 扫描 trace 文件 | 时序、ID 配对、丢包、通知规范 |

**分层判定标准**（新增用例前先回答）：

- 只依赖一个模块、可纯函数化 → **L1**；
- 需要两个以上模块协作，但不需要进程隔离 → **L2**；
- 只有"真实进程/真实端口"才能暴露的问题（入口守卫、流被污染、拆包） → **L3**。

## 3. 用例命名规范

统一格式：

```text
✅/⚠️/❌ + 场景：预期行为
```

- `✅ 正向`：正常输入下的成功路径；
- `⚠️ 边界`：空值、极值、超长、重复、并发等临界输入；
- `❌ 异常`：非法输入、权限不足、依赖故障、协议错误。

`describe` 用**被测单元**命名（`FlomoClient（Service 层）`、`MCP 协议集成（InMemoryTransport）`），
不写"测试1/测试2"。断言消息必须能独立说明问题，例如：

```ts
expect(textOf(result)).toBe("未配置 FLOMO_API_URL，请设置环境变量");
```

> 规范落地情况：现有 146 条用例已全部采用 `✅/⚠️/❌` 前缀；新增用例必须遵循。
> 每个核心业务路径（write/search/read/delete、config 解析、地址校验、协议路由）
> 都必须同时具备正向、边界、异常三类用例。

## 4. Mock 数据统一管理

测试数据与断言辅助集中在 `test/fixtures`，**禁止**在用例里散写裸对象：

| 文件 | 内容 | 使用约定 |
| :--- | :--- | :--- |
| `fixtures/notes.ts` | `SEED_NOTES`（复用 `src` 常量）、`makeNote`、`CUSTOM_DATASET`、`makeDataset`、关键词常量 | 断言数据一律来自这里；需要特殊数据时用 `makeNote({...})` 派生 |
| `fixtures/tool-results.ts` | `textOf`、`isErrorResult`、`makeToolResult`、`makeErrorResult` | 收窄 MCP 结果结构的唯一入口，禁止用例里写 `as any` |
| `fixtures/env.ts` | `makeEnv`（不继承 `process.env`）、`captureStderrAlerts`、`MOCK_API_URL`、`REAL_API_URL` | 断言 stderr 告警、构造"干净环境"必须用它 |

复用夹具（避免每个文件重复写 spawn / HTTP 逻辑）：

| 文件 | 提供 | 适用层 |
| :--- | :--- | :--- |
| `helpers/mcp-session.ts` | `withInMemorySession`（已握手 Client + 自动按序关闭） | L2 |
| `helpers/http-session.ts` | `withHttpSession`（SDK）、`rawPost`（裸报文断头）、`initializePayload` | L2 |
| `helpers/stdio-session.ts` | `startStdioSession`（拆包处理、trace 落盘、退出兜底） | L3 |

数据集注入（跨进程样本）：`test/samples/mock-server.ts` + `test/samples/fixture-notes.json`，
通过 `FIXTURE` 环境变量指定数据集，`npm run test:e2e` 中的样本用例覆盖"注入生效"与"缺失失败"。

## 5. 覆盖率门禁

阈值在 `vitest.config.ts` 的 `coverage.thresholds` 中维护，**不达标时 vitest 直接非 0 退出**：

| 指标 | 阈值 | 当前实测 |
| :--- | ---: | ---: |
| 行（lines） | ≥ 90% | 99.46% |
| 分支（branches） | ≥ 85% | 95.68% |
| 函数（functions） | ≥ 85% | 97.77% |
| 语句（statements） | ≥ 90% | 99.46% |

统计范围：`src/**/*.ts`，排除项均为**无断言语义**的代码，且各有替代验证手段：

| 排除项 | 原因 | 替代验证 |
| :--- | :--- | :--- |
| `src/types.ts` | 纯类型声明，编译后为空模块 | `tsc --noEmit` |
| `src/index.ts` | 库导出聚合，无逻辑 | 构建 + 类型检查 |
| `src/*-client.ts`（3 个演示客户端） | 手工演示脚本，无稳定断言点 | `npm run client:sdk / client:raw / client:http` 冒烟 |

`/* v8 ignore start ... stop */` 仅允许用于**进程入口分支**与**防御性兜底**，且必须写清理由：

- `if (invokedDirectly)` 入口块 —— 只能由 `node xxx.js` 触发，E2E 已覆盖真实执行；
- HTTP 500 兜底 —— 只有 SDK 内部未预期异常才会命中，正常协议交互无法构造。

## 6. 提交流水线

| 阶段 | 触发 | 执行内容 | 失败后果 |
| :--- | :--- | :--- | :--- |
| pre-commit（Husky） | `git commit` | `tsc --noEmit` + L1 + L2（约 3 秒） | 提交被拒绝 |
| pre-push（Husky） | `git push` | `build` + 全量 + 覆盖率门禁 + L4 trace | 推送被拒绝 |
| CI `quality-gate` | push / PR → main | 同 pre-push，Node 20/22 矩阵 | Required check 失败 → **阻断合并** |

设计取舍：**快检查放 commit，重检查放 push/CI**。全量门禁若放在 commit，
开发者会习惯性 `--no-verify` 绕过，反而让门禁形同虚设。

CI 侧新增能力：

- `npm run test:ci` 一次完成全量执行 + 覆盖率阈值 + JUnit 落盘；
- 覆盖率高亮报告、JUnit 报告、trace 均作为 artifact 上传（`if: always()`，失败也能下载）；
- PR 的 Job Summary 自动贴出覆盖率四项指标，评审无需下载产物。

> **仓库侧待办（需人工操作，代码无法完成）**：
> Settings → Branches → Branch protection rules → 勾选
> `Require status checks to pass before merging`，并把 `quality-gate (20.x)` / `quality-gate (22.x)` 设为 Required。

## 7. 可测试性改造约定

为了让"难以测试的入口"变可测，已落地三处改造（后续新增代码请沿用同一思路）：

| 改造点 | 改造前 | 改造后 | 收益 |
| :--- | :--- | :--- | :--- |
| `startRawServer` | 硬编码 `process.stdin/stdout` | 注入 `RawServerIo{input,write,log}` | 内存流直接驱动，不抢占测试进程 stdin |
| `startStdioServer` | 内部 `new StdioServerTransport()` | 注入 `Transport` | 用 `InMemoryTransport` 验证"启动函数确实接线成功" |
| HTTP 服务 | 只暴露 `listen` | 额外暴露 `startFlomoHttpServer`（`port: 0`） | 端口由系统分配，避免 `EADDRINUSE` 与并发冲突 |

新增代码的可测试性要求：

1. **副作用可注入**：时间、随机、IO、环境变量、网络必须能替换（默认参数指向真实实现）；
2. **入口与逻辑分离**：`if (invokedDirectly)` 只做启动，逻辑放导出函数；
3. **纯函数优先**：解析、校验、格式化不依赖进程全局状态；
4. **不在模块加载期读环境变量**（除明确声明的启动入口），否则测试无法隔离。

## 8. 常见问题

**Q：为什么 `fileParallelism: false`？**
E2E 会 spawn 子进程并写 trace 文件，并行执行时端口/文件互相争用。全量 146 条约 3.4 秒，
串行的确定性收益大于并行收益。

**Q：用例偶发失败怎么排查？**
先看是否共享了可变状态：内存库需在每个用例前后 `FlomoClient.resetMockDatabase(SEED_NOTES)`；
并发用例只允许使用无副作用调用（mock 分支的 `write` 不写库），不要混入 `delete` 制造竞态。

**Q：只想本地快速验证，不起子进程？**
`npm run test:unit` + `npm run test:integration` 已覆盖协议与业务语义；E2E 只补"进程级"问题。

**Q：覆盖率不达标怎么办？**
优先补**真实断言**的用例（边界/异常分支最常漏）；严禁删除断言、放宽阈值、
或把可测代码塞进 `exclude`。

**Q：如何新增一个工具并保证门禁不破？**
在 `src/tool-registry.ts` 增加定义与分发 → `test/unit/tool-registry.test.ts` 补正向/边界/异常 →
`test/integration/mcp-protocol.integration.test.ts` 补链路 → 若涉及新传输再补 L3；
覆盖率门禁会自动校验是否漏测。
