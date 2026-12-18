/**
 * @file fixtures/env.ts
 * @desc 环境变量与安全告警的统一测试夹具。
 *
 * 两个易踩的坑，这里一次性解决：
 * 1. **环境污染**：直接改 `process.env` 会影响同进程其它用例；
 *    这里提供"只含显式变量"的 `makeEnv`，让被测逻辑不用继承真实开发机环境；
 * 2. **告警断言**：`SECURITY_ALERT` 写在 stderr 上，需要 spy + JSON 解析；
 *    这里提供 `captureStderrAlerts()`，返回解析后的告警数组与还原函数。
 */
import { vi } from "vitest";

import type { SecurityAlert } from "../../src/types.js";

/** stderr 告警行的固定前缀（与 `security.emitAlert` 保持一致）。 */
const ALERT_PREFIX = "SECURITY_ALERT ";

/**
 * 构造一个"干净"的环境变量对象（不继承 `process.env`）。
 *
 * @param overrides 需要显式设置的变量（值为 undefined 表示"存在但未赋值"）
 * @returns 环境变量对象
 */
export function makeEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return { ...overrides };
}

/**
 * 捕获并解析测试期间的 stderr 安全告警。
 *
 * 用法：
 * ```ts
 * const capture = captureStderrAlerts();
 * expect(() => validateApiUrl("http://attacker.example")).toThrow();
 * expect(capture.alerts[0].code).toBe("UNSAFE_API_URL");
 * capture.restore();
 * ```
 *
 * @returns 告警数组（实时追加）与还原函数
 */
export function captureStderrAlerts(): {
  alerts: SecurityAlert[];
  restore: () => void;
} {
  const alerts: SecurityAlert[] = [];

  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown): boolean => {
      const text = String(chunk).trim();
      if (text.startsWith(ALERT_PREFIX)) {
        alerts.push(
          JSON.parse(text.slice(ALERT_PREFIX.length)) as SecurityAlert,
        );
      }
      // 返回 true 表示"已写入"，避免 Node 报 backpressure 警告
      return true;
    });

  return {
    alerts,
    restore: () => {
      spy.mockRestore();
    },
  };
}

/** 测试用 mock 地址（写入走本地短路，不触网）。 */
export const MOCK_API_URL = "https://mock.test";

/** 测试用"真实"地址（不含 mock.test，会走 fetch 分支）。 */
export const REAL_API_URL = "https://flomoapp.com/iwh/xxx/";
