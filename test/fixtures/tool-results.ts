/**
 * @file fixtures/tool-results.ts
 * @desc MCP 工具结果的统一断言辅助。
 *
 * 为什么要统一：MCP 返回结构是 `{ content: [...], isError? }`，
 * 不同传输层/客户端返回的 TypeScript 类型略有差异（SDK 是联合类型），
 * 每个测试各自写一遍 `as any` 收窄既难读也容易漏断言。
 * 这里提供单一收窄入口，断言失败时输出也更稳定。
 */
import type { TextContent, ToolCallResult } from "../../src/types.js";

/**
 * 取工具结果中的第一段文本。
 *
 * @param result 任意形态的工具结果（SDK / 原生 / 自研 Controller）
 * @returns 文本内容；结果为空时返回空串
 */
export function textOf(result: unknown): string {
  const record = result as {
    content?: Array<Partial<TextContent>>;
  };
  return record.content?.[0]?.text ?? "";
}

/**
 * 判断工具结果是否为失败结果（`isError: true`）。
 *
 * @param result 任意形态的工具结果
 * @returns 是否为失败结果
 */
export function isErrorResult(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

/**
 * 构造一个成功的文本结果（用于打桩 Service 返回值）。
 *
 * @param text 文本正文
 * @returns 标准工具结果
 */
export function makeToolResult(text: string): ToolCallResult {
  return { content: [{ type: "text", text }] };
}

/**
 * 构造一个失败的文本结果（用于断言 isError 分支）。
 *
 * @param text 文本正文
 * @returns 带 `isError: true` 的工具结果
 */
export function makeErrorResult(text: string): ToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}
