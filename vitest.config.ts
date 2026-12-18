/**
 * @file vitest.config.ts
 * @desc 测试底座统一配置：用例发现、执行参数、覆盖率门禁、报告产物。
 *
 * 分层约定（目录即层次，脚本按目录筛选）：
 * - `test/unit`        → 单元测试：单模块输入输出、边界与异常分支
 * - `test/integration` → 集成测试：InMemoryTransport / 真实 HTTP 的跨模块链路
 * - `test/e2e`         → 端到端：spawn 真实子进程、真实 stdio 管道
 *
 * 质量门禁（不达标直接失败，CI 与本地一致）：
 * - 行覆盖率 ≥ 90%
 * - 分支覆盖率 ≥ 85%
 * - 函数覆盖率 ≥ 85%
 * - 语句覆盖率 ≥ 90%
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 只收集测试目录下的用例，构建产物与夹具不参与
    include: ["test/**/*.test.ts"],
    // 端到端用例会 spawn 子进程，串行执行避免端口/文件互相争用
    fileParallelism: false,
    // 单个用例默认上限：E2E 里有多次 spawn，留足余量
    testTimeout: 20_000,
    hookTimeout: 20_000,

    // 报告器：默认（开发可读）+ JUnit（CI 可视化/归档）
    reporters: process.env.CI
      ? ["default", "junit"]
      : ["default"],
    outputFile: {
      junit: "reports/junit.xml",
    },

    coverage: {
      // v8 是 Node 原生覆盖率，零插桩、与 TS 源码映射稳定
      provider: "v8",
      enabled: false,
      clean: true,
      reportsDirectory: "coverage",
      // 文本摘要给本地看，html/lcov/json 给 CI 与看板消费
      reporter: ["text", "text-summary", "html", "lcov", "json-summary"],

      // 只统计产品代码；测试夹具与辅助函数不计入分母
      include: ["src/**/*.ts"],
      // 排除说明：
      // - index.ts / *-client.ts 是"库导出与手工演示脚本"，没有断言价值，
      //   其行为已由 e2e 冒烟脚本（client:sdk / client:raw / client:http）覆盖；
      // - types.ts 只有类型声明，编译后为空模块。
      exclude: [
        "src/types.ts",
        "src/index.ts",
        "src/mcp-sdk-client.ts",
        "src/mcp-raw-client.ts",
        "src/streamable-http-client.ts",
      ],

      // 硬性门禁：低于阈值时 vitest 以非 0 退出码结束，直接阻断 CI/钩子
      thresholds: {
        lines: 90,
        branches: 85,
        functions: 85,
        statements: 90,
      },
    },
  },
});
