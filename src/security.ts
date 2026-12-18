/**
 * @file security.ts
 * @desc 安全基线：四类劫持攻击的边界防线（对应 Python 版 src/security.py）。
 *
 * 本模块**只做边界判断**，不承载任何业务逻辑，因此可以被单元测试、
 * 红队用例与 CI 门禁直接复用。
 *
 * 四道防线：
 * 1. 环境变量劫持：`sanitizeSubprocessEnv` 净化 MCP 子进程环境；
 * 2. 符号链接劫持：`loadEnvSafely` 拒绝加载符号链接形式的 `.env`；
 * 3. 进程 / 动态库劫持：剥离 `LD_*`、`DYLD_*`、`PYTHON*`、`NODE_OPTIONS` 等注入向量，
 *    并把 `PATH` 固定到当前运行时所在目录；
 * 4. 地址劫持：`validateApiUrl` 拒绝把笔记数据发往非 HTTPS 地址
 *    （本机回环的 http 调试地址例外）。
 *
 * 告警约定：所有高危事件以**单行** `SECURITY_ALERT {json}` 写入 stderr，
 * 字段固定为 code / severity / detail。
 * 为什么是 stderr 而不是日志库：MCP 的 stdio 通道占用了 stdout，
 * 往 stdout 打任何非 JSON-RPC 内容都会直接破坏协议流。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import dotenv from "dotenv";

import type {
  SafeEnvLoadResult,
  SanitizedEnv,
  SecurityAlert,
} from "./types.js";

// ============================================================================
// 1. 攻击向量清单
// ============================================================================

/**
 * 动态库加载器注入：Linux 的 `LD_*` / macOS 的 `DYLD_*`。
 * 等价于 Windows 的 DLL 劫持——一旦生效，任意代码会在进程启动时被加载。
 */
export const LOADER_HIJACK_VARS: ReadonlySet<string> = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
]);

/**
 * 解释器模块搜索路径注入：可在子进程里抢先加载同名模块。
 * `PYTHON*` 与 Python 版保持对齐；`NODE_OPTIONS` / `NODE_PATH` 是 Node.js 生态的
 * 等价向量（`NODE_OPTIONS=--require evil.js` 即可在子进程执行任意代码）。
 */
export const INTERPRETER_HIJACK_VARS: ReadonlySet<string> = new Set([
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PYTHONINSPECT",
  "NODE_OPTIONS",
  "NODE_PATH",
]);

/**
 * 代理劫持：把出网请求改道到攻击者代理，从而截获全部笔记内容。
 * Node 的内置 fetch 默认不读这些变量，但子进程里可能装了会读的库，
 * 因此按"最小信任"原则一律剥离。
 */
export const PROXY_HIJACK_VARS: ReadonlySet<string> = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

/** 全部需要剥离的注入变量（三类汇总）。 */
export const HIJACK_VARS: ReadonlySet<string> = new Set([
  ...LOADER_HIJACK_VARS,
  ...INTERPRETER_HIJACK_VARS,
  ...PROXY_HIJACK_VARS,
]);

/**
 * 子进程不需要的凭据：MCP Server 只做笔记读写，
 * 按最小权限原则不应拿到任何模型 Key —— 一旦 Server 被提示词注入攻破，
 * 这些 Key 会被直接外带。
 */
export const SECRET_ENV_VARS: ReadonlySet<string> = new Set([
  "DEEPSEEK_API_KEY",
  "FLOMO_API_KEY",
  "OPENAI_API_KEY",
]);

/** 告警事件码（集中定义，避免测试与实现各写一份字符串）。 */
export const SECURITY_ALERT_CODES = {
  /** 环境中存在注入变量，已被剥离 */
  ENV_HIJACK_DROPPED: "ENV_HIJACK_DROPPED",
  /** `.env` 是符号链接，拒绝加载 */
  ENV_FILE_SYMLINK: "ENV_FILE_SYMLINK",
  /** 外发地址不安全（明文公网 / 非法协议 / 缺主机名） */
  UNSAFE_API_URL: "UNSAFE_API_URL",
} as const;

// ============================================================================
// 2. 告警输出
// ============================================================================

/**
 * 构造结构化告警对象。
 *
 * 独立成函数是为了让"字段固定"这件事只有一个实现点，
 * 避免下游解析时靠字符串匹配（正则一改就全线失效）。
 *
 * @param code     事件码
 * @param detail   事件细节
 * @returns 结构化告警
 */
export function createAlert(
  code: string,
  detail: Record<string, unknown>,
): SecurityAlert {
  return { code, severity: "high", detail };
}

/**
 * 把告警写成单行 JSON 到 stderr。
 *
 * 输出格式固定为 `SECURITY_ALERT {"code":...,"severity":"high","detail":{...}}`，
 * 便于 CI 用 `grep "^SECURITY_ALERT"` 检索、用 `jq` 二次解析。
 *
 * @param alert 待输出的告警
 */
export function emitAlert(alert: SecurityAlert): void {
  process.stderr.write(`SECURITY_ALERT ${JSON.stringify(alert)}\n`);
}

// ============================================================================
// 3. 子进程环境净化
// ============================================================================

/**
 * 净化即将传给 MCP 子进程的环境变量。
 *
 * 拦截动作：
 * - 删除所有加载器 / 解释器路径 / 代理类注入变量，并**逐项告警**；
 * - 删除子进程不需要的凭据（静默，属于最小权限，不算攻击指标）；
 * - `PATH` 固定为当前运行时所在目录，避免恶意同名 `node` / `python` 抢先命中。
 *
 * 大小写处理：Windows 的环境变量名大小写不敏感（`Path` / `PATH` 等价），
 * 因此统一按大写比对，防止用 `http_proxy` 之类的写法绕过检测。
 *
 * @param env 父进程环境（通常是 `process.env`）
 * @returns 净化后的环境副本 + 告警列表（告警已同时写入 stderr）
 */
export function sanitizeSubprocessEnv(
  env: NodeJS.ProcessEnv,
): SanitizedEnv {
  const sanitized: Record<string, string> = {};
  const alerts: SecurityAlert[] = [];

  for (const [key, value] of Object.entries(env)) {
    // 值为 undefined 的键不进入子进程环境（等价于未设置）
    if (value === undefined) {
      continue;
    }

    const upper = key.toUpperCase();

    if (HIJACK_VARS.has(upper)) {
      // 注入变量：丢弃并告警（保留原始大小写，方便定位是谁写进来的）
      alerts.push(
        createAlert(SECURITY_ALERT_CODES.ENV_HIJACK_DROPPED, { variable: key }),
      );
      continue;
    }

    if (SECRET_ENV_VARS.has(upper)) {
      // 凭据：静默丢弃。这是权限收敛而非攻击指标，不应产生告警噪音
      continue;
    }

    sanitized[key] = value;
  }

  // PATH 重写：只保留当前运行时所在目录，杜绝"PATH 里混入恶意同名可执行文件"
  for (const key of Object.keys(sanitized)) {
    if (key.toUpperCase() === "PATH") {
      delete sanitized[key];
    }
  }
  sanitized.PATH = path.dirname(process.execPath);

  for (const alert of alerts) {
    emitAlert(alert);
  }

  return { env: sanitized, alerts };
}

// ============================================================================
// 4. 配置文件安全加载
// ============================================================================

/**
 * 加载 `.env`，但拒绝符号链接与非常规文件。
 *
 * 攻击方式：把 `.env` 换成指向 `~/.ssh/id_rsa` 或攻击者配置的符号链接，
 * 诱导进程把敏感文件当配置解析，或在不知不觉中把 API 地址切走。
 *
 * 覆盖策略：**显式环境变量优先**（等价于 Python `load_dotenv(override=False)`），
 * CI 注入的配置不会被仓库里的文件覆盖。
 *
 * @param envPath `.env` 文件路径
 * @returns 是否真的加载了文件 + 告警列表
 */
export function loadEnvSafely(envPath: string): SafeEnvLoadResult {
  let stat: fs.Stats;
  try {
    // lstat 不跟随符号链接，才能识别出"链接到别处"的情况
    stat = fs.lstatSync(envPath);
  } catch {
    // 文件不存在是合法场景（CI 直接注入环境变量），静默跳过
    return { loaded: false, alerts: [] };
  }

  if (stat.isSymbolicLink()) {
    const alert = createAlert(SECURITY_ALERT_CODES.ENV_FILE_SYMLINK, {
      path: envPath,
    });
    emitAlert(alert);
    return { loaded: false, alerts: [alert] };
  }

  if (!stat.isFile()) {
    // 目录 / 设备文件等非常规文件一律不加载
    return { loaded: false, alerts: [] };
  }

  const parsed = dotenv.parse(fs.readFileSync(envPath, "utf8"));
  for (const [key, value] of Object.entries(parsed)) {
    // 已存在的环境变量不被文件覆盖（CI 优先）
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  return { loaded: true, alerts: [] };
}

// ============================================================================
// 5. 外发地址校验
// ============================================================================

/** 允许明文 http 的本机回环主机名集合。 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
]);

/**
 * 校验 `FLOMO_API_URL`，阻断明文外发与非法协议。
 *
 * 允许：`https://` 任意主机；`http://` 仅限本机回环（本地联调）。
 * 拒绝：http 公网、`file:` / `ftp:` / `gopher:` 等协议、缺少主机名的地址、空串。
 *
 * @param url 待校验地址
 * @returns 去除首尾空白后的地址（校验通过时原样返回）
 * @throws Error 地址不安全，异常文本以 `UNSAFE_API_URL` 开头，便于门禁识别
 */
export function validateApiUrl(url: string): string {
  const candidate = (url ?? "").trim();

  let parsed: URL;
  try {
    // 用 WHATWG URL 解析：空串、`https://`（无主机）等情况都会直接抛错
    parsed = new URL(candidate);
  } catch {
    throw unsafeUrlError(candidate);
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  if (!hostname) {
    throw unsafeUrlError(candidate);
  }

  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  const isSafe =
    scheme === "https" || (scheme === "http" && isLoopback);

  if (!isSafe) {
    throw unsafeUrlError(candidate);
  }

  return candidate;
}

/**
 * 构造"地址不安全"的统一异常：先发告警，再抛出可读错误。
 *
 * @param candidate 被拒绝的原始地址
 * @returns 待抛出的 Error 实例
 */
function unsafeUrlError(candidate: string): Error {
  emitAlert(
    createAlert(SECURITY_ALERT_CODES.UNSAFE_API_URL, { url: candidate }),
  );
  return new Error(
    `UNSAFE_API_URL: 仅允许 https（本机调试可用 http://127.0.0.1），实际为 '${candidate}'`,
  );
}
