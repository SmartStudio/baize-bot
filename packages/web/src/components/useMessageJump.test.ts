import { describe, expect, it } from "vitest";
import { GroupId, Message, MessageId } from "@baize/shared";
import { reduce } from "../state/reducer.js";
import { createClock } from "../state/stamped.js";
import type { Action, ReadyState, SessionId } from "../state/types.js";
import { chatHistoryStatus, reconcileAnchoredMessages, type AnchoredSlice } from "./useMessageJump.js";

const GROUP_ID = GroupId.parse("grp_test_tail");
const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

const makeMessage = (index: number, text = `消息 #${index}`, revision = 0, offsetMs = index * 1000): Message =>
  Message.parse({
    id: MessageId.parse(`msg_${index}`),
    groupId: GROUP_ID,
    body: index % 2 === 0 ? { kind: "bot", botId: "bot_sales", text, streaming: false } : { kind: "user", text },
    createdAt: new Date(BASE_MS + offsetMs).toISOString(),
    revision,
    visibleTo: null,
  });

const makeSlice = (
  messages: Message[],
  options: { readonly hasMore?: boolean; readonly hasNewer?: boolean } = {},
): AnchoredSlice => ({
  sliceId: 1,
  groupId: GROUP_ID,
  messages,
  hasMore: options.hasMore ?? true,
  hasNewer: options.hasNewer ?? false,
  olderStatus: "idle",
  newerStatus: "idle",
});

const readyState = (): ReadyState => {
  const state = reduce({ status: "loading" }, {
    type: "ready",
    session: 1 as SessionId,
    user: { id: "usr_1", email: "a@baize.dev", name: "测试" },
    bots: [],
    groups: [
      {
        group: { id: GROUP_ID, kind: "team", botIds: ["bot_sales"], chiefBotId: null, taskId: "tsk_1" },
        task: { id: "tsk_1", title: "测试群", currentBotId: null },
        lastMessage: null,
        pendingApprovals: 0,
        pendingHandoffs: 0,
        poker: false,
      },
    ],
    tools: [],
    settings: {},
    usage: {},
  } as unknown as Action);
  if (state.status !== "ready") throw new Error("应当进入 ready");
  return state;
};

const apply = (state: ReadyState, action: Action): ReadyState => {
  const next = reduce(state, action);
  if (next.status !== "ready") throw new Error("应当保持 ready");
  return next;
};

const liveWindowIdsOf = (state: ReadyState): readonly MessageId[] | undefined =>
  state.liveMessageWindows[GROUP_ID]?.ids;

describe("reconcileAnchoredMessages", () => {
  it("仍在历史中间页时保持 hasNewer: true，不把实时尾巴硬接上来", () => {
    const slice = makeSlice([makeMessage(10), makeMessage(11)], { hasNewer: true });
    const live = [makeMessage(560), makeMessage(561), makeMessage(562)];

    const result = reconcileAnchoredMessages(slice, live, { oldest: live[0]!.id, hasMore: true });

    expect(result.hasNewer).toBe(true);
    expect(result.caughtUp).toBe(false);
    expect(result.messages.map((m) => m.id)).toEqual(["msg_10", "msg_11"]);
  });

  it("after 追到末尾（hasNewer: false）后与 live 连续接轨：追加刚到达的实时消息、保留全部已拉出的历史，并同步更高 revision", () => {
    const history = Array.from({ length: 12 }, (_, idx) => makeMessage(550 + idx));
    const slice = makeSlice(history, { hasNewer: false });
    const liveWithPush = [
      makeMessage(555),
      makeMessage(560),
      makeMessage(561, "消息 #561（终稿）", 2),
      makeMessage(562, "第 562 条实时到达"),
      makeMessage(563, "第 563 条实时到达"),
    ];

    const result = reconcileAnchoredMessages(slice, liveWithPush, {
      oldest: liveWithPush[0]!.id,
      hasMore: true,
    });

    expect(result.hasNewer).toBe(false);
    expect(result.caughtUp).toBe(true);
    expect(result.messages.map((m) => m.id)).toEqual([
      ...history.map((m) => m.id),
      MessageId.parse("msg_562"),
      MessageId.parse("msg_563"),
    ]);
    expect(result.messages.find((m) => m.id === "msg_561")?.revision).toBe(2);
    expect(result.messages.find((m) => m.id === "msg_561")?.body).toEqual({
      kind: "user",
      text: "消息 #561（终稿）",
    });
  });

  it("真实 reducer 断线重连跳过超过 50 条消息时（loadList 把旧缓存放进 trailing），重新打开 hasNewer 而不跨缺口拼接实时消息", () => {
    const next = createClock();
    const initialMessages = Array.from({ length: 50 }, (_, idx) => makeMessage(512 + idx));
    const afterReconnectPage = Array.from({ length: 50 }, (_, idx) => makeMessage(572 + idx));

    let state = apply(readyState(), {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: initialMessages,
      hasMore: true,
      seq: next(),
    });
    state = apply(state, { type: "push_reconnected", seq: next() });
    state = apply(state, {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: afterReconnectPage,
      hasMore: true,
      seq: next(),
    });
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(622, "断线重连后实时推送 #622"),
      seq: next(),
    });

    const rows = state.messages.rows[GROUP_ID] ?? [];
    // 验证真实 reducer 会把旧缓存 [#512..#561] 放进 trailing（排在 snapshot #572..#621 之后）
    expect(rows.slice(0, 50).map((m) => m.id)).toEqual(afterReconnectPage.map((m) => m.id));
    expect(rows.slice(50, 100).map((m) => m.id)).toEqual(initialMessages.map((m) => m.id));
    expect(rows.at(-1)?.id).toBe(MessageId.parse("msg_622"));

    const historySlice = [makeMessage(500, "锚点 #500"), ...Array.from({ length: 61 }, (_, i) => makeMessage(501 + i))];
    const slice = makeSlice(historySlice, { hasNewer: false });

    const result = reconcileAnchoredMessages(slice, rows, state.messageEdges[GROUP_ID], liveWindowIdsOf(state));

    expect(result.hasNewer).toBe(true);
    expect(result.caughtUp).toBe(false);
    expect(result.messages.map((m) => m.id)).toEqual(historySlice.map((m) => m.id));
  });

  it("真实 reducer 同毫秒 createdAt 下重连跨越超过 50 条缺口时仍准确识别断档并更新切片内旧消息修订", () => {
    const next = createClock();
    const sameMsOffset = 5_000;
    const anchor = makeMessage(100, "同毫秒锚点 v0", 0, sameMsOffset);
    const initialMessages = Array.from({ length: 50 }, (_, idx) => makeMessage(512 + idx));
    const afterReconnectPage = Array.from({ length: 50 }, (_, idx) =>
      makeMessage(572 + idx, `重连页 #${572 + idx}`, 0, sameMsOffset + idx),
    );

    let state = apply(readyState(), {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: initialMessages,
      hasMore: true,
      seq: next(),
    });
    state = apply(state, { type: "push_reconnected", seq: next() });
    state = apply(state, {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: afterReconnectPage,
      hasMore: true,
      seq: next(),
    });
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(100, "同毫秒锚点 v1", 1, sameMsOffset),
      seq: next(),
    });
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(622, "新到达 #622", 0, sameMsOffset + 200),
      seq: next(),
    });

    const historySlice = [anchor, ...Array.from({ length: 12 }, (_, idx) => makeMessage(550 + idx))];
    const slice = makeSlice(historySlice, { hasNewer: false });
    const rows = state.messages.rows[GROUP_ID] ?? [];

    const result = reconcileAnchoredMessages(slice, rows, state.messageEdges[GROUP_ID], liveWindowIdsOf(state));

    expect(result.hasNewer).toBe(true);
    expect(result.caughtUp).toBe(false);
    expect(result.messages[0]?.revision).toBe(1);
    expect(result.messages[0]?.body).toEqual({
      kind: "bot",
      botId: "bot_sales",
      text: "同毫秒锚点 v1",
      streaming: false,
    });
    expect(result.messages.map((m) => m.id)).toEqual(historySlice.map((m) => m.id));
  });

  it("重连后 messages_set 仍在途时收到实时推送，不提前跨未知缺口拼接；回包后再按是否连续决定接续或重开 hasNewer", () => {
    const next = createClock();
    const initialMessages = Array.from({ length: 50 }, (_, idx) => makeMessage(512 + idx));
    const historySlice = [makeMessage(500), ...Array.from({ length: 61 }, (_, i) => makeMessage(501 + i))];
    const slice = makeSlice(historySlice, { hasNewer: false });

    let reconnecting = apply(readyState(), {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: initialMessages,
      hasMore: true,
      seq: next(),
    });
    reconnecting = apply(reconnecting, { type: "push_reconnected", seq: next() });

    const reloadSeq = next();
    reconnecting = apply(reconnecting, {
      type: "message_upserted",
      message: makeMessage(622, "重连期间先到的推送"),
      seq: next(),
    });

    const inFlight = reconcileAnchoredMessages(
      slice,
      reconnecting.messages.rows[GROUP_ID] ?? [],
      reconnecting.messageEdges[GROUP_ID],
      liveWindowIdsOf(reconnecting),
    );
    expect(inFlight.messages.map((m) => m.id)).not.toContain(MessageId.parse("msg_622"));

    // 分支 A：补拉回包与本地有 >50 条缺口
    const gappedPage = Array.from({ length: 50 }, (_, idx) => makeMessage(572 + idx));
    const afterGapped = apply(reconnecting, {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: gappedPage,
      hasMore: true,
      seq: reloadSeq,
    });
    const gappedResult = reconcileAnchoredMessages(
      slice,
      afterGapped.messages.rows[GROUP_ID] ?? [],
      afterGapped.messageEdges[GROUP_ID],
      liveWindowIdsOf(afterGapped),
    );
    expect(gappedResult.hasNewer).toBe(true);
    expect(gappedResult.caughtUp).toBe(false);
    expect(gappedResult.messages.map((m) => m.id)).toEqual(historySlice.map((m) => m.id));

    // 分支 B：补拉回包与本地连续无缺口（如小规模漏消息 #562..#566 + 途中先到的 #622）
    const joinedPage = Array.from({ length: 50 }, (_, idx) => makeMessage(517 + idx));
    const afterJoined = apply(reconnecting, {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: joinedPage,
      hasMore: true,
      seq: reloadSeq,
    });
    const joinedResult = reconcileAnchoredMessages(
      slice,
      afterJoined.messages.rows[GROUP_ID] ?? [],
      afterJoined.messageEdges[GROUP_ID],
      liveWindowIdsOf(afterJoined),
    );
    expect(joinedResult.hasNewer).toBe(false);
    expect(joinedResult.caughtUp).toBe(true);
    expect(joinedResult.messages.map((m) => m.id)).toEqual([
      ...historySlice.map((m) => m.id),
      MessageId.parse("msg_562"),
      MessageId.parse("msg_563"),
      MessageId.parse("msg_564"),
      MessageId.parse("msg_565"),
      MessageId.parse("msg_566"),
      MessageId.parse("msg_622"),
    ]);
  });

  it("已追平末尾收到实时 #562 后，切片内较早消息触发更高 revision upsert（writeList 挂到数组末尾）不丢实时 #562 与 #563", () => {
    const next = createClock();
    const initialMessages = Array.from({ length: 50 }, (_, idx) => makeMessage(512 + idx));
    const anchorRev0 = makeMessage(100, "较早锚点 v0", 0);
    const historySlice = [anchorRev0, ...Array.from({ length: 61 }, (_, i) => makeMessage(501 + i))];
    const slice = makeSlice(historySlice, { hasNewer: false });

    let state = apply(readyState(), {
      type: "messages_set",
      groupId: GROUP_ID,
      messages: initialMessages,
      hasMore: true,
      seq: next(),
    });
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(562, "实时消息 #562"),
      seq: next(),
    });
    // 对不在最近 50 条窗口内的旧消息推送更高 revision 更新；writeList 会把它追加到 rows 末尾
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(100, "较早锚点 v1", 1),
      seq: next(),
    });
    state = apply(state, {
      type: "message_upserted",
      message: makeMessage(563, "实时消息 #563"),
      seq: next(),
    });

    const rows = state.messages.rows[GROUP_ID] ?? [];
    const anchorRowPos = rows.findIndex((m) => m.id === MessageId.parse("msg_100"));
    const live562Pos = rows.findIndex((m) => m.id === MessageId.parse("msg_562"));
    expect(anchorRowPos).toBeGreaterThan(live562Pos);

    const result = reconcileAnchoredMessages(slice, rows, state.messageEdges[GROUP_ID], liveWindowIdsOf(state));

    expect(result.hasNewer).toBe(false);
    expect(result.caughtUp).toBe(true);
    expect(result.messages[0]?.revision).toBe(1);
    expect(result.messages[0]?.body).toEqual({
      kind: "bot",
      botId: "bot_sales",
      text: "较早锚点 v1",
      streaming: false,
    });
    expect(result.messages.map((m) => m.id)).toEqual([
      ...historySlice.map((m) => m.id),
      MessageId.parse("msg_562"),
      MessageId.parse("msg_563"),
    ]);
  });
});

describe("chatHistoryStatus", () => {
  it("重连后未重拉完成时即使 loads 还是 idle 也视作 loading，failed 保持 failed", () => {
    expect(chatHistoryStatus(false, undefined)).toBe("loading");
    expect(chatHistoryStatus(false, "idle")).toBe("loading");
    expect(chatHistoryStatus(false, "loading")).toBe("loading");
    expect(chatHistoryStatus(false, "failed")).toBe("failed");
    expect(chatHistoryStatus(true, undefined)).toBe("idle");
    expect(chatHistoryStatus(true, "idle")).toBe("idle");
    expect(chatHistoryStatus(true, "loading")).toBe("loading");
  });
});
