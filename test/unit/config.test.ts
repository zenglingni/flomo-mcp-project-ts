/**
 * @file config.test.ts
 * @desc 配置解析单测（对应 Python 版 argparse + os.getenv 的组合行为）。
 *
 * 覆盖范围：
 * 1. 默认值（不传任何参数 / 环境变量时）；
 * 2. 命令行优先级高于环境变量；
 * 3. `--key=value` 与 `--key value` 两种写法；
 * 4. 端口非法值必须显式失败，不能静默回落到默认端口。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_HOST,
  DEFAULT_LOG_LEVEL,
  DEFAULT_PORT,
  parseArgv,
  readServerConfig,
} from "../../src/config.js";

/**
 * 守护命令行解析：两种写法、空开关、裸参数都不能产生歧义，
 * * 否则部署时会表现为"参数传了但没生效"。
 */
describe("parseArgv", () => {
  it("✅ 支持 --key=value 形式", () => {
    expect(parseArgv(["--port=9000", "--api-url=https://mock.test"])).toEqual({
      port: "9000",
      "api-url": "https://mock.test",
    });
  });

  it("✅ 支持 --key value 形式", () => {
    expect(parseArgv(["--port", "9000", "--host", "0.0.0.0"])).toEqual({
      port: "9000",
      host: "0.0.0.0",
    });
  });

  it("✅ 单开关解析为 true，裸参数被忽略", () => {
    // 后面紧跟另一个 -- 开关时，说明当前开关没有取值
    expect(parseArgv(["--debug", "--verbose"])).toEqual({
      debug: "true",
      verbose: "true",
    });
    // 不以 -- 开头的裸参数本项目不使用
    expect(parseArgv(["positional"])).toEqual({});
  });

  it("⚠️ 边界：单独的 -- 不产生键值，也不吞掉后续参数", () => {
    // `--` 是 POSIX 的"参数结束"标记，这里按空开关处理
    expect(parseArgv(["--", "--port=9000"])).toEqual({ port: "9000" });
  });
});

/**
 * 守护配置优先级与取值边界：命令行 > 环境变量 > 默认值；
 * * 非法端口必须在装配阶段失败，而不是等到 listen 时才炸。
 */
describe("readServerConfig", () => {
  it("✅ 无参数 / 无环境变量时使用默认值", () => {
    const config = readServerConfig([], {});

    expect(config.apiUrl).toBe("");
    expect(config.host).toBe(DEFAULT_HOST);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.logLevel).toBe(DEFAULT_LOG_LEVEL);
  });

  it("✅ 环境变量生效", () => {
    const config = readServerConfig([], {
      FLOMO_API_URL: "https://mock.test",
      MCP_HOST: "0.0.0.0",
      MCP_PORT: "9999",
      MCP_LOG_LEVEL: "debug",
    });

    expect(config).toEqual({
      apiUrl: "https://mock.test",
      host: "0.0.0.0",
      port: 9999,
      logLevel: "debug",
    });
  });

  it("✅ 命令行覆盖环境变量（--flomo_api_url 与 --api-url 都认）", () => {
    const env = { FLOMO_API_URL: "https://from-env.test", MCP_PORT: "8000" };

    expect(readServerConfig(["--api-url=https://cli.test"], env).apiUrl).toBe(
      "https://cli.test",
    );
    expect(
      readServerConfig(["--flomo_api_url=https://cli2.test"], env).apiUrl,
    ).toBe("https://cli2.test");
    expect(readServerConfig(["--port=8888"], env).port).toBe(8888);
  });

  it("✅ apiUrl 首尾空白会被裁剪（避免转发时带着不可见字符）", () => {
    expect(
      readServerConfig([], { FLOMO_API_URL: "  https://mock.test  " }).apiUrl,
    ).toBe("https://mock.test");
  });

  it.each(["0", "-1", "65536", "abc", "1.5"])(
    "❌ 非法端口 %s 必须显式失败",
    (value) => {
      expect(() => readServerConfig([`--port=${value}`], {})).toThrow("端口不合法");
    },
  );
});
