import { describe, expect, it } from "vitest";
import { GroupId, Message, MessageId } from "@baize/shared";
import { reconcileAnchoredMessages, type AnchoredSlice } from "./useMessageJump.js";

const GROUP_ID = GroupId.parse("grp_test_tail");

const makeMessage = (index: number, text = `消息 #${index}`, revision = 0): Message =>
  Message.parse({
    id: MessageId.parse(`msg_${index}`),
    groupId: GROUP_ID,
    body: { kind: "user", text },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(index / 60), index % 60)).toISOString(),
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

  it("发生重连重置导致 edge.oldest 之后的实时窗与历史窗失去重合时，重新打开 hasNewer 以免跨缺口漏消息", () => {
    const slice = makeSlice([makeMessage(100), makeMessage(101)], { hasNewer: false });
    const liveAfterReconnect = [makeMessage(101), makeMessage(200), makeMessage(201)];

    // 注意：live[0] 虽然碰巧有 msg_101 的历史缓存，但重连后 edge.oldest 指向断线后的新头 msg_200，所以从 edge.oldest 往后没有任何重合
    const result = reconcileAnchoredMessages(slice, liveAfterReconnect, {
      oldest: MessageId.parse("msg_200"),
      hasMore: true,
    });

    expect(result.hasNewer).toBe(true);
    expect(result.caughtUp).toBe(false);
    expect(result.messages.map((m) => m.id)).toEqual(["msg_100", "msg_101"]);
  });
});
