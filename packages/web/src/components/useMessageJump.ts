import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { GroupId, Message, MessageId } from "@baize/shared";
import { RequestFailed } from "../api/client.js";
import type { MessageWindow, MessageWindowOptions } from "../state/app.js";
import type { LoadStatus, MessageEdge } from "../state/types.js";
import { messageJumpOf } from "./messageJump.js";

export type MessageWindowLoader = (
  groupId: GroupId,
  options: MessageWindowOptions,
) => Promise<MessageWindow | undefined>;

export type AnchoredSlice = {
  readonly sliceId: number;
  readonly groupId: GroupId;
  readonly messages: Message[];
  readonly hasMore: boolean;
  readonly hasNewer: boolean;
  readonly olderStatus: LoadStatus;
  readonly newerStatus: LoadStatus;
};

export type JumpNotice = {
  readonly groupId: GroupId;
  readonly messageId: MessageId;
  readonly kind: "missing" | "failed" | "hidden_in_table";
};

type PendingJump = {
  readonly key: string;
  readonly groupId: GroupId;
  readonly messageId: MessageId;
};

type Params = {
  readonly groupId: GroupId;
  readonly liveMessages: readonly Message[];
  readonly history: LoadStatus | "ready";
  readonly edge: MessageEdge | undefined;
  readonly onRetryHistory: () => void;
  readonly onLoadWindow: MessageWindowLoader;
  readonly onAfterNavigate?: () => void;
};

const isAbortError = (cause: unknown): boolean =>
  cause instanceof DOMException ? cause.name === "AbortError" : cause instanceof Error && cause.name === "AbortError";

export const useMessageJump = ({
  groupId,
  liveMessages,
  history,
  edge,
  onRetryHistory,
  onLoadWindow,
  onAfterNavigate,
}: Params) => {
  const location = useLocation();
  const navigate = useNavigate();
  const jumpTargetId = messageJumpOf(location.state);
  const [seenJumpKey, setSeenJumpKey] = useState<string | null>(null);
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const [highlighted, setHighlighted] = useState<{ groupId: GroupId; messageId: MessageId } | null>(null);
  const [anchored, setAnchored] = useState<AnchoredSlice | null>(null);
  const [jumpNotice, setJumpNotice] = useState<JumpNotice | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);
  const nextSliceId = useRef(0);

  const historyError = pendingJump !== null && pendingJump.groupId === groupId && history === "failed";
  const knownMissingInLive =
    pendingJump !== null &&
    pendingJump.groupId === groupId &&
    history !== "loading" &&
    history !== "failed" &&
    edge !== undefined &&
    !edge.hasMore &&
    !liveMessages.some((message) => message.id === pendingJump.messageId);

  if (jumpTargetId !== null && location.key !== seenJumpKey) {
    setSeenJumpKey(location.key);
    setPendingJump({ key: location.key, groupId, messageId: jumpTargetId });
    setHighlighted(null);
    setJumpNotice(null);
    if (anchored !== null && (anchored.groupId !== groupId || liveMessages.some((m) => m.id === jumpTargetId))) {
      setAnchored(null);
    }
  } else if (anchored !== null && anchored.groupId !== groupId) {
    setAnchored(null);
  } else if (pendingJump !== null && pendingJump.groupId !== groupId && jumpTargetId === null) {
    setPendingJump(null);
  } else if (historyError && pendingJump !== null) {
    setPendingJump(null);
    setJumpNotice({ groupId, messageId: pendingJump.messageId, kind: "failed" });
  } else if (knownMissingInLive && pendingJump !== null) {
    setPendingJump(null);
    setJumpNotice({ groupId, messageId: pendingJump.messageId, kind: "missing" });
  }

  const activePending = pendingJump !== null && pendingJump.groupId === groupId ? pendingJump : null;
  const activeSlice = anchored !== null && anchored.groupId === groupId ? anchored : null;
  const activeNotice = jumpNotice !== null && jumpNotice.groupId === groupId ? jumpNotice : null;
  const highlightedId = highlighted?.groupId === groupId ? highlighted.messageId : null;
  const displayedMessages = activeSlice !== null ? activeSlice.messages : liveMessages;
  const targetInDisplayed =
    activePending !== null && displayedMessages.some((message) => message.id === activePending.messageId);
  const needsAround =
    activePending !== null &&
    !targetInDisplayed &&
    history !== "loading" &&
    history !== "failed" &&
    edge !== undefined &&
    edge.hasMore;

  useEffect(() => {
    if (highlighted === null) return;
    const timer = setTimeout(() => setHighlighted(null), 3000);
    return () => clearTimeout(timer);
  }, [highlighted]);

  useEffect(() => {
    if (jumpTargetId === null) return;
    onAfterNavigate?.();
    navigate(location.pathname, { replace: true, state: null });
  }, [jumpTargetId, location.pathname, navigate, onAfterNavigate]);

  useEffect(() => {
    if (!needsAround || activePending === null) return;
    let cancelled = false;
    const controller = new AbortController();
    const target = activePending;
    void onLoadWindow(groupId, { around: target.messageId, signal: controller.signal })
      .then((windowPage) => {
        if (cancelled || controller.signal.aborted) return;
        if (windowPage === undefined) return;
        if (!windowPage.messages.some((message) => message.id === target.messageId)) {
          setPendingJump((current) => (current?.key === target.key ? null : current));
          setJumpNotice({ groupId, messageId: target.messageId, kind: "missing" });
          return;
        }
        nextSliceId.current += 1;
        setAnchored({
          sliceId: nextSliceId.current,
          groupId,
          messages: windowPage.messages,
          hasMore: windowPage.hasMore,
          hasNewer: windowPage.hasNewer,
          olderStatus: "idle",
          newerStatus: "idle",
        });
      })
      .catch((cause: unknown) => {
        if (cancelled || controller.signal.aborted || isAbortError(cause)) return;
        setPendingJump((current) => (current?.key === target.key ? null : current));
        const kind = cause instanceof RequestFailed && cause.status === 404 ? "missing" : "failed";
        setJumpNotice({ groupId, messageId: target.messageId, kind });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [needsAround, activePending, groupId, onLoadWindow]);

  const loadSliceOlder = useCallback(() => {
    if (activeSlice === null || !activeSlice.hasMore || activeSlice.olderStatus === "loading") return;
    const before = activeSlice.messages[0]?.id;
    if (before === undefined) return;
    const { groupId: targetGroupId, sliceId } = activeSlice;
    setAnchored((current) =>
      current?.groupId === targetGroupId && current.sliceId === sliceId
        ? { ...current, olderStatus: "loading" }
        : current,
    );
    void onLoadWindow(targetGroupId, { before })
      .then((page) => {
        setAnchored((current) => {
          if (current?.groupId !== targetGroupId || current.sliceId !== sliceId) return current;
          if (page === undefined) return { ...current, olderStatus: "idle" };
          const seen = new Set(page.messages.map((message) => message.id));
          return {
            ...current,
            messages: [...page.messages, ...current.messages.filter((message) => !seen.has(message.id))],
            hasMore: page.hasMore,
            olderStatus: "idle",
          };
        });
      })
      .catch(() => {
        setAnchored((current) =>
          current?.groupId === targetGroupId && current.sliceId === sliceId
            ? { ...current, olderStatus: "failed" }
            : current,
        );
      });
  }, [activeSlice, onLoadWindow]);

  const loadSliceNewer = useCallback(() => {
    if (activeSlice === null || !activeSlice.hasNewer || activeSlice.newerStatus === "loading") return;
    const after = activeSlice.messages.at(-1)?.id;
    if (after === undefined) return;
    const { groupId: targetGroupId, sliceId } = activeSlice;
    setAnchored((current) =>
      current?.groupId === targetGroupId && current.sliceId === sliceId
        ? { ...current, newerStatus: "loading" }
        : current,
    );
    void onLoadWindow(targetGroupId, { after })
      .then((page) => {
        setAnchored((current) => {
          if (current?.groupId !== targetGroupId || current.sliceId !== sliceId) return current;
          if (page === undefined) return { ...current, newerStatus: "idle" };
          const seen = new Set(current.messages.map((message) => message.id));
          return {
            ...current,
            messages: [...current.messages, ...page.messages.filter((message) => !seen.has(message.id))],
            hasNewer: page.hasNewer,
            newerStatus: "idle",
          };
        });
      })
      .catch(() => {
        setAnchored((current) =>
          current?.groupId === targetGroupId && current.sliceId === sliceId
            ? { ...current, newerStatus: "failed" }
            : current,
        );
      });
  }, [activeSlice, onLoadWindow]);

  const exitAnchored = useCallback(() => {
    setAnchored((current) => (current?.groupId === groupId ? null : current));
  }, [groupId]);

  const retryJump = useCallback(() => {
    if (activeNotice === null) return;
    if (history === "failed") onRetryHistory();
    const nextRetry = retryCounter + 1;
    setRetryCounter(nextRetry);
    setJumpNotice(null);
    setPendingJump({
      key: `retry-${activeNotice.messageId}-${nextRetry}`,
      groupId,
      messageId: activeNotice.messageId,
    });
  }, [activeNotice, groupId, history, onRetryHistory, retryCounter]);

  const dismissNotice = useCallback(() => {
    setJumpNotice((current) => (current?.groupId === groupId ? null : current));
  }, [groupId]);

  const markLocated = useCallback(
    (messageId: MessageId) => {
      setPendingJump((current) => (current?.groupId === groupId && current.messageId === messageId ? null : current));
      setHighlighted({ groupId, messageId });
    },
    [groupId],
  );

  const markHiddenInTable = useCallback(
    (messageId: MessageId) => {
      setPendingJump((current) => (current?.groupId === groupId && current.messageId === messageId ? null : current));
      setJumpNotice({ groupId, messageId, kind: "hidden_in_table" });
    },
    [groupId],
  );

  return {
    activePending,
    activeSlice,
    activeNotice,
    highlightedId,
    isLocating: needsAround,
    displayedMessages,
    loadSliceOlder,
    loadSliceNewer,
    exitAnchored,
    retryJump,
    dismissNotice,
    markLocated,
    markHiddenInTable,
  };
};
