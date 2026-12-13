import {
  ApiError,
  BotId,
  CreateBotResponse,
  CreateGroupResponse,
  MessageId,
  MessageResponse,
  MessageSearchResponse,
  PokerTableResponse,
  RunId,
  type MessageBody,
  type Viewer,
} from "@baize/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bots, groups, messages } from "../src/db/schema.js";
import { newId } from "../src/ids.js";
import { appendMessage, searchMessages } from "../src/repo/messages.js";
import { ensurePokerPresets } from "../src/repo/poker-presets.js";
import { startTestServer, type TestServer } from "./helpers/client.js";
import { createTestDb, type TestDb } from "./helpers/db.js";
import { PASSWORD, makeUser } from "./helpers/fixtures.js";

let database: TestDb;
let server: TestServer;

beforeAll(async () => {
  database = await createTestDb();
  server = await startTestServer(database.db);
});

afterAll(async () => {
  await server.close();
  await database.close();
});

async function setupUser(name = "陈默") {
  const user = await makeUser(database.db, name);
  const client = server.client();
  expect((await client.login(user.email, PASSWORD)).status).toBe(200);
  const insert = async (
    groupId: string,
    body: MessageBody,
    options: { visibleTo?: Viewer[] | null; createdAt?: Date } = {},
  ) => {
    const id = MessageId.parse(newId());
    await database.db.insert(messages).values({
      id,
      groupId,
      body,
      visibleTo: options.visibleTo ?? null,
      createdAt: options.createdAt ?? new Date(),
    });
    return id;
  };
  return { user, client, insert };
}

describe("GET /api/messages/search", () => {
  it("未登录访问返回 401", async () => {
    const anonymous = server.client();
    const res = await anonymous.get("/api/messages/search?q=hello");
    expect(res.status).toBe(401);
  });

  it("拒绝缺失、空白、超长、含空字符的 q 和不合法 limit", async () => {
    const { client } = await setupUser();
    const badUrls = [
      "/api/messages/search",
      "/api/messages/search?q=",
      "/api/messages/search?q=%20%20%0A",
      `/api/messages/search?q=${encodeURIComponent("字".repeat(101))}`,
      "/api/messages/search?q=abc%00def",
      "/api/messages/search?q=ok&limit=0",
      "/api/messages/search?q=ok&limit=-1",
      "/api/messages/search?q=ok&limit=51",
      "/api/messages/search?q=ok&limit=abc",
      "/api/messages/search?q=ok&limit=",
    ];
    for (const url of badUrls) {
      const res = await client.get(url);
      expect(res.status, url).toBe(400);
      ApiError.parse(await res.json());
    }
  });

  it("跨用户严格隔离：用户 B 搜不到用户 A 的消息", async () => {
    const a = await setupUser("用户A");
    const b = await setupUser("用户B");
    const botA = CreateBotResponse.parse(await (await a.client.post("/api/bots", { name: "A助理" })).json());
    const secret = `跨用户隔离口令-${newId()}`;
    await a.insert(botA.group.id, { kind: "user", text: secret });

    const resA = await a.client.get(`/api/messages/search?q=${encodeURIComponent(secret)}`);
    expect(resA.status).toBe(200);
    const parsedA = MessageSearchResponse.parse(await resA.json());
    expect(parsedA.items).toHaveLength(1);
    expect(parsedA.items[0]?.groupId).toBe(botA.group.id);

    const resB = await b.client.get(`/api/messages/search?q=${encodeURIComponent(secret)}`);
    expect(resB.status).toBe(200);
    expect(MessageSearchResponse.parse(await resB.json()).items).toEqual([]);
  });

  it("visibleTo 严格隔离：用户看不到只给 Bot 的消息，Bot 之间也不串看", async () => {
    const owner = await setupUser();
    const botA = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "甲" })).json());
    const botB = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "乙" })).json());
    const team = CreateGroupResponse.parse(
      await (await owner.client.post("/api/groups", { title: "牌局复盘", botIds: [botA.bot.id, botB.bot.id] })).json(),
    );

    const token = `底牌暗号-${newId()}`;
    const publicId = await owner.insert(team.group.id, { kind: "system", text: `${token} 公开` }, { visibleTo: null });
    const userOnlyId = await owner.insert(
      team.group.id,
      { kind: "system", text: `${token} 仅用户` },
      { visibleTo: [{ kind: "user" }] },
    );
    const botAOnlyId = await owner.insert(
      team.group.id,
      { kind: "bot", botId: botA.bot.id, text: `${token} 仅甲`, streaming: false },
      { visibleTo: [{ kind: "bot", botId: botA.bot.id }] },
    );
    const botBOnlyId = await owner.insert(
      team.group.id,
      { kind: "bot", botId: botB.bot.id, text: `${token} 仅乙`, streaming: false },
      { visibleTo: [{ kind: "bot", botId: botB.bot.id }] },
    );

    const userRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(token)}`);
    expect(userRes.status).toBe(200);
    const userHits = MessageSearchResponse.parse(await userRes.json()).items;
    expect(userHits.map((item) => item.messageId)).toEqual([userOnlyId, publicId]);
    expect(JSON.stringify(userHits)).not.toContain("仅甲");
    expect(JSON.stringify(userHits)).not.toContain("仅乙");

    const botBHits = await searchMessages(database.db, owner.user.id, { kind: "bot", botId: botB.bot.id }, token);
    expect(botBHits.map((item) => item.messageId)).toEqual([botBOnlyId, publicId]);
    expect(botBHits.map((item) => item.messageId)).not.toContain(userOnlyId);
    expect(botBHits.map((item) => item.messageId)).not.toContain(botAOnlyId);
  });

  it("已解散群、删光成员的空群、牌桌预置角色单聊都不会出现在搜索结果里", async () => {
    const owner = await setupUser();
    const botA = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "甲" })).json());
    const botB = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "乙" })).json());

    const archivedTeam = CreateGroupResponse.parse(
      await (await owner.client.post("/api/groups", { title: "待解散群", botIds: [botA.bot.id, botB.bot.id] })).json(),
    );
    const emptiedTeam = CreateGroupResponse.parse(
      await (await owner.client.post("/api/groups", { title: "待清空群", botIds: [botA.bot.id, botB.bot.id] })).json(),
    );
    const liveBot = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "丙" })).json());
    const partnerBot = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "丁" })).json());
    const liveTeam = CreateGroupResponse.parse(
      await (
        await owner.client.post("/api/groups", { title: "正常项目群", botIds: [liveBot.bot.id, partnerBot.bot.id] })
      ).json(),
    );

    const keyword = `生命周期-${newId()}`;
    await owner.insert(archivedTeam.group.id, { kind: "user", text: `${keyword} 已解散` });
    await owner.insert(emptiedTeam.group.id, { kind: "user", text: `${keyword} 已清空` });
    const liveMsgId = await owner.insert(liveBot.group.id, { kind: "user", text: `${keyword} 正常单聊` });
    const liveTeamMsgId = await owner.insert(liveTeam.group.id, { kind: "user", text: `${keyword} 正常项目` });

    // 解散第一个多 Bot 群
    expect((await owner.client.post(`/api/groups/${archivedTeam.group.id}/archive`)).status).toBe(204);

    // 预置牌友和老白的隐藏单聊
    await ensurePokerPresets(database.db, owner.user.id);
    const [presetGroup] = await database.db
      .select({ groupId: groups.id })
      .from(groups)
      .innerJoin(bots, eq(bots.id, groups.soloBotId))
      .where(and(eq(groups.ownerId, owner.user.id), eq(bots.role, "player")))
      .limit(1);
    expect(presetGroup).toBeDefined();
    await owner.insert(presetGroup!.groupId, { kind: "user", text: `${keyword} 牌友单聊` });

    // 删掉甲和乙，使 emptiedTeam 变成无成员空群
    expect((await owner.client.delete(`/api/bots/${botA.bot.id}`)).status).toBe(204);
    expect((await owner.client.delete(`/api/bots/${botB.bot.id}`)).status).toBe(204);
    expect((await owner.client.get(`/api/groups/${emptiedTeam.group.id}`)).status).toBe(404);

    const res = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(keyword)}`);
    expect(res.status).toBe(200);
    const hits = MessageSearchResponse.parse(await res.json()).items;
    expect(hits.map((item) => item.messageId)).toEqual([liveTeamMsgId, liveMsgId]);
  });

  it("只匹配可读文本消息（user/bot/system），不匹配 tool_call、card 或 JSON 字段名", async () => {
    const owner = await setupUser();
    const bot = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "小测" })).json());
    const token = `正文过滤-${newId()}`;

    const userMsg = await owner.insert(bot.group.id, { kind: "user", text: `${token} 用户说` });
    const botMsg = await owner.insert(bot.group.id, {
      kind: "bot",
      botId: bot.bot.id,
      text: `${token} Bot答`,
      streaming: false,
    });
    const sysMsg = await owner.insert(bot.group.id, { kind: "system", text: `${token} 系统提示` });
    await owner.insert(bot.group.id, {
      kind: "tool_call",
      runId: RunId.parse(newId()),
      botId: bot.bot.id,
      tool: "bash",
      view: { kind: "bash", command: `echo ${token}` },
      status: "ok",
      durationMs: 10,
    });
    await owner.insert(bot.group.id, {
      kind: "preference_offer",
      botId: bot.bot.id,
      text: `${token} 偏好卡`,
      private: false,
      sourceMessageId: null,
      status: "offered",
      preferenceId: null,
    });

    const hitRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(token)}`);
    expect(hitRes.status).toBe(200);
    const hits = MessageSearchResponse.parse(await hitRes.json()).items;
    expect(hits.map((item) => item.messageId)).toEqual([sysMsg, botMsg, userMsg]);

    // JSON 键名如 streaming 不应匹配没有正文的条目
    await owner.insert(bot.group.id, { kind: "user", text: "普通对话没有键名" });
    const keyRes = await owner.client.get("/api/messages/search?q=streaming");
    expect(keyRes.status).toBe(200);
    expect(MessageSearchResponse.parse(await keyRes.json()).items).toEqual([]);
  });

  it("SQL LIKE 通配符 %、_、\\ 按字面量匹配，不作任意通配", async () => {
    const owner = await setupUser();
    const bot = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "转义" })).json());
    const tag = newId().slice(0, 8);

    const pctHit = await owner.insert(bot.group.id, { kind: "user", text: `${tag} 折扣 50% 优惠` });
    await owner.insert(bot.group.id, { kind: "user", text: `${tag} 普通折扣 500 元` });

    const underHit = await owner.insert(bot.group.id, { kind: "user", text: `${tag} file_v1_name` });
    await owner.insert(bot.group.id, { kind: "user", text: `${tag} fileXv1Xname` });

    const slashHit = await owner.insert(bot.group.id, { kind: "user", text: `${tag} path\\to\\doc` });
    await owner.insert(bot.group.id, { kind: "user", text: `${tag} path/to/doc` });

    const pctRes = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent(`${tag} 折扣 50%`)}`)).json(),
    );
    expect(pctRes.items.map((item) => item.messageId)).toEqual([pctHit]);

    const underRes = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent(`${tag} file_v1`)}`)).json(),
    );
    expect(underRes.items.map((item) => item.messageId)).toEqual([underHit]);

    const slashRes = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent(`${tag} path\\to`)}`)).json(),
    );
    expect(slashRes.items.map((item) => item.messageId)).toEqual([slashHit]);

    // 单独搜 % 不得匹配不含 % 的任意消息
    const onlyPct = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent("%")}`)).json(),
    );
    expect(onlyPct.items.map((item) => item.messageId)).toEqual([pctHit]);
  });

  it("按 seq 倒序确定性排列、遵守默认/指定上限、截断长文摘录且带齐群与发送者信息，且不破坏 /api/messages/:id", async () => {
    const owner = await setupUser();
    const botA = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "小服" })).json());
    const botB = CreateBotResponse.parse(await (await owner.client.post("/api/bots", { name: "小销" })).json());
    const team = CreateGroupResponse.parse(
      await (
        await owner.client.post("/api/groups", { title: "Globex 订单", botIds: [botA.bot.id, botB.bot.id] })
      ).json(),
    );

    // 改名后单聊的 groupName 应取 Bot 现名；同一时间戳靠 seq 倒序稳定排序
    expect((await owner.client.patch(`/api/bots/${botA.bot.id}`, { name: "新小服" })).status).toBe(200);
    const sameTime = new Date("2026-10-14T08:00:00.000Z");
    const batchTag = `Batch-${newId().slice(0, 8)}`;
    const insertedIds: MessageId[] = [];
    for (let i = 1; i <= 25; i += 1) {
      const id = await owner.insert(
        i % 2 === 0 ? team.group.id : botA.group.id,
        i % 3 === 0
          ? {
              kind: "bot",
              botId: botB.bot.id,
              text: `${"前".repeat(150)}${batchTag.toLowerCase()} 第${i}条${"后".repeat(150)}`,
              streaming: false,
            }
          : { kind: "user", text: `${batchTag} 第${i}条` },
        { createdAt: sameTime },
      );
      insertedIds.push(id);
    }

    // 默认返回最新 20 条（case-insensitive 命中）
    const defaultRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(batchTag.toUpperCase())}`);
    expect(defaultRes.status).toBe(200);
    const defaultParsed = MessageSearchResponse.parse(await defaultRes.json());
    expect(defaultParsed.items).toHaveLength(20);
    expect(defaultParsed.items.map((item) => item.messageId)).toEqual(insertedIds.slice(-20).toReversed());

    // 指定 limit=3
    const limitRes = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent(batchTag)}&limit=3`)).json(),
    );
    expect(limitRes.items).toHaveLength(3);
    expect(limitRes.items[0]?.groupKind).toBe("solo");
    expect(limitRes.items[0]?.groupName).toBe("新小服");
    expect(limitRes.items[1]?.groupKind).toBe("team");
    expect(limitRes.items[1]?.groupName).toBe("Globex 订单");
    expect(limitRes.items[1]?.sender).toEqual({ kind: "bot", botId: botB.bot.id, name: "小销" });
    expect(limitRes.items[1]?.snippet.length).toBeLessThanOrEqual(200);
    expect(limitRes.items[1]?.snippet.toLowerCase()).toContain(batchTag.toLowerCase());

    // 组内仍有另一个成员时，已删掉的 Bot 的历史发言仍能搜到且 sender.name 为 null
    const deletedBotMsg = await appendMessage(database.db, team.group.id, {
      kind: "bot",
      botId: BotId.parse(botB.bot.id),
      text: `离队消息 ${batchTag}`,
      streaming: false,
    });
    expect((await owner.client.delete(`/api/bots/${botB.bot.id}`)).status).toBe(204);
    const afterDelete = MessageSearchResponse.parse(
      await (await owner.client.get(`/api/messages/search?q=${encodeURIComponent(`离队消息 ${batchTag}`)}`)).json(),
    );
    expect(afterDelete.items).toHaveLength(1);
    expect(afterDelete.items[0]?.messageId).toBe(deletedBotMsg.id);
    expect(afterDelete.items[0]?.sender).toEqual({ kind: "bot", botId: botB.bot.id, name: null });

    // /api/messages/:id 不被 /api/messages/search 路由顺序破坏
    const singleRes = await owner.client.get(`/api/messages/${deletedBotMsg.id}`);
    expect(singleRes.status).toBe(200);
    expect(MessageResponse.parse(await singleRes.json()).message.id).toBe(deletedBotMsg.id);
  });

  it("牌桌公开消息与仅用户可见的老白建议均可被搜出且可用 around 定位，牌友私密消息不泄露", async () => {
    const owner = await setupUser("牌桌搜查员");
    const tableRes = await owner.client.post("/api/poker/tables", { requestId: newId() });
    expect(tableRes.status).toBe(201);
    const { table } = PokerTableResponse.parse(await tableRes.json());

    const handRes = await owner.client.post(`/api/poker/tables/${table.groupId}/hands`, {});
    expect(handRes.status).toBe(201);

    const advisorKeyword = `牌桌问牌建议-${newId()}`;
    const advisorHintId = await owner.insert(
      table.groupId,
      { kind: "bot", botId: table.host.botId, text: `${advisorKeyword} 建议先过牌观察`, streaming: false },
      { visibleTo: [{ kind: "user" }] },
    );

    const hiddenSecret = `牌友私密底牌-${newId()}`;
    const firstBotSeat = table.seats.find((seat) => seat.kind === "bot" && seat.botId !== null);
    expect(firstBotSeat?.botId).toBeTruthy();
    const botSecretId = await owner.insert(
      table.groupId,
      { kind: "bot", botId: firstBotSeat!.botId!, text: hiddenSecret, streaming: false },
      { visibleTo: [{ kind: "bot", botId: firstBotSeat!.botId! }] },
    );

    const publicRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent("新一手")}`);
    expect(publicRes.status).toBe(200);
    const hits = MessageSearchResponse.parse(await publicRes.json()).items;
    expect(
      hits.some((hit) => hit.groupId === table.groupId && hit.sender.kind === "bot" && hit.sender.name === "老白"),
    ).toBe(true);

    const advisorRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(advisorKeyword)}`);
    expect(advisorRes.status).toBe(200);
    const advisorHits = MessageSearchResponse.parse(await advisorRes.json()).items;
    expect(advisorHits).toHaveLength(1);
    expect(advisorHits[0]).toMatchObject({
      messageId: advisorHintId,
      groupId: table.groupId,
      groupKind: "team",
      sender: { kind: "bot", botId: table.host.botId, name: "老白" },
    });

    const aroundHintRes = await owner.client.get(`/api/groups/${table.groupId}/messages?around=${advisorHintId}`);
    expect(aroundHintRes.status).toBe(200);
    const aroundPayload = (await aroundHintRes.json()) as { messages: Array<{ id: string }> };
    expect(aroundPayload.messages.some((m) => m.id === advisorHintId)).toBe(true);
    expect(aroundPayload.messages.some((m) => m.id === botSecretId)).toBe(false);

    const secretRes = await owner.client.get(`/api/messages/search?q=${encodeURIComponent(hiddenSecret)}`);
    expect(secretRes.status).toBe(200);
    expect(MessageSearchResponse.parse(await secretRes.json()).items).toEqual([]);
    expect((await owner.client.get(`/api/groups/${table.groupId}/messages?around=${botSecretId}`)).status).toBe(404);
  });
});
