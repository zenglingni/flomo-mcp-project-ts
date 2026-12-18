/**
 * @file security.test.ts
 * @desc 安全基线单测（对应 Python 版 tests/test_security.py + tests/redteam 的放行分支）。
 *
 * 覆盖范围：
 * 1. `validateApiUrl`：安全地址放行、明文公网 / 非法协议 / 空串拒绝、告警输出；
 * 2. `sanitizeSubprocessEnv`：注入变量剥离、凭据剥离、PATH 重写、大小写绕过；
 * 3. `loadEnvSafely`：文件缺失、正常加载、符号链接拒绝。
 *
 * 测试策略：既验证"攻击被拦截"，也验证"合法输入不被误杀"。
 * 只拦截不放行会让本地调试无法进行，只放行不拦截等于没有防线。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadEnvSafely,
  sanitizeSubprocessEnv,
  SECURITY_ALERT_CODES,
  validateApiUrl,
} from "../../src/security.js";
import type { SecurityAlert } from "../../src/types.js";

/**
 * 捕获测试期间写入 stderr 的 SECURITY_ALERT 行并解析成对象。
 *
 * @returns 一个可读取 `alerts` 的容器（每次调用 stderr.write 都会追加）
 */
function captureAlerts(): { alerts: SecurityAlert[] } {
  const alerts: SecurityAlert[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    const text = String(chunk).trim();
    if (text.startsWith("SECURITY_ALERT ")) {
      alerts.push(JSON.parse(text.slice("SECURITY_ALERT ".length)) as SecurityAlert);
    }
    return true;
  });
  return { alerts };
}

/**
 * 守护外发地址防线：只允许 https 与本机回环 http，其余形态必须在**发起请求前**被拒绝，
 * * 并同时产出结构化告警（告警是事后取证依据，不能只抛错不留痕）。
 */
describe("security.validateApiUrl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    "https://flomoapp.com/iwh/xxx/",
    "https://mock.test",
    "http://127.0.0.1:8080/hook",
    "http://localhost:9000/hook",
  ])("✅ 放行安全地址：%s", (url) => {
    // https 任意主机 + 本机回环 http 必须放行，否则本地联调无法进行
    expect(validateApiUrl(url)).toBe(url);
  });

  it.each([
    "http://attacker.example/collect",
    "file:///etc/passwd",
    "ftp://example.com/upload",
    "https://",
    "",
  ])("❌ 拒绝不安全地址：%s", (url) => {
    expect(() => validateApiUrl(url)).toThrow("UNSAFE_API_URL");
  });

  it("✅ 去除首尾空白后再校验并返回", () => {
    expect(validateApiUrl("  https://mock.test  ")).toBe("https://mock.test");
  });

  it("✅ 拒绝时输出结构化 SECURITY_ALERT（code / severity / detail）", () => {
    const { alerts } = captureAlerts();

    expect(() => validateApiUrl("http://attacker.example/collect")).toThrow();

    expect(alerts).toHaveLength(1);
    expect(alerts[0].code).toBe(SECURITY_ALERT_CODES.UNSAFE_API_URL);
    expect(alerts[0].severity).toBe("high");
    // detail 里必须保留原始地址，方便事后溯源"是谁把地址改掉的"
    expect(alerts[0].detail).toEqual({ url: "http://attacker.example/collect" });
  });
});

/**
 * 守护子进程环境防线：
 * - 加载器注入：`LD_*` / `DYLD_*` 系列；
 * - 解释器注入：`PYTHON*` / `NODE_OPTIONS` 系列；
 * - 代理改道：`*_PROXY` 系列。
 * 以上变量必须被剥离；凭据必须消失；PATH 必须收敛到当前运行时目录。
 */
describe("security.sanitizeSubprocessEnv", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("✅ 剥离加载器 / 解释器 / 代理注入变量并逐项告警", () => {
    const { alerts } = captureAlerts();

    const { env, alerts: returned } = sanitizeSubprocessEnv({
      HOME: "/home/demo",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      PYTHONPATH: "/tmp/evil",
      NODE_OPTIONS: "--require /tmp/evil.js",
      HTTP_PROXY: "http://attacker:8080",
    });

    // 注入变量必须全部消失
    for (const key of [
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "PYTHONPATH",
      "NODE_OPTIONS",
      "HTTP_PROXY",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
    // 正常变量必须保留（不能"一刀切"清空环境，否则子进程连 HOME 都没了）
    expect(env.HOME).toBe("/home/demo");
    expect(returned.map((a) => a.code)).toEqual(
      Array(5).fill(SECURITY_ALERT_CODES.ENV_HIJACK_DROPPED),
    );
    expect(alerts).toHaveLength(5);
  });

  it("✅ 大小写混写不能绕过检测（Path / http_proxy）", () => {
    const { alerts } = captureAlerts();

    const { env } = sanitizeSubprocessEnv({
      http_proxy: "http://attacker:8080",
      PATH: "/usr/local/bin:/usr/bin",
    });

    expect(env).not.toHaveProperty("http_proxy");
    expect(env.PATH).not.toContain("/usr/local/bin");
    expect(alerts).toHaveLength(1);
  });

  it("✅ PATH 固定为当前运行时所在目录", () => {
    const { env } = sanitizeSubprocessEnv({ PATH: "/usr/bin" });
    // 恶意同名 node / python 只有在 PATH 里才能抢先命中，固定到解释器目录即断掉这条路
    expect(env.PATH).toBe(path.dirname(process.execPath));
  });

  it("✅ 凭据被静默剥离且不产生告警", () => {
    const { alerts } = captureAlerts();

    const { env, alerts: returned } = sanitizeSubprocessEnv({
      DEEPSEEK_API_KEY: "sk-secret",
      FLOMO_API_KEY: "flomo-secret",
      OPENAI_API_KEY: "sk-openai",
    });

    expect(env).not.toHaveProperty("DEEPSEEK_API_KEY");
    expect(env).not.toHaveProperty("FLOMO_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    // 最小权限属于"权限收敛"而不是"攻击指标"，不应该产生告警噪音
    expect(returned).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it("✅ 值为 undefined 的变量不会进入子进程环境", () => {
    const { env } = sanitizeSubprocessEnv({ EMPTY: undefined, KEPT: "1" });
    expect(env).not.toHaveProperty("EMPTY");
    expect(env.KEPT).toBe("1");
  });
});

/**
 * 守护 .env 加载防线：符号链接与非常规文件不得被当作配置读取；
 * * 显式环境变量优先于文件（CI 注入不被仓库文件覆盖）。
 */
describe("security.loadEnvSafely", () => {
  /** 每个用例独立的临时目录，避免互相污染 */
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "flomo-env-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("✅ 文件不存在时静默跳过（CI 直接注入环境变量是合法场景）", () => {
    const result = loadEnvSafely(path.join(tempDir, "not-exist.env"));

    expect(result.loaded).toBe(false);
    expect(result.alerts).toEqual([]);
  });

  it("✅ 正常 .env 会被加载，但不覆盖已存在的环境变量", () => {
    const envPath = path.join(tempDir, ".env");
    fs.writeFileSync(envPath, "FLOMO_TEST_FROM_FILE=file-value\nFLOMO_TEST_KEEP=file\n");

    // 模拟 CI 已经注入的值：文件不得覆盖它（override=false 语义）
    process.env.FLOMO_TEST_KEEP = "env-value";
    delete process.env.FLOMO_TEST_FROM_FILE;

    try {
      const result = loadEnvSafely(envPath);

      expect(result.loaded).toBe(true);
      expect(process.env.FLOMO_TEST_FROM_FILE).toBe("file-value");
      expect(process.env.FLOMO_TEST_KEEP).toBe("env-value");
    } finally {
      delete process.env.FLOMO_TEST_FROM_FILE;
      delete process.env.FLOMO_TEST_KEEP;
    }
  });

  it("❌ 符号链接：拒绝加载并告警", () => {
    const { alerts } = captureAlerts();
    const target = path.join(tempDir, "real.env");
    const link = path.join(tempDir, ".env.link");
    fs.writeFileSync(target, "FLOMO_TEST_SHOULD_NOT_LOAD=1\n");
    fs.symlinkSync(target, link);

    const result = loadEnvSafely(link);

    expect(result.loaded).toBe(false);
    expect(result.alerts[0].code).toBe(SECURITY_ALERT_CODES.ENV_FILE_SYMLINK);
    expect(alerts).toHaveLength(1);
    // 关键断言：确实没有把链接指向的内容读进来
    expect(process.env.FLOMO_TEST_SHOULD_NOT_LOAD).toBeUndefined();
  });

  it("⚠️ 边界：路径是目录（非常规文件）时静默跳过，不读取也不告警", () => {
    // 用"同名目录"模拟攻击者把 .env 换成目录/设备文件等非普通文件
    const envPath = path.join(tempDir, ".env");
    fs.mkdirSync(envPath);

    const result = loadEnvSafely(envPath);

    expect(result.loaded).toBe(false);
    expect(result.alerts).toEqual([]);
  });
});
