import { createHash } from "node:crypto";
import {
  MESSAGE_SEARCH_DEFAULT_LIMIT,
  MESSAGE_SEARCH_MAX_LIMIT,
  MessageId,
  MessageSearchHit,
  BotId,
  buildSearchSnippet,
  escapeLikePattern,
  type BotRole,
  type GroupId,
  type Message,
  type MessageBody,
  type MessageSearchSender,
  type RunId,
  type UserId,
  type Viewer,
} from "@baize/shared";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { bots, groupMembers, groups, messages, runs, tasks } from "../db/schema.js";
import { newId } from "../ids.js";
import { TABLE_ROLES, groupIsLive } from "./live-groups.js";
import { toMessage } from "./rows.js";

export const DEFAULT_MESSAGE_LIMIT = 50;
export const MAX_MESSAGE_LIMIT = 200;

export type MessagePage = { readonly messages: Message[]; readonly hasMore: boolean; readonly hasNewer?: boolean };

/** `db.transaction` 回调里那个句柄。写一条消息在事务内外是同一件事，收哪个由调用方定。 */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function messageVisibleTo(viewer: Viewer) {
  return sql`(${messages.visibleTo} is null or ${messages.visibleTo} @> ${JSON.stringify([viewer])}::jsonb)`;
}

/** 群按归属人过滤。别人的群在这里查不到，路由层因此返回 404 而不是 403。 */
export async function findGroupId(db: Db, ownerId: UserId, groupId: GroupId): Promise<string | null> {
  const [row] = await db
    .select({ id: groups.id })
    .from(groups)
    .where(and(eq(groups.id, groupId), eq(groups.ownerId, ownerId), isNull(groups.archivedAt)))
    .limit(1);
  return row?.id ?? null;
}

export type ListMessagesResult =
  { readonly kind: "ok"; readonly page: MessagePage } | { readonly kind: "unknown_cursor" };

export async function listMessages(
  db: Db,
  groupId: string,
  viewer: Viewer,
  options: {
    readonly before?: MessageId | undefined;
    readonly after?: MessageId | undefined;
    readonly around?: MessageId | undefined;
    readonly limit?: number | undefined;
  },
): Promise<ListMessagesResult> {
  const limit = Math.min(options.limit ?? DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT);

  async function cursorSeqOf(cursorId: MessageId): Promise<number | null> {
    const [cursor] = await db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(eq(messages.id, cursorId), eq(messages.groupId, groupId), messageVisibleTo(viewer)))
      .limit(1);
    return cursor?.seq ?? null;
  }

  if (options.around !== undefined) {
    const cursorSeq = await cursorSeqOf(options.around);
    if (cursorSeq === null) return { kind: "unknown_cursor" };
    const olderLimit = Math.max(1, Math.ceil(limit / 2));
    const olderRows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.groupId, groupId), lte(messages.seq, cursorSeq), messageVisibleTo(viewer)))
      .orderBy(desc(messages.seq))
      .limit(olderLimit + 1);
    const hasMore = olderRows.length > olderLimit;
    const olderSlice = olderRows.slice(0, olderLimit).toReversed();

    const newerLimit = Math.max(0, limit - olderSlice.length);
    const newerRows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.groupId, groupId), gt(messages.seq, cursorSeq), messageVisibleTo(viewer)))
      .orderBy(asc(messages.seq))
      .limit(newerLimit + 1);
    const hasNewer = newerRows.length > newerLimit;
    const newerSlice = newerRows.slice(0, newerLimit);

    return {
      kind: "ok",
      page: {
        messages: [...olderSlice, ...newerSlice].map(toMessage),
        hasMore,
        hasNewer,
      },
    };
  }

  if (options.after !== undefined) {
    const cursorSeq = await cursorSeqOf(options.after);
    if (cursorSeq === null) return { kind: "unknown_cursor" };
    const rows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.groupId, groupId), gt(messages.seq, cursorSeq), messageVisibleTo(viewer)))
      .orderBy(asc(messages.seq))
      .limit(limit + 1);
    const hasNewer = rows.length > limit;
    return {
      kind: "ok",
      page: {
        messages: rows.slice(0, limit).map(toMessage),
        hasMore: true,
        hasNewer,
      },
    };
  }

  let beforeSeq: number | null = null;
  if (options.before !== undefined) {
    beforeSeq = await cursorSeqOf(options.before);
    if (beforeSeq === null) return { kind: "unknown_cursor" };
  }

  const where =
    beforeSeq === null
      ? eq(messages.groupId, groupId)
      : and(eq(messages.groupId, groupId), lt(messages.seq, beforeSeq));
  // 多取一条判断还有没有更早的，然后倒回时间正序。
  const rows = await db
    .select()
    .from(messages)
    .where(and(where, messageVisibleTo(viewer)))
    .orderBy(desc(messages.seq))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).toReversed().map(toMessage);
  return { kind: "ok", page: { messages: page, hasMore } };
}

/** 按归属人取一条消息，可见范围和按群 id 访问的接口一致：别人的群、空群里的都查不到。 */
export async function findOwnedMessage(
  db: Db,
  ownerId: UserId,
  messageId: MessageId,
  viewer: Viewer,
): Promise<Message | null> {
  const [found] = await db
    .select({ row: messages })
    .from(messages)
    .innerJoin(groups, eq(groups.id, messages.groupId))
    .where(and(eq(messages.id, messageId), eq(groups.ownerId, ownerId), groupIsLive(db), messageVisibleTo(viewer)))
    .limit(1);
  return found === undefined ? null : toMessage(found.row);
}

/** visibleTo 不给就是全群可见。 */
export async function appendMessage(
  db: Db | Tx,
  groupId: string,
  body: MessageBody,
  visibleTo: Message["visibleTo"] = null,
  createdAt: Date | SQL = new Date(),
): Promise<Message> {
  const [row] = await db.insert(messages).values({ id: newId(), groupId, body, createdAt, visibleTo }).returning();
  if (row === undefined) throw new Error("写消息没有返回行");
  return toMessage(row);
}

/**
 * 派活失败时往群里留提示用。群可能刚随 Bot 或账号级联删掉、或刚被解散，先查后写在两个事务里拦不住中间的删除，
 * 所以在同一个事务里先对群行拿 SHARE：删除和解散等这条写完，或者先提交、这里查不到行就回 null，一个字都不写。
 */
export async function appendMessageIfGroupAlive(db: Db, groupId: string, body: MessageBody): Promise<Message | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: groups.id })
      .from(groups)
      .where(and(eq(groups.id, groupId), isNull(groups.archivedAt)))
      .for("share");
    return row === undefined ? null : appendMessage(tx, groupId, body);
  });
}

/** 改消息的每条 UPDATE 都把它放进 set：在同一句里加一，并发的两次改写拿到的号不会相同。 */
export const nextRevision = () => sql<number>`${messages.revision} + 1`;

/** 消息已经不在（随群级联删掉）回 null。 */
export async function messageSeq(db: Db, messageId: MessageId, viewer: Viewer): Promise<number | null> {
  const [row] = await db
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(eq(messages.id, messageId), messageVisibleTo(viewer)))
    .limit(1);
  return row?.seq ?? null;
}

/** 正文里那支 `skill_offer`。落卡和点存两处都只认这一支，别的 kind 编译期就进不来。 */
export type SkillOfferBody = Extract<MessageBody, { kind: "skill_offer" }>;

type SkillSource = NonNullable<(typeof messages.$inferSelect)["skillOfferSource"]>;

/**
 * 落一条 skill_offer 卡。来源不走正文走单独一列，所以这一条不能借 `appendMessage`：
 * 那个函数只收 `MessageBody`，多一个恒为 undefined 的参数会让别的十几个调用点一起背上这个字段。
 */
export async function appendSkillOffer(
  db: Db | Tx,
  groupId: string,
  body: SkillOfferBody,
  source: SkillSource,
): Promise<Message> {
  const [row] = await db
    .insert(messages)
    .values({ id: newId(), groupId, body, skillOfferSource: source, createdAt: new Date() })
    .returning();
  if (row === undefined) throw new Error("写 skill_offer 卡没有返回行");
  return toMessage(row);
}

export type BotText = {
  readonly messageId: MessageId;
  readonly groupId: string;
  readonly botId: BotId;
  /** 只在第一段建壳时写；后面的段落接在同一行上，可见范围不变。 */
  readonly visibleTo: Message["visibleTo"];
};

export type BotTextResult =
  | { readonly kind: "appended"; readonly created: Message | null; readonly message: Message }
  | { readonly kind: "taken" };

/**
 * 一段 bot_text 落库。第一段先用报文给的编号建一条空壳，created 就是它，调用方先推它，客户端才有一条可以往上追加的消息。
 * 同一个编号重复到达时靠主键冲突不再插入；编号由电脑那头给，撞上的可能是别的群里那条，接正文那条 UPDATE 按群过滤，对不上回 taken。
 * 累加在一条 UPDATE 里做完，不用在内存里攒正文，进程重启也不会把已落库的正文冲掉。
 * 限定 kind = 'bot'：正文没有 text 的（比如 tool_call）做 jsonb_set 会写出 NULL 正文，整行就废了。
 */
export async function appendBotText(db: Db | Tx, text: BotText, delta: string, done: boolean): Promise<BotTextResult> {
  const shell: MessageBody = { kind: "bot", botId: text.botId, text: "", streaming: true };
  const [inserted] = await db
    .insert(messages)
    .values({
      id: text.messageId,
      groupId: text.groupId,
      body: shell,
      createdAt: new Date(),
      visibleTo: text.visibleTo,
    })
    .onConflictDoNothing({ target: messages.id })
    .returning();
  const [row] = await db
    .update(messages)
    .set({
      body: sql`jsonb_set(
        jsonb_set(${messages.body}, '{text}', to_jsonb((${messages.body} ->> 'text') || ${delta}::text)),
        '{streaming}',
        ${done ? sql`'false'::jsonb` : sql`'true'::jsonb`}
      )`,
      revision: nextRevision(),
    })
    .where(
      and(
        eq(messages.id, text.messageId),
        eq(messages.groupId, text.groupId),
        sql`${messages.body} ->> 'kind' = 'bot'`,
      ),
    )
    .returning();
  if (row === undefined) return { kind: "taken" };
  return { kind: "appended", created: inserted === undefined ? null : toMessage(inserted), message: toMessage(row) };
}

/** 定稿整段覆盖已收下的片段，片段缺失或重发都不影响最终文字。 */
export async function finalizeBotText(
  db: Db | Tx,
  text: BotText,
  fullText: string,
): Promise<BotTextResult & { readonly delta: string; readonly replace: boolean }> {
  const shell: MessageBody = { kind: "bot", botId: text.botId, text: "", streaming: true };
  const [inserted] = await db
    .insert(messages)
    .values({
      id: text.messageId,
      groupId: text.groupId,
      body: shell,
      visibleTo: text.visibleTo,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: messages.id })
    .returning();
  const viewer: Viewer = { kind: "user" };
  const [previous] = await db
    .select({ body: messages.body })
    .from(messages)
    .where(and(eq(messages.id, text.messageId), eq(messages.groupId, text.groupId), messageVisibleTo(viewer)))
    .for("update");
  const priorText = previous?.body.kind === "bot" ? previous.body.text : "";
  const body: MessageBody = { kind: "bot", botId: text.botId, text: fullText, streaming: false };
  const [row] = await db
    .update(messages)
    .set({ body, revision: nextRevision() })
    .where(
      and(
        eq(messages.id, text.messageId),
        eq(messages.groupId, text.groupId),
        sql`${messages.body} ->> 'kind' = 'bot'`,
        sql`${messages.body} ->> 'botId' = ${text.botId}`,
      ),
    )
    .returning();
  if (row === undefined) return { kind: "taken", delta: "", replace: false };
  return {
    kind: "appended",
    message: toMessage(row),
    created: inserted === undefined ? null : toMessage(inserted),
    delta: fullText.startsWith(priorText) ? fullText.slice(priorText.length) : "",
    replace: !fullText.startsWith(priorText),
  };
}

/** callId 在重连后仍指向同一行，晚到的工具结果不会另起第二张卡。 */
export async function upsertToolCall(
  db: Db | Tx,
  groupId: GroupId,
  runId: RunId,
  callId: string,
  body: Extract<MessageBody, { kind: "tool_call" }>,
): Promise<Message | null> {
  const messageId = MessageId.parse(
    createHash("sha256")
      .update(JSON.stringify([runId, callId]))
      .digest("hex"),
  );
  const [row] = await db
    .insert(messages)
    .values({ id: messageId, groupId, body, createdAt: new Date() })
    .onConflictDoUpdate({
      target: messages.id,
      set: { body, revision: nextRevision() },
      setWhere: sql`${messages.groupId} = ${groupId} AND ${messages.body}->>'kind' = 'tool_call' AND ${messages.body}->>'runId' = ${runId}`,
    })
    .returning();
  return row === undefined ? null : toMessage(row);
}

/**
 * run 收尾时把这个 Bot 在这个群里还在流的文字收成定稿。文字行上没有 runId，只能按 Bot 和群找。
 * 同一个 Bot 在同一个群里可能还有别的 run 开着：本机掉线后派到远程电脑的，或另一台控制面上的。
 * 那时按 Bot 找会把它还在长的文字一起收掉，所以只要还有别的 run 开着就整条跳过，留给最后一条结束的 run 收。
 * 那条 run 收尾时按 Bot 找，会把这里留下的一并收掉。重复收尾不会再次命中。
 * 调用方的事务先拿 (群, Bot) 的收尾锁（lockSettlement），同 Bot 同群的另一条收尾和新 run 都排在它后面，
 * 这里的「没有别的 open run」在提交前不会被推翻。
 * 「收它没错」依赖一条文字只属于一个 run：正常运行器每个文字块生成新的 messageId，成立；
 * 控制面不校验 messageId 是否被另一条 run 复用过，复用时那条文字可能被提前收掉。
 */
export async function settleStreamingText(
  db: Db | Tx,
  groupId: GroupId,
  botId: BotId,
  runId: RunId,
): Promise<Message[]> {
  const otherOpenRun = db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.botId, botId), eq(runs.groupId, groupId), ne(runs.id, runId), isNull(runs.endedAt)));
  const rows = await db
    .update(messages)
    .set({ body: sql`jsonb_set(${messages.body}, '{streaming}', 'false'::jsonb)`, revision: nextRevision() })
    .where(
      and(
        eq(messages.groupId, groupId),
        sql`${messages.body} ->> 'kind' = 'bot'`,
        sql`${messages.body} ->> 'botId' = ${botId}`,
        sql`${messages.body} ->> 'streaming' = 'true'`,
        notExists(otherOpenRun),
      ),
    )
    .returning();
  return rows.map(toMessage);
}

export async function replaceMessageBody(
  db: Db | Tx,
  messageId: MessageId,
  groupId: string,
  body: MessageBody,
): Promise<Message | null> {
  const [row] = await db
    .update(messages)
    .set({ body, revision: nextRevision() })
    .where(and(eq(messages.id, messageId), eq(messages.groupId, groupId)))
    .returning();
  return row === undefined ? null : toMessage(row);
}

/** run 收尾后不再可能有工具结果，只改仍在 running 的工具行，重复收尾不会再次命中。 */
export async function failRunningToolCalls(db: Db | Tx, groupId: GroupId, runId: RunId): Promise<Message[]> {
  const rows = await db
    .update(messages)
    .set({ body: sql`jsonb_set(${messages.body}, '{status}', '"failed"'::jsonb)`, revision: nextRevision() })
    .where(
      and(
        eq(messages.groupId, groupId),
        sql`${messages.body} ->> 'kind' = 'tool_call'`,
        sql`${messages.body} ->> 'runId' = ${runId}`,
        sql`${messages.body} ->> 'status' = 'running'`,
      ),
    )
    .returning();
  return rows.map(toMessage);
}

/** 每个群的最近一条消息。侧栏和群列表都要它，一次查询查完所有群。 */
export async function latestMessagePerGroup(
  db: Db,
  groupIds: readonly string[],
  viewer: Viewer,
): Promise<Map<string, Message>> {
  const latest = db
    .select({ groupId: messages.groupId, maxSeq: max(messages.seq).as("max_seq") })
    .from(messages)
    .where(and(inArray(messages.groupId, [...groupIds]), messageVisibleTo(viewer)))
    .groupBy(messages.groupId)
    .as("latest");
  const rows = await db
    .select({ message: messages })
    .from(messages)
    .innerJoin(latest, and(eq(messages.groupId, latest.groupId), eq(messages.seq, latest.maxSeq)));
  return new Map(rows.map((r) => [r.message.groupId, toMessage(r.message)]));
}

export type GroupBot = {
  readonly id: BotId;
  readonly role: BotRole;
  readonly name: string;
  readonly tags: string[];
  readonly description: string;
};

/** 群成员按展示顺序。派活、路由、上下文署名都用这一份。 */
export async function listGroupBots(db: Db, groupId: string): Promise<GroupBot[]> {
  const rows = await db
    .select({ id: bots.id, role: bots.role, name: bots.name, tags: bots.tags, description: bots.description })
    .from(groupMembers)
    .innerJoin(bots, eq(bots.id, groupMembers.botId))
    .where(eq(groupMembers.groupId, groupId))
    .orderBy(asc(groupMembers.position));
  return rows.map((row) => ({ ...row, id: BotId.parse(row.id) }));
}

/**
 * 在归属人活着的群里按查看者可见范围全文搜索可读消息正文（user / bot / system）。
 * 已解散群、成员删光的空群、牌桌预置角色单聊和 visibleTo 不含 viewer 的消息都不会返回。
 */
export async function searchMessages(
  db: Db,
  ownerId: UserId,
  viewer: Viewer,
  query: string,
  limit = MESSAGE_SEARCH_DEFAULT_LIMIT,
): Promise<MessageSearchHit[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const boundedLimit = Math.min(Math.max(1, Math.floor(limit)), MESSAGE_SEARCH_MAX_LIMIT);
  const pattern = `%${escapeLikePattern(trimmed)}%`;
  const soloBot = alias(bots, "solo_bot");
  const senderBot = alias(bots, "sender_bot");

  const rows = await db
    .select({
      message: messages,
      soloBotId: groups.soloBotId,
      taskTitle: tasks.title,
      soloBotName: soloBot.name,
      senderBotName: senderBot.name,
    })
    .from(messages)
    .innerJoin(groups, eq(groups.id, messages.groupId))
    .innerJoin(tasks, eq(tasks.groupId, groups.id))
    .leftJoin(soloBot, eq(soloBot.id, groups.soloBotId))
    .leftJoin(senderBot, sql`${senderBot.id} = ${messages.body} ->> 'botId' AND ${messages.body} ->> 'kind' = 'bot'`)
    .where(
      and(
        eq(groups.ownerId, ownerId),
        groupIsLive(db),
        or(isNull(groups.soloBotId), notInArray(soloBot.role, [...TABLE_ROLES])),
        messageVisibleTo(viewer),
        sql`${messages.body} ->> 'kind' IN ('user', 'bot', 'system')`,
        sql`(${messages.body} ->> 'text') ILIKE ${pattern} ESCAPE '\\'`,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(boundedLimit);

  return rows.map((row) => {
    const message = toMessage(row.message);
    const body = message.body;
    if (body.kind !== "user" && body.kind !== "bot" && body.kind !== "system") {
      throw new Error(`未预期的搜索消息类型：${body.kind}`);
    }
    const sender: MessageSearchSender =
      body.kind === "user"
        ? { kind: "user" }
        : body.kind === "system"
          ? { kind: "system" }
          : { kind: "bot", botId: body.botId, name: row.senderBotName };
    const groupKind = row.soloBotId === null ? "team" : "solo";
    const groupName = row.soloBotId === null ? row.taskTitle : (row.soloBotName ?? row.taskTitle);
    return MessageSearchHit.parse({
      messageId: message.id,
      seq: row.message.seq,
      groupId: message.groupId,
      groupKind,
      groupName,
      sender,
      snippet: buildSearchSnippet(body.text, trimmed),
      createdAt: message.createdAt,
    });
  });
}
