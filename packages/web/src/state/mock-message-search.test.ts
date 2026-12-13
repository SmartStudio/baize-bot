import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { BotId, MessageListResponse, MessageSearchResponse, PokerTableResponse } from "@baize/shared";
import { groupRoutes } from "../../mock/routes/groups.js";
import { pokerRoutes } from "../../mock/routes/poker.js";
import { appendMessage, reseed, resetPoker } from "../../mock/state.js";

type Reply = { status: number; json: unknown };

async function callRoute(
  handler: typeof groupRoutes,
  method: string,
  pathWithQuery: string,
  body?: unknown,
): Promise<Reply> {
  const reply: Reply = { status: 0, json: null };
  const res = {
    writeHead: (status: number) => {
      reply.status = status;
      return res;
    },
    end: (payload?: string) => {
      reply.json = payload === undefined ? null : JSON.parse(payload);
    },
  };
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  const url = new URL(`http://mock${pathWithQuery}`);
  const handled = await handler({
    req: req as unknown as IncomingMessage,
    res: res as unknown as ServerResponse,
    url,
    path: url.pathname,
    method,
    push: () => undefined,
  });
  expect(handled, `${method} ${pathWithQuery} 应被路由接住`).toBe(true);
  return reply;
}

describe("mock 消息搜索与 around/after 分页", () => {
  beforeEach(() => {
    reseed();
    resetPoker();
  });

  it("牌桌开手后 Mock 搜索返回老白公开消息且带有效 seq，私密消息不泄露", async () => {
    await callRoute(pokerRoutes, "POST", "/api/poker/test/delay", { ms: null });
    const created = PokerTableResponse.parse(
      (await callRoute(pokerRoutes, "POST", "/api/poker/tables", { requestId: "search-1" })).json,
    ).table;
    await callRoute(pokerRoutes, "POST", `/api/poker/tables/${created.groupId}/hands`, {});

    const advisorMsg = appendMessage(
      created.groupId,
      { kind: "bot", botId: created.host.botId, text: "仅用户可见的老白历史建议_HINT_1", streaming: false },
      { visibleTo: [{ kind: "user" }] },
    );

    appendMessage(
      created.groupId,
      { kind: "bot", botId: created.host.botId, text: "只给 Bot 看的牌局底牌", streaming: false },
      { visibleTo: [{ kind: "bot", botId: created.host.botId }] },
    );

    const searchReply = await callRoute(groupRoutes, "GET", `/api/messages/search?q=${encodeURIComponent("新一手")}`);
    expect(searchReply.status).toBe(200);
    const parsed = MessageSearchResponse.parse(searchReply.json);
    expect(parsed.items.some((hit) => hit.groupId === created.groupId)).toBe(true);
    const hit = parsed.items.find((item) => item.groupId === created.groupId);
    expect(hit).toMatchObject({
      groupId: created.groupId,
      groupKind: "team",
      groupName: "周末德州",
      sender: { kind: "bot", botId: created.host.botId, name: "老白" },
    });
    expect(hit!.seq).toBeGreaterThan(0);

    const advisorSearch = await callRoute(groupRoutes, "GET", `/api/messages/search?q=${encodeURIComponent("HINT_1")}`);
    expect(advisorSearch.status).toBe(200);
    const advisorHits = MessageSearchResponse.parse(advisorSearch.json).items;
    expect(advisorHits).toHaveLength(1);
    expect(advisorHits[0]).toMatchObject({
      messageId: advisorMsg.id,
      groupId: created.groupId,
      sender: { kind: "bot", botId: created.host.botId, name: "老白" },
    });

    const advisorAround = MessageListResponse.parse(
      (await callRoute(groupRoutes, "GET", `/api/groups/${created.groupId}/messages?around=${advisorMsg.id}`)).json,
    );
    expect(advisorAround.messages.some((m) => m.id === advisorMsg.id)).toBe(true);

    const secretReply = await callRoute(
      groupRoutes,
      "GET",
      `/api/messages/search?q=${encodeURIComponent("只给 Bot 看的牌局底牌")}`,
    );
    expect(secretReply.status).toBe(200);
    expect(MessageSearchResponse.parse(secretReply.json).items).toEqual([]);
  });

  it("支持 around 和 after 锚定历史分页并过滤不可见消息", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      ids.push(appendMessage("grp_sales", { kind: "user", text: `历史-${i}` }).id);
    }
    const hidden = appendMessage(
      "grp_sales",
      { kind: "bot", botId: BotId.parse("bot_sales"), text: "隐藏邻居", streaming: false },
      { visibleTo: [{ kind: "bot", botId: BotId.parse("bot_sales") }] },
    );

    const centered = MessageListResponse.parse(
      (await callRoute(groupRoutes, "GET", `/api/groups/grp_sales/messages?around=${ids[9]}&limit=6`)).json,
    );
    expect(centered.messages.map((m) => (m.body.kind === "user" ? m.body.text : ""))).toEqual([
      "历史-8",
      "历史-9",
      "历史-10",
      "历史-11",
      "历史-12",
      "历史-13",
    ]);
    expect(centered.hasMore).toBe(true);
    expect(centered.hasNewer).toBe(true);
    expect(centered.messages.some((m) => m.id === hidden.id)).toBe(false);

    const tail = MessageListResponse.parse(
      (
        await callRoute(
          groupRoutes,
          "GET",
          `/api/groups/grp_sales/messages?after=${centered.messages.at(-1)!.id}&limit=20`,
        )
      ).json,
    );
    expect(tail.messages.at(-1)?.id).toBe(ids[24]);
    expect(tail.hasNewer).toBe(false);
    expect(tail.hasMore).toBe(true);

    const hiddenCursor = await callRoute(groupRoutes, "GET", `/api/groups/grp_sales/messages?around=${hidden.id}`);
    expect(hiddenCursor.status).toBe(404);

    const conflict = await callRoute(
      groupRoutes,
      "GET",
      `/api/groups/grp_sales/messages?before=${ids[0]}&around=${ids[1]}`,
    );
    expect(conflict.status).toBe(400);
  });
});
