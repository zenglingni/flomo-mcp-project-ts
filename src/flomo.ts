/**
 * @file flomo.ts
 * @desc Flomo 服务封装类
 * 说明：Flomo IWH Webhook 仅支持单向写入笔记。
 * 策略：真实写入走 Webhook，读取/搜索/删除通过内存 Mock 演示。
 */
interface FlomoClientOptions {
  apiUrl: string;
}

export class FlomoClient {
  private readonly apiUrl: string;

  // 💡 内存模拟数据库，仅本地生效
  private readonly mockDatabase = [
    { id: 1, content: "今天学习了 MCP 协议 #AI", tag: "AI", created_at: "2026-12-11 10:00:00" },
    { id: 2, content: "买牛奶、鸡蛋、面包 #生活", tag: "生活", created_at: "2026-12-11 11:30:00" },
    { id: 3, content: "TypeScript 接口与泛型练习 #技术", tag: "技术", created_at: "2026-12-11 14:00:00" },
  ];

  constructor({ apiUrl }: FlomoClientOptions) {
    this.apiUrl = apiUrl;
  }

  /**
   * 写入笔记（真实 HTTP 请求）
   */
  async writeNote({ content }: { content: string }) {
    if (!content) throw new Error("invalid content");
    if (!this.apiUrl) throw new Error("FLOMO_API_URL(iwh完整地址) 未配置");

    // 💡 关键设计：如果 URL 包含 mock.test，直接走本地返回，供单测和 E2E 使用，彻底隔离网络
    if (this.apiUrl.includes("mock.test")) {
      return { success: true, message: "mock写入成功" };
    }

    const resp = await fetch(this.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });

    const text = await resp.text();
    if (!resp.ok) throw new Error(`flomo webhook request failed, status:${resp.status}, response:${text}`);
    
    return { success: true, message: "笔记提交到flomo成功", rawResponse: text };
  }

  /**
   * 搜索笔记（本地 Mock）
   */
  async searchNote({ keyword }: { keyword: string }) {
    if (!keyword) throw new Error("keyword is required");
    const results = this.mockDatabase.filter(item => item.content.includes(keyword) || item.tag.includes(keyword));
    return { keyword, total: results.length, data: results };
  }

  /**
   * 读取笔记（本地 Mock）
   */
  async readNote({ id }: { id: number }) {
    if (!id) throw new Error("note id is required");
    const note = this.mockDatabase.find(item => item.id === id);
    if (!note) throw new Error(`找不到 ID 为 ${id} 的笔记`);
    return note;
  }

  /**
   * 删除笔记（本地 Mock）
   */
  async deleteNote({ id }: { id: number }) {
    if (!id) throw new Error("note id is required");
    // 模拟权限拦截
    if (id === 3) throw new Error(`无法删除 ID 为 ${id} 的笔记，权限不足(mock模拟)`);
    
    const note = this.mockDatabase.find(item => item.id === id);
    if (!note) throw new Error(`找不到 ID 为 ${id} 的笔记，无法删除`);
    return { success: true, message: `笔记 (ID: ${id}) 已成功删除(mock模拟)` };
  }
}