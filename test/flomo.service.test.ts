import { describe, it, expect } from "vitest";
import { FlomoClient } from "../src/flomo.js";

// 💡 修复：使用业务代码里支持的特殊 mock 地址，不走真实网络
const MOCK_IWH_URL = "https://mock.test/webhook";

describe("FlomoClient 单元测试", () => {
  it("✅ writeNote：正常提交笔记，返回成功 (走Mock分支)", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    const res = await client.writeNote({ content: "测试笔记" });
    expect(res.success).toBe(true);
    expect(res.message).toBe("mock写入成功");
  });

  it("❌ writeNote：content为空抛异常", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    await expect(client.writeNote({ content: "" })).rejects.toThrow("invalid content");
  });

  it("❌ writeNote：apiUrl为空抛未配置", async () => {
    const client = new FlomoClient({ apiUrl: "" });
    await expect(client.writeNote({ content: "xxx" })).rejects.toThrow("FLOMO_API_URL(iwh完整地址) 未配置");
  });

  it("✅ searchNote：关键词AI，命中笔记", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    const res = await client.searchNote({ keyword: "AI" });
    expect(res.total).toBe(1);
    expect(res.data[0].id).toBe(1);
  });

  it("❌ searchNote：keyword为空抛错", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    await expect(client.searchNote({ keyword: "" })).rejects.toThrow("keyword is required");
  });

  it("✅ readNote：根据id读取笔记", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    const note = await client.readNote({ id: 2 });
    expect(note.content).toContain("买牛奶");
  });

  it("❌ readNote：不存在的id抛错", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    await expect(client.readNote({ id: 999 })).rejects.toThrow("找不到 ID 为 999 的笔记");
  });

  it("✅ deleteNote：正常删除笔记", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    const res = await client.deleteNote({ id: 1 });
    expect(res.success).toBe(true);
  });

  it("❌ deleteNote：id=3模拟权限不足", async () => {
    const client = new FlomoClient({ apiUrl: MOCK_IWH_URL });
    await expect(client.deleteNote({ id: 3 })).rejects.toThrow("权限不足(mock模拟)");
  });
});