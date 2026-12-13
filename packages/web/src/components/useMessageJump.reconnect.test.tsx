// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupId, Message, MessageId } from "@baize/shared";
import type { LoadStatus, MessageEdge } from "../state/types.js";
import { chatHistoryStatus, useMessageJump, type JumpNotice } from "./useMessageJump.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GROUP_ID = GroupId.parse("grp_buy");
const msg = (id: string, text: string, n: number): Message =>
  Message.parse({
    id: MessageId.parse(id),
    groupId: GROUP_ID,
    body: { kind: "user", text },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    revision: 0,
    visibleTo: null,
  });

type Snapshot = {
  readonly notice: JumpNotice | null;
  readonly pendingId: MessageId | null;
  readonly displayedIds: readonly MessageId[];
};

const Harness = ({
  liveMessages,
  loaded,
  loadStatus,
  edge,
  onSnapshot,
}: {
  liveMessages: readonly Message[];
  loaded: boolean;
  loadStatus: LoadStatus | undefined;
  edge: MessageEdge | undefined;
  onSnapshot: (snap: Snapshot) => void;
}) => {
  const { activeNotice, activePending, displayedMessages } = useMessageJump({
    groupId: GROUP_ID,
    liveMessages,
    history: chatHistoryStatus(loaded, loadStatus),
    edge,
    onRetryHistory: vi.fn(),
    onLoadWindow: vi.fn(async () => undefined),
  });
  useEffect(() => {
    onSnapshot({
      notice: activeNotice,
      pendingId: activePending?.messageId ?? null,
      displayedIds: displayedMessages.map((m) => m.id),
    });
  });
  return null;
};

describe("useMessageJump 小群重连跳转状态", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("edge.hasMore 为 false 且重连尚未完成补拉时（loads 仍为 idle），跳往未缓存的新消息不误报 missing，回包后正常待定位", () => {
    const old1 = msg("msg_old_1", "旧消息 1", 1);
    const old2 = msg("msg_old_2", "旧消息 2", 2);
    const newer = msg("msg_small_new", "小群断线新消息_SMALL_RECONNECT", 3);
    const snapshots: Snapshot[] = [];

    act(() => {
      root.render(
        <MemoryRouter initialEntries={[{ pathname: `/g/${GROUP_ID}`, state: { jumpToMessageId: newer.id } }]}>
          <Harness
            liveMessages={[old1, old2]}
            loaded={false}
            loadStatus="idle"
            edge={{ oldest: old1.id, hasMore: false }}
            onSnapshot={(s) => snapshots.push(s)}
          />
        </MemoryRouter>,
      );
    });

    expect(snapshots.at(-1)).toEqual({
      notice: null,
      pendingId: newer.id,
      displayedIds: [old1.id, old2.id],
    });

    act(() => {
      root.render(
        <MemoryRouter initialEntries={[{ pathname: `/g/${GROUP_ID}` }]}>
          <Harness
            liveMessages={[old1, old2, newer]}
            loaded={true}
            loadStatus="idle"
            edge={{ oldest: old1.id, hasMore: false }}
            onSnapshot={(s) => snapshots.push(s)}
          />
        </MemoryRouter>,
      );
    });

    expect(snapshots.every((s) => s.notice === null)).toBe(true);
    expect(snapshots.at(-1)).toEqual({
      notice: null,
      pendingId: newer.id,
      displayedIds: [old1.id, old2.id, newer.id],
    });
  });

  it("小群已经完成本轮拉取（loaded 为 true）且 edge.hasMore 为 false 仍不含目标消息时，明确报 missing", () => {
    const old1 = msg("msg_old_1", "旧消息 1", 1);
    const goneId = MessageId.parse("msg_deleted");
    const snapshots: Snapshot[] = [];

    act(() => {
      root.render(
        <MemoryRouter initialEntries={[{ pathname: `/g/${GROUP_ID}`, state: { jumpToMessageId: goneId } }]}>
          <Harness
            liveMessages={[old1]}
            loaded={true}
            loadStatus="idle"
            edge={{ oldest: old1.id, hasMore: false }}
            onSnapshot={(s) => snapshots.push(s)}
          />
        </MemoryRouter>,
      );
    });

    expect(snapshots.at(-1)).toEqual({
      notice: { groupId: GROUP_ID, messageId: goneId, kind: "missing" },
      pendingId: null,
      displayedIds: [old1.id],
    });
  });
});
