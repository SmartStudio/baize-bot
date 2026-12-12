import { describe, expect, it } from "vitest";
import { Approval, ApprovalId, BotId, GroupId, Message, MessageId, RunId } from "@baize/shared";
import { reduce } from "./reducer.js";
import { createClock } from "./stamped.js";
import type { Action, AppState, ReadyState, SessionId } from "./types.js";
import { hasActiveTurn } from "../components/ChatPanel.js";

const GROUP_A = GroupId.parse("grp_stop_a");
const GROUP_B = GroupId.parse("grp_stop_b");
const BOT_ID = BotId.parse("bot_stop_1");
const BOT_OTHER = BotId.parse("bot_stop_2");

const readyAction = (session: number): Action =>
  ({
    type: "ready",
    session: session as SessionId,
    user: { id: "usr_1", email: "u@baize.dev", name: "陈默" },
    bots: [],
    groups: [],
    tools: [],
    settings: {},
    usage: {},
  }) as unknown as Action;

const asReady = (state: AppState): ReadyState => {
  if (state.status !== "ready") throw new Error("应当已就绪");
  return state;
};

describe("group stop state & active turn detection", () => {
  it("tracks stoppingGroups across start, finish, and group_archived independently per group", () => {
    const next = createClock();
    let state = asReady(reduce({ status: "loading" }, readyAction(1)));
    expect(state.stoppingGroups).toEqual({});

    state = asReady(reduce(state, { type: "group_stop_started", groupId: GROUP_A }));
    state = asReady(reduce(state, { type: "group_stop_started", groupId: GROUP_B }));
    expect(state.stoppingGroups).toEqual({ [GROUP_A]: true, [GROUP_B]: true });

    state = asReady(reduce(state, { type: "group_stop_finished", groupId: GROUP_A }));
    expect(state.stoppingGroups).toEqual({ [GROUP_B]: true });

    state = asReady(reduce(state, { type: "group_archived", groupId: GROUP_B, seq: next() }));
    expect(state.stoppingGroups).toEqual({});
  });

  it("detects active turns from group_turn, streaming bot text, running tool calls, and pending approvals in the target group", () => {
    const doneBotMsg = Message.parse({
      id: MessageId.parse("msg_bot_done"),
      groupId: GROUP_A,
      body: { kind: "bot", botId: BOT_ID, text: "完成了", streaming: false },
      createdAt: "2026-10-01T00:00:00.000Z",
      revision: 1,
      visibleTo: null,
    });
    const streamingBotMsg = Message.parse({
      id: MessageId.parse("msg_bot_stream"),
      groupId: GROUP_A,
      body: { kind: "bot", botId: BOT_ID, text: "还在写", streaming: true },
      createdAt: "2026-10-01T00:00:01.000Z",
      revision: 0,
      visibleTo: null,
    });
    const runningToolMsg = Message.parse({
      id: MessageId.parse("msg_tool_running"),
      groupId: GROUP_A,
      body: {
        kind: "tool_call",
        runId: RunId.parse("run_1"),
        botId: BOT_ID,
        tool: "erp.query",
        view: { kind: "mcp", server: "ERP", tool: "query", params: [] },
        status: "running",
        durationMs: null,
      },
      createdAt: "2026-10-01T00:00:02.000Z",
      revision: 0,
      visibleTo: null,
    });
    const otherGroupPending = Approval.parse({
      id: ApprovalId.parse("apr_other"),
      groupId: GROUP_B,
      botId: BOT_OTHER,
      runId: RunId.parse("run_b"),
      action: "message_person",
      target: null,
      view: { kind: "mcp", server: "邮箱", tool: "send_email", params: [] },
      status: "pending",
      grantId: null,
      deadlineAt: null,
      decidedAt: null,
    });
    const sameGroupPending = Approval.parse({
      ...otherGroupPending,
      id: ApprovalId.parse("apr_same"),
      groupId: GROUP_A,
      botId: BOT_ID,
    });
    const sameGroupExpired = { ...sameGroupPending, status: "expired" as const };

    expect(
      hasActiveTurn(GROUP_A, undefined, [doneBotMsg], { [otherGroupPending.id]: otherGroupPending }),
      "idle with only another group's pending approval",
    ).toBe(false);
    expect(
      hasActiveTurn(
        GROUP_A,
        { type: "group_turn", groupId: GROUP_A, epoch: 1, current: null, next: [] },
        [doneBotMsg],
        {},
      ),
    ).toBe(false);
    expect(
      hasActiveTurn(
        GROUP_A,
        { type: "group_turn", groupId: GROUP_A, epoch: 1, current: BOT_ID, next: [] },
        [doneBotMsg],
        {},
      ),
    ).toBe(true);
    expect(
      hasActiveTurn(
        GROUP_A,
        { type: "group_turn", groupId: GROUP_A, epoch: 1, current: null, next: [BOT_ID] },
        [doneBotMsg],
        {},
      ),
    ).toBe(true);
    expect(hasActiveTurn(GROUP_A, undefined, [streamingBotMsg], {})).toBe(true);
    expect(hasActiveTurn(GROUP_A, undefined, [runningToolMsg], {})).toBe(true);
    expect(hasActiveTurn(GROUP_A, undefined, [doneBotMsg], { [sameGroupPending.id]: sameGroupPending })).toBe(true);
    expect(hasActiveTurn(GROUP_A, undefined, [doneBotMsg], { [sameGroupExpired.id]: sameGroupExpired })).toBe(false);
  });
});
