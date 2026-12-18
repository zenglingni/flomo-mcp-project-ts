/**
 * @file config.ts
 * @desc 运行时配置解析（对应 Python 版各入口里的 `os.getenv` + argparse）。
 *
 * 为什么要把"读配置"抽成一个纯函数：
 * 1. 可测试：传入伪造的 argv / env 即可覆盖"未配置、非法端口、命令行覆盖"等分支，
 *    不需要改真实进程环境（改环境会污染同进程内的其它用例）；
 * 2. 一致：stdio / HTTP 两套入口用同一套解析规则，不会出现"一个支持 --api-url、另一个不支持"。
 *
 * 优先级：命令行参数 > 环境变量 > 默认值（与 Python `streamable_http/server.py` 一致）。
 */
import type { ServerConfig } from "./types.js";

/** MCP 服务名（对外标识，stdio 与 HTTP 两套实现共用）。 */
export const SERVER_NAME = "flomo-mcp";

/** 服务版本号，写入 initialize 响应的 serverInfo。 */
export const SERVER_VERSION = "2.0.0";

/** 默认监听地址：只监听本机回环。示例服务没有鉴权，绑定 0.0.0.0 等于把写库能力开放给内网。 */
export const DEFAULT_HOST = "127.0.0.1";

/** 默认监听端口（与 Python 版保持一致，便于双端联调时记忆同一套地址）。 */
export const DEFAULT_PORT = 8766;

/** 默认日志级别。 */
export const DEFAULT_LOG_LEVEL = "info";

/** 命令行 / 环境变量中表示"flomo 地址"的键名。 */
const API_URL_KEYS = ["api-url", "flomo_api_url"] as const;

/**
 * 解析命令行参数为键值对。
 *
 * 支持两种写法（与常用 CLI 习惯一致）：
 * - `--port=8766`
 * - `--port 8766`
 * 单独出现的 `--debug` 这类开关会被解析为 `"true"`。
 *
 * @param argv 参数列表（不含 `node` 与脚本路径）
 * @returns 键名（不含 `--` 前缀）到取值的映射；同名参数以最后一次出现的为准
 */
export function parseArgv(argv: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      // 非 -- 开头的裸参数（例如 python 风格的子命令）本项目不使用，直接忽略
      continue;
    }

    const body = token.slice(2);
    if (!body) {
      continue;
    }

    const separatorIndex = body.indexOf("=");
    if (separatorIndex >= 0) {
      // `--key=value` 形式
      const key = body.slice(0, separatorIndex);
      result[key] = body.slice(separatorIndex + 1);
      continue;
    }

    // `--key value` 形式：下一个 token 不是 -- 开头时才当作取值
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      result[body] = next;
      index += 1;
    } else {
      result[body] = "true";
    }
  }

  return result;
}

/**
 * 解析端口号并做范围校验。
 *
 * @param value 原始取值（字符串）
 * @param fallback 未提供时的默认值
 * @returns 合法端口号
 * @throws Error 取值不是 1~65535 的整数
 */
function resolvePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`端口不合法: ${value}（必须是 1~65535 的整数）`);
  }
  return parsed;
}

/**
 * 读取服务端配置。
 *
 * `apiUrl` 在这里**只做取值，不做安全校验**：安全校验放在 `tool-registry.getClient`
 * 中逐次执行，这样即使命令行传入明文地址，也会在调用工具时被统一拒绝，
 * 而不是"启动时校验一次、之后被环境变量改掉"。
 *
 * @param argv 命令行参数（默认取 `process.argv.slice(2)`）
 * @param env 环境变量（默认取 `process.env`）
 * @returns 归一化后的服务端配置
 * @throws Error 端口非法
 */
export function readServerConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const args = parseArgv(argv);

  // 命令行优先级最高；`--api-url` 与 `--flomo_api_url` 两种写法都认
  const cliApiUrl = API_URL_KEYS.map((key) => args[key]).find(
    (value) => value !== undefined,
  );
  const apiUrl = (cliApiUrl ?? env.FLOMO_API_URL ?? "").trim();

  return {
    apiUrl,
    host: args.host ?? env.MCP_HOST ?? DEFAULT_HOST,
    port: resolvePort(args.port ?? env.MCP_PORT, DEFAULT_PORT),
    logLevel: args["log-level"] ?? env.MCP_LOG_LEVEL ?? DEFAULT_LOG_LEVEL,
  };
}
