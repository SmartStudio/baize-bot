import { useEffect } from "react";
import type { GroupId, Message, MessageId } from "@baize/shared";
import { useApp, type MessageWindow, type MessageWindowOptions } from "../../state/app.js";
import type { Seq } from "../../state/stamped.js";
import type { MessageEdge } from "../../state/types.js";

const NONE: readonly Message[] = [];

export type TableMessages = {
  messages: readonly Message[];
  liveWindowIds: readonly MessageId[] | undefined;
  history: "loading" | "ready" | "failed";
  edge: MessageEdge | undefined;
  retry: () => void;
  loadWindow: (groupId: GroupId, options: MessageWindowOptions) => Promise<MessageWindow | undefined>;
};

// 牌桌页不走群页的历史拉取，右栏和老白的建议自己把这个群的消息拉回来。
// 拉取的判定和主窗口一致：比最近一次重连新的那趟历史才算拉过；失败了不自动再拉，等用户点重试。
export const useTableMessages = (groupId: GroupId): TableMessages => {
  const { state, actions } = useApp();
  const ready = state.status === "ready" ? state : null;
  const signedIn = ready !== null;
  const reconnectedAt = ready?.reconnectedAt ?? (0 as Seq);
  const loaded = ready !== null && (ready.messagesLoadedAt[groupId] ?? 0) > reconnectedAt;

  useEffect(() => {
    if (signedIn && !loaded) void actions.loadMessages(groupId, reconnectedAt);
  }, [groupId, signedIn, loaded, reconnectedAt, actions]);

  if (ready === null) {
    return {
      messages: NONE,
      liveWindowIds: undefined,
      history: "loading",
      edge: undefined,
      retry: () => undefined,
      loadWindow: actions.loadMessagesWindow,
    };
  }
  const failed = ready.loads[`messages:${groupId}`] === "failed";
  return {
    messages: ready.messages.rows[groupId] ?? ready.messages.early[groupId] ?? NONE,
    liveWindowIds: ready.liveMessageWindows[groupId]?.ids,
    history: loaded ? "ready" : failed ? "failed" : "loading",
    edge: ready.messageEdges[groupId],
    retry: () => void actions.loadMessages(groupId, reconnectedAt),
    loadWindow: actions.loadMessagesWindow,
  };
};
