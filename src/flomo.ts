/**
 * @file flomo.ts
 * @desc Service 层：真实的 HTTP 请求 + 进程内内存 Mock。
 *
 * 职责边界（与 Python 版 src/flomo.py 完全一致）：
 * 这里只关心"怎么读写笔记"，**不感知 MCP 协议**，也不做协议层异常包装。
 * 因此它可以被 Controller（stdio / HTTP）、原生 JSON-RPC 实现、单元测试任意复用，
 * 不存在"换个传输层就要复制一份业务逻辑"的问题。
 *
 * 与 Python 版的三个关键对齐点：
 * 1. **内存库是类级共享的**（Python 用类属性 `_mock_database`）。
 *    Controller 每次工具调用都会 `new FlomoClient(...)`，如果库挂在实例上，
 *    "写→搜→删"永远串不起来，会退化成三个互不相干的假实现。
 * 2. **删除是真删除**：从内存库中移除元素，删完再读会报"找不到"。
 *    只回成功文案的"假删除"在真实联调时才会暴露（笔记越删越多）。
 * 3. **mock.test 短路**：地址含 `mock.test` 时写入直接返回成功，彻底隔离网络，
 *    让单测 / E2E / Agent 演示都不会往真实 flomo 账号写脏数据。
 */
import type {
  DeleteNoteResult,
  Note,
  SearchNoteResult,
  WriteNoteResult,
} from "./types.js";

/**
 * 默认种子数据（与 Python 版逐字一致）。
 *
 * `id=3` 被刻意设置为"不可删除"，用于演示 Service → Controller → MCP 的
 * 完整异常链路；改动这里会同时影响 L2 单测与 HTTP 端点的错误语义用例。
 */
export const SEED_NOTES: readonly Note[] = Object.freeze([
  { id: 1, content: "今天学习了 MCP 协议 #AI", tag: "AI" },
  { id: 2, content: "买牛奶、鸡蛋、面包 #生活", tag: "生活" },
  { id: 3, content: "Python 接口自动化练习 #技术", tag: "技术" },
]);

/** mock 写入的分支判据：只要地址包含这个片段，就不发真实网络请求。 */
export const MOCK_API_URL_MARKER = "mock.test";

/** 不可删除的笔记 ID：模拟服务端权限拦截（仅用于演示异常链路）。 */
const PERMISSION_DENIED_NOTE_ID = 3;

/**
 * Flomo 笔记读写客户端。
 *
 * 真实能力：`writeNote` 走 flomo IWH Webhook 发起 HTTP POST（单向写入）。
 * Mock 能力：`searchNote` / `readNote` / `deleteNote` 操作进程内的内存数据库。
 */
export class FlomoClient {
  /**
   * 类级共享的模拟数据库。
   *
   * 用 `static` 而不是实例字段，原因见文件头第 1 点：Controller 每次调用都新建实例，
   * 只有共享才能在同一个进程内串起"写→搜→读→删"。
   * 声明为 private：外部只能通过 `resetMockDatabase` / `snapshotMockDatabase` 访问，
   * 避免任何模块直接 push/remove 导致状态不可控。
   */
  private static mockDatabase: Note[] = FlomoClient.cloneNotes(SEED_NOTES);

  /** webhook 地址（可能为空串，表示未配置） */
  private readonly apiUrl: string;

  /**
   * @param apiUrl flomo IWH Webhook 完整地址，或含 `mock.test` 的 mock 地址
   */
  constructor(apiUrl: string) {
    this.apiUrl = apiUrl;
  }

  // ==========================================================================
  // 测试 / 数据注入钩子
  // ==========================================================================

  /**
   * 把内存库重置为指定数据（不传则恢复默认种子数据）。
   *
   * 存在两个真实用途：
   * 1. 单测隔离：删除类用例会改动共享库，必须在每个用例前恢复，否则"单跑通过、全量失败"；
   * 2. 样本注入：`test/samples/mock-server.ts` 在启动前注入 60 条数据集，
   *    从而用真实 MCP 链路产出足够多样的返回文本（对应 Python tests/samples/mock_server.py）。
   *
   * @param notes 目标数据；内部会做浅拷贝，调用方后续修改数组不会影响内存库
   */
  static resetMockDatabase(notes: readonly Note[] = SEED_NOTES): void {
    FlomoClient.mockDatabase = FlomoClient.cloneNotes(notes);
  }

  /**
   * 取当前内存库的快照（深拷贝一层，元素本身是扁平对象）。
   *
   * @returns 与内存库内容相同、但引用独立的数组，调用方随意修改都不会污染真实数据
   */
  static snapshotMockDatabase(): Note[] {
    return FlomoClient.cloneNotes(FlomoClient.mockDatabase);
  }

  /**
   * 取当前内存库的只读视图（不拷贝，供只读断言使用）。
   *
   * @returns 内存库引用；仅用于读取，写入请走业务方法
   */
  static peekMockDatabase(): readonly Note[] {
    return FlomoClient.mockDatabase;
  }

  /**
   * 浅拷贝一组笔记（每个元素都换成新对象）。
   *
   * 为什么不用 `structuredClone`：元素是扁平的 `{id, content, tag}`，
   * 手工拷贝既明确又不引入额外开销；同时天然兼容 readonly 输入。
   *
   * @param notes 源数据
   * @returns 新数组 + 新元素对象
   */
  private static cloneNotes(notes: readonly Note[]): Note[] {
    return notes.map((note) => ({ ...note }));
  }

  // ==========================================================================
  // 业务能力：写入 / 搜索 / 读取 / 删除
  // ==========================================================================

  /**
   * 写入一条笔记。
   *
   * 真实的 flomo IWH Webhook 只支持单向写入，因此这里没有"写入后返回 id"的能力，
   * 真实分支只透传服务端响应原文。
   *
   * 安全说明：Python 版显式使用 `httpx.AsyncClient(trust_env=False)` 忽略代理环境变量；
   * Node 的内置 fetch（undici）默认不读取 `HTTP_PROXY` / `HTTPS_PROXY`，
   * 因此天然不会被"代理劫持"改道。地址本身的白名单校验在 `security.validateApiUrl`
   * 与 `tool-registry.getClient` 中统一完成。
   *
   * @param content 笔记正文；空串视为非法参数
   * @returns 写入结果；真实分支会带上 webhook 响应原文
   * @throws Error 内容为空 / 未配置地址 / webhook 返回非 2xx
   */
  async writeNote(content: string): Promise<WriteNoteResult> {
    // 参数校验：空笔记在 flomo 侧没有意义，必须在最靠近数据源的地方拦住
    if (!content) {
      throw new Error("invalid content");
    }
    // 配置校验：Service 是底层组件，不能只依赖上层做检查（可能被脚本直连调用）
    if (!this.apiUrl) {
      throw new Error("FLOMO_API_URL 未配置");
    }

    // Mock 分支：只要地址含 mock.test 就直接返回，测试时彻底隔离网络
    if (this.apiUrl.includes(MOCK_API_URL_MARKER)) {
      return { success: true, message: "mock写入成功" };
    }

    // 真实分支：POST JSON，响应体原样保存，便于线上排障
    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    const rawResponse = await response.text();

    // 非 2xx 必须显式失败：静默当成功会让用户以为笔记写进去了（实际丢了）
    if (!response.ok) {
      throw new Error(
        `flomo webhook request failed, status:${response.status}, response:${rawResponse}`,
      );
    }

    return {
      success: true,
      message: "笔记提交到flomo成功",
      rawResponse,
    };
  }

  /**
   * 按关键词搜索笔记：正文**或**标签命中即算匹配（对应 flomo 的 #tag 语义）。
   *
   * @param keyword 检索词；空串直接拒绝
   * @returns 关键词、命中条数与命中数据本体
   * @throws Error 关键词为空
   */
  async searchNote(keyword: string): Promise<SearchNoteResult> {
    // 空关键词会命中全部数据，等于把用户所有笔记一次性塞进模型上下文：
    // 既费 token 又可能泄露无关内容，必须在 Service 层挡住
    if (!keyword) {
      throw new Error("keyword is required");
    }

    const data = FlomoClient.mockDatabase
      .filter((note) => note.content.includes(keyword) || note.tag.includes(keyword))
      // 返回副本：调用方修改结果不应影响内存库
      .map((note) => ({ ...note }));

    return { keyword, total: data.length, data };
  }

  /**
   * 按 ID 读取单条笔记。
   *
   * @param id 笔记 ID；0 / 负数 / 非整数都会被拒绝
   * @returns 命中笔记的副本
   * @throws Error 未传 ID 或 ID 不存在
   */
  async readNote(id: number): Promise<Note> {
    // 与 Python 的 `if not note_id` 语义对齐：0 视为"未传"
    if (!id) {
      throw new Error("note id is required");
    }

    const note = FlomoClient.findNote(id);
    if (!note) {
      throw new Error(`找不到 ID 为 ${id} 的笔记`);
    }
    return { ...note };
  }

  /**
   * 按 ID 删除笔记。
   *
   * `id === 3` 被故意设置成"权限不足"，用于演示异常处理链路：
   * Service 抛出的"权限不足"与"找不到"是两种不同语义，上层可以给出不同提示。
   *
   * @param id 笔记 ID
   * @returns 删除成功文案
   * @throws Error 未传 ID / 权限不足 / ID 不存在
   */
  async deleteNote(id: number): Promise<DeleteNoteResult> {
    if (!id) {
      throw new Error("note id is required");
    }

    // 模拟服务端权限拦截：这条数据不可删除，用来验证 Controller 的异常包装链路
    if (id === PERMISSION_DENIED_NOTE_ID) {
      throw new Error(`无法删除 ID 为 ${id} 的笔记，权限不足(mock模拟)`);
    }

    const note = FlomoClient.findNote(id);
    if (!note) {
      throw new Error(`找不到 ID 为 ${id} 的笔记，无法删除`);
    }

    // 真正从内存库移除：删除后再搜索/读取能立刻反映结果（不是"假删除"）
    FlomoClient.mockDatabase = FlomoClient.mockDatabase.filter(
      (item) => item.id !== note.id,
    );

    return { success: true, message: `笔记 (ID: ${id}) 已成功删除` };
  }

  /**
   * 在内存库中按 ID 查找笔记（返回引用，供内部删除使用）。
   *
   * @param id 笔记 ID
   * @returns 命中时返回库中对象引用；未命中返回 undefined
   */
  private static findNote(id: number): Note | undefined {
    return FlomoClient.mockDatabase.find((note) => note.id === id);
  }
}
