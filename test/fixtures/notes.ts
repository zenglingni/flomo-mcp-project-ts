/**
 * @file fixtures/notes.ts
 * @desc 统一 Mock 数据管理：所有测试用笔记数据的唯一来源。
 *
 * 为什么集中管理：
 * 1. **避免硬编码漂移**：过去每个测试文件自己写 `{ id: 1, content: "…" }`，
 *    种子文案一改就要同步改 N 个文件；
 * 2. **复用产品种子**：`SEED_NOTES` 直接复用 `src/flomo.ts` 的常量，
 *    保证"测试断言的数据"与"服务端真实数据"永远是同一份；
 * 3. **覆盖边界**：额外提供空正文、超长文本、非 ASCII 等边界数据，
 *    让正向/边界/异常三类场景有统一的素材来源。
 */
import { SEED_NOTES } from "../../src/flomo.js";
import type { Note } from "../../src/types.js";

/**
 * 产品默认种子数据（复用 `src/flomo.ts`，不重复定义）。
 *
 * 约定：`id=3` 是不可删除的权限演示数据，断言时不要假设它可被删除。
 */
export { SEED_NOTES };

/**
 * 构造一条笔记，未指定的字段用默认值填充。
 *
 * @param overrides 需要覆盖的字段（`id` 必填，便于断言定位）
 * @returns 一条完整的笔记对象
 */
export function makeNote(overrides: Partial<Note> & Pick<Note, "id">): Note {
  return {
    content: `第 ${overrides.id} 条测试笔记`,
    tag: `T${String(overrides.id).padStart(3, "0")}`,
    ...overrides,
  };
}

/**
 * 自定义注入数据集：覆盖"空正文 / 超长文本 / 非 ASCII / 特殊字符"四类边界。
 *
 * 用途：验证数据集注入能力（样本启动器、`resetMockDatabase`）以及
 * 各类极端内容在搜索/读取链路中的表现。
 */
export const CUSTOM_DATASET: readonly Note[] = Object.freeze([
  makeNote({ id: 100, content: "第100条：注入数据", tag: "N100" }),
  makeNote({ id: 101, content: "", tag: "N101" }),
  makeNote({
    id: 102,
    content: `第102条：日本語とEnglish混合 🚀 ${"长文本".repeat(40)}`,
    tag: "N102",
  }),
  makeNote({ id: 103, content: '引号"与<尖括号>、\\反斜杠', tag: "N103" }),
]);

/**
 * 批量生成指定数量的笔记（用于"大库检索 / 分页缺失"等边界场景）。
 *
 * @param count 生成条数
 * @param prefix 关键词前缀，便于用 `search` 精确命中
 * @returns 生成的数据集（id 从 1 开始连续递增）
 */
export function makeDataset(count: number, prefix = "批量"): Note[] {
  return Array.from({ length: count }, (_unused, index) => {
    const id = index + 1;
    return makeNote({ id, content: `${prefix}${id}：MCP 协议要点 ${id}`, tag: `B${String(id).padStart(3, "0")}` });
  });
}

/** 搜索结果期望值：命中 id=1 的关键词（种子数据里唯一包含该词的正文）。 */
export const KEYWORD_HIT_CONTENT = "MCP";

/** 搜索结果期望值：只出现在标签里的关键词（守住 tag 匹配分支）。 */
export const KEYWORD_HIT_TAG = "生活";

/** 保证搜不到的关键词（用于 0 命中断言）。 */
export const KEYWORD_MISS = "不存在的关键词";
