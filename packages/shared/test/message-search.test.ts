import { describe, expect, it } from "vitest";
import {
  MESSAGE_SEARCH_DEFAULT_LIMIT,
  MESSAGE_SEARCH_MAX_LIMIT,
  MESSAGE_SEARCH_MAX_QUERY,
  MESSAGE_SEARCH_SNIPPET_MAX,
  MessageSearchHit,
  MessageSearchQuery,
  MessageSearchResponse,
  buildSearchSnippet,
  escapeLikePattern,
} from "../src/index.js";

describe("消息搜索契约与辅助函数", () => {
  it("MessageSearchQuery 裁剪空白、校验长度与空字符，limit 默认 20 且限制在 1..50", () => {
    expect(MessageSearchQuery.parse({ q: "  报价单  " })).toEqual({
      q: "报价单",
      limit: MESSAGE_SEARCH_DEFAULT_LIMIT,
    });
    expect(MessageSearchQuery.parse({ q: "a".repeat(MESSAGE_SEARCH_MAX_QUERY), limit: "1" })).toEqual({
      q: "a".repeat(MESSAGE_SEARCH_MAX_QUERY),
      limit: 1,
    });
    expect(MessageSearchQuery.parse({ q: "x", limit: 50 })).toEqual({
      q: "x",
      limit: MESSAGE_SEARCH_MAX_LIMIT,
    });
    expect(MessageSearchQuery.parse({ q: "x", limit: "50" })).toEqual({
      q: "x",
      limit: 50,
    });

    for (const invalid of [
      {},
      { q: "" },
      { q: "   \n\t  " },
      { q: "字".repeat(MESSAGE_SEARCH_MAX_QUERY + 1) },
      { q: "报价\u0000" },
      { q: "ok", limit: "" },
      { q: "ok", limit: "0" },
      { q: "ok", limit: 0 },
      { q: "ok", limit: "-1" },
      { q: "ok", limit: -1 },
      { q: "ok", limit: "51" },
      { q: "ok", limit: 51 },
      { q: "ok", limit: "1.5" },
      { q: "ok", limit: 1.5 },
      { q: "ok", limit: "abc" },
      { q: "ok", limit: " 5 " },
    ]) {
      expect(MessageSearchQuery.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it("escapeLikePattern 转义反斜线、百分号与下划线", () => {
    expect(escapeLikePattern("plain text")).toBe("plain text");
    expect(escapeLikePattern("50% off_v1\\doc")).toBe("50\\% off\\_v1\\\\doc");
    expect(escapeLikePattern("\\%_\\")).toBe("\\\\\\%\\_\\\\");
  });

  it("buildSearchSnippet 折叠换行并居中截取，不劈断 UTF-16 代理对", () => {
    expect(buildSearchSnippet("  第一行\n\n第二行  ", "第二行")).toBe("第一行 第二行");

    const prefix = "前文".repeat(80);
    const suffix = "后文".repeat(80);
    const text = `${prefix}目标关键词${suffix}`;
    const snippet = buildSearchSnippet(text, "目标关键词");
    expect(snippet.length).toBeLessThanOrEqual(MESSAGE_SEARCH_SNIPPET_MAX);
    expect(snippet).toContain("目标关键词");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);

    // 大小写无关命中定位
    const ascii = `${"a".repeat(150)}TargetWord${"b".repeat(150)}`;
    const asciiSnippet = buildSearchSnippet(ascii, "targetword");
    expect(asciiSnippet).toContain("TargetWord");
    expect(asciiSnippet.length).toBeLessThanOrEqual(MESSAGE_SEARCH_SNIPPET_MAX);

    // 末尾命中且满代理对不劈开 emoji
    const emojis = "😀".repeat(130);
    const withTarget = `${emojis}命中`;
    const emojiSnippet = buildSearchSnippet(withTarget, "命中", 30);
    expect(emojiSnippet.length).toBeLessThanOrEqual(30);
    expect(emojiSnippet).toContain("命中");
    expect(/[\uD800-\uDFFF]/.test(emojiSnippet.replaceAll("😀", ""))).toBe(false);

    // 首部命中且截断尾部不劈开 emoji
    const headHit = `命中${emojis}`;
    const headSnippet = buildSearchSnippet(headHit, "命中", 30);
    expect(headSnippet.length).toBeLessThanOrEqual(30);
    expect(headSnippet).toContain("命中");
    expect(/[\uD800-\uDFFF]/.test(headSnippet.replaceAll("😀", ""))).toBe(false);
  });

  it("MessageSearchResponse 与 MessageSearchHit 严格校验字段", () => {
    const base = {
      messageId: "msg_1",
      seq: 12,
      groupId: "grp_1",
      groupKind: "team" as const,
      groupName: "项目群",
      createdAt: "2026-10-14T00:00:00.000Z",
      snippet: "测试摘录",
    };

    const hits = [
      { ...base, sender: { kind: "user" as const } },
      { ...base, messageId: "msg_2", sender: { kind: "bot" as const, botId: "bot_1", name: "小服" } },
      {
        ...base,
        messageId: "msg_3",
        groupKind: "solo" as const,
        sender: { kind: "bot" as const, botId: "bot_2", name: null },
      },
      { ...base, messageId: "msg_4", sender: { kind: "system" as const } },
    ];
    expect(MessageSearchResponse.parse({ items: hits })).toEqual({ items: hits });

    expect(MessageSearchHit.safeParse({ ...hits[0], extra: true }).success).toBe(false);
    expect(MessageSearchHit.safeParse({ ...hits[1], sender: { kind: "bot", botId: "bot_1", name: "" } }).success).toBe(
      false,
    );
    expect(MessageSearchHit.safeParse({ ...hits[0], groupKind: "other" }).success).toBe(false);
    expect(
      MessageSearchHit.safeParse({ ...hits[0], snippet: "字".repeat(MESSAGE_SEARCH_SNIPPET_MAX + 1) }).success,
    ).toBe(false);
    expect(
      MessageSearchResponse.safeParse({ items: Array.from({ length: MESSAGE_SEARCH_MAX_LIMIT + 1 }, () => hits[0]) })
        .success,
    ).toBe(false);
  });
});
