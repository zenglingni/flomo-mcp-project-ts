/**
 * @file flomo.service.test.ts
 * @desc L2 Service 层单测（对应 Python 版 tests/test_service.py）。
 *
 * 覆盖范围：
 * 1. `writeNote`：Mock 分支、空内容、未配置地址、真实 HTTP 200 / 500、网络异常；
 * 2. `searchNote`：正文命中、标签命中、未命中、空关键词；
 * 3. `readNote` / `deleteNote`：正常读取、ID 不存在、删除后确实被移除、ID 为 0、权限不足；
 * 4. 类级共享内存库：两个实例之间能看到彼此的写入/删除结果。
 *
 * 网络隔离：真实写入分支用 `vi.stubGlobal("fetch", ...)` 打桩，
 * 全程不产生任何外网流量。之所以不直连真实 flomo：IWH Webhook 是单向往真实账号写数据的，
 * 测试会污染用户数据，而且网络抖动会让用例随机失败。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { FlomoClient, MOCK_API_URL_MARKER, SEED_NOTES } from "../../src/flomo.js";

/** 断言用的 mock 地址（含 mock.test 即走本地短路）。 */
const MOCK_URL = "https://mock.test/webhook";

/** 断言用的"真实"地址（不含 mock.test，会走 fetch 分支）。 */
const REAL_URL = "https://flomoapp.com/iwh/xxx/";

/**
 * 构造一个只实现本项目用到字段的假 Response。
 *
 * @param options.ok     是否 2xx
 * @param options.status HTTP 状态码
 * @param options.body   响应正文
 * @returns 可直接被 `response.ok` / `.text()` 消费的对象
 */
function fakeResponse(options: {
  ok: boolean;
  status: number;
  body: string;
}): Response {
  return {
    ok: options.ok,
    status: options.status,
    text: async () => options.body,
  } as unknown as Response;
}

/**
 * 守护 Service 层：真实写入契约、Mock 分支边界、真删除语义、类级共享库。
 */
describe("FlomoClient（Service 层）", () => {
  // 内存库是类级共享的：每个用例前必须还原，否则"上一条删了数据"会污染下一条
  beforeEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    FlomoClient.resetMockDatabase(SEED_NOTES);
    vi.unstubAllGlobals();
  });

  // ==========================================================================
  // writeNote：Mock 分支 + 真实 HTTP 分支
  // ==========================================================================
  /**
   * 写入：入参边界、Mock 短路、真实 HTTP 契约（方法 / 头 / 体）、非 2xx 与网络异常。
   */
  describe("writeNote", () => {
    it("✅ Mock 分支：地址含 mock.test 时直接返回成功，不发请求", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const client = new FlomoClient(MOCK_URL);
      const result = await client.writeNote("测试笔记");

      expect(result).toEqual({ success: true, message: "mock写入成功" });
      // 关键断言：mock 分支必须彻底短路，一旦真的发了请求，测试环境就会写脏真实账号
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("❌ 空内容：抛 invalid content", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.writeNote("")).rejects.toThrow("invalid content");
    });

    it("❌ 未配置地址：抛 FLOMO_API_URL 未配置", async () => {
      // 直接构造 Service，绕过 Controller 的配置校验：
      // 保证"就算有人绕过上层直接调 Service，也不会拿空地址去发请求"
      const client = new FlomoClient("");
      await expect(client.writeNote("测试笔记")).rejects.toThrow(
        "FLOMO_API_URL 未配置",
      );
    });

    it("✅ 真实 HTTP 200：返回成功并透传 rawResponse", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        fakeResponse({ ok: true, status: 200, body: "ok" }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new FlomoClient(REAL_URL);
      const result = await client.writeNote("真实写入");

      expect(result.success).toBe(true);
      expect(result.message).toBe("笔记提交到flomo成功");
      // rawResponse 是排查线上 webhook 问题的唯一现场证据，必须原样保留
      expect(result.rawResponse).toBe("ok");
    });

    it("✅ 真实 HTTP：请求方法 / 头 / 请求体符合 flomo IWH 契约", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        fakeResponse({ ok: true, status: 200, body: "ok" }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new FlomoClient(REAL_URL);
      await client.writeNote("契约校验");

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(REAL_URL);
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json" });
      expect(init.body).toBe(JSON.stringify({ content: "契约校验" }));
    });

    it("❌ 真实 HTTP 500：抛错并带上状态码与响应体", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          fakeResponse({ ok: false, status: 500, body: "boom" }),
        ),
      );

      const client = new FlomoClient(REAL_URL);
      // 非 2xx 若被当成成功静默返回，用户会以为笔记写进去了（实际丢了）
      await expect(client.writeNote("真实写入")).rejects.toThrow(
        "flomo webhook request failed, status:500, response:boom",
      );
    });

    it("❌ 网络异常：fetch 抛错时原样向上抛", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("connect timeout")),
      );

      const client = new FlomoClient(REAL_URL);
      await expect(client.writeNote("真实写入")).rejects.toThrow(
        "connect timeout",
      );
    });
  });

  // ==========================================================================
  // searchNote：命中 / 未命中 / 空关键词
  // ==========================================================================
  /**
   * 检索：正文与标签双向命中、0 命中形态（空数组而非 undefined）、返回副本不可反改库。
   */
  describe("searchNote", () => {
    it("✅ 正文命中：关键词 MCP 命中 id=1", async () => {
      const client = new FlomoClient(MOCK_URL);
      const result = await client.searchNote("MCP");

      expect(result.keyword).toBe("MCP");
      expect(result.total).toBe(1);
      expect(result.data[0].id).toBe(1);
    });

    it("✅ 标签命中：关键词只出现在 tag 里也要命中", async () => {
      const client = new FlomoClient(MOCK_URL);
      const result = await client.searchNote("生活");

      // 守住 `tag.includes(keyword)` 这一半条件：只匹配正文会让标签检索全部失效
      expect(result.total).toBe(1);
      expect(result.data[0].id).toBe(2);
    });

    it("✅ 未命中：返回 total=0 且 data 为空数组（不是 undefined）", async () => {
      const client = new FlomoClient(MOCK_URL);
      const result = await client.searchNote("不存在的关键词");

      expect(result.total).toBe(0);
      // Controller 会直接序列化 data，若为 undefined 会让模型读到脏文本
      expect(result.data).toEqual([]);
    });

    it("❌ 空关键词：抛 keyword is required", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.searchNote("")).rejects.toThrow("keyword is required");
    });

    it("✅ 返回的是副本：修改结果不影响内存库", async () => {
      const client = new FlomoClient(MOCK_URL);
      const result = await client.searchNote("MCP");

      result.data[0].content = "被外部改掉了";
      const again = await client.readNote(1);
      expect(again.content).toContain("MCP");
    });
  });

  // ==========================================================================
  // readNote / deleteNote：正常路径与边界
  // ==========================================================================
  /**
   * 读取：正常命中、ID 不存在、id=0 视为未传（三种语义不能混）。
   */
  describe("readNote", () => {
    it("✅ 正常读取：id=1 的正文包含 MCP", async () => {
      const client = new FlomoClient(MOCK_URL);
      const note = await client.readNote(1);

      expect(note.id).toBe(1);
      expect(note.content).toContain("MCP");
    });

    it("❌ ID 不存在：抛「找不到 ID 为 99 的笔记」", async () => {
      const client = new FlomoClient(MOCK_URL);
      // 查到空必须报错而不是返回 undefined：
      // 否则 Controller 会把它拼成 "Note Details: undefined"，诱导模型编造内容
      await expect(client.readNote(99)).rejects.toThrow(
        "找不到 ID 为 99 的笔记",
      );
    });

    it("❌ ID 为 0：视为未传，抛 note id is required", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.readNote(0)).rejects.toThrow("note id is required");
    });
  });

  /**
   * 删除：真删除、删除后检索同步减少、权限拦截、不存在与 id=0 的区分。
   */
  describe("deleteNote", () => {
    it("✅ 删除成功后确实从内存库移除", async () => {
      const client = new FlomoClient(MOCK_URL);

      const result = await client.deleteNote(1);
      expect(result.success).toBe(true);
      expect(result.message).toBe("笔记 (ID: 1) 已成功删除");

      // 最关键的一条：只断言文案的话，"假删除"也能测试全绿
      await expect(client.readNote(1)).rejects.toThrow("找不到 ID 为 1 的笔记");
    });

    it("✅ 删除后搜索命中数同步减少", async () => {
      const client = new FlomoClient(MOCK_URL);

      expect((await client.searchNote("生活")).total).toBe(1);
      await client.deleteNote(2);
      expect((await client.searchNote("生活")).total).toBe(0);
    });

    it("❌ id=3：模拟权限不足", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.deleteNote(3)).rejects.toThrow("权限不足(mock模拟)");
    });

    it("❌ ID 不存在：抛「无法删除」（与读取的措辞区分开）", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.deleteNote(99)).rejects.toThrow(
        "找不到 ID 为 99 的笔记，无法删除",
      );
    });

    it("❌ ID 为 0：抛 note id is required", async () => {
      const client = new FlomoClient(MOCK_URL);
      await expect(client.deleteNote(0)).rejects.toThrow("note id is required");
    });
  });

  // ==========================================================================
  // 类级共享内存库（Python 版用类属性实现的关键契约）
  // ==========================================================================
  /**
   * 共享库：跨实例可见、快照为独立副本、支持注入数据集（测试隔离与样本生成的前提）。
   */
  describe("类级共享内存库", () => {
    it("✅ 两个实例共享同一份数据（写→搜→删能串起来）", async () => {
      const writer = new FlomoClient(MOCK_URL);
      const reader = new FlomoClient(MOCK_URL);

      expect(MOCK_API_URL_MARKER).toBe("mock.test");
      await writer.deleteNote(2);

      // 若库挂在实例上，这里仍会读到 id=2，Controller 的"写→搜→删"就会断裂
      await expect(reader.readNote(2)).rejects.toThrow("找不到 ID 为 2 的笔记");
    });

    it("✅ snapshotMockDatabase 返回独立副本", () => {
      const snapshot = FlomoClient.snapshotMockDatabase();
      snapshot[0].content = "外部篡改";

      expect(FlomoClient.peekMockDatabase()[0].content).toBe(
        "今天学习了 MCP 协议 #AI",
      );
    });

    it("✅ resetMockDatabase 支持注入自定义数据集", async () => {
      FlomoClient.resetMockDatabase([
        { id: 100, content: "第100条：注入数据", tag: "N100" },
      ]);

      const client = new FlomoClient(MOCK_URL);
      const result = await client.searchNote("N100");
      expect(result.total).toBe(1);
      expect(result.data[0].id).toBe(100);
    });
  });
});
