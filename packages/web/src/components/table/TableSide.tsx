import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { GroupId, Message, PokerTableView } from "@baize/shared";
import { useMessageJump } from "../useMessageJump.js";
import { HostHint } from "./HostHint.js";
import { TableLogPanel } from "./TableLog.js";
import { publicLines, textOfMessage } from "./table-side.js";
import { useTableMessages } from "./use-table-messages.js";

const TableSideView = ({ table, liveOpen }: { table: PokerTableView; liveOpen: boolean }) => {
  const { messages, liveWindowIds, history, edge, retry, loadWindow } = useTableMessages(table.groupId);
  const logScrollerRef = useRef<HTMLElement>(null);
  const hintAreaRef = useRef<HTMLElement>(null);
  const stickBottomRef = useRef(true);
  const [pinnedBottom, setPinnedBottom] = useState(true);
  const [jumpedPrivate, setJumpedPrivate] = useState<{ groupId: GroupId; message: Message } | null>(null);

  const focusLogAfterJump = useCallback(() => {
    if (!liveOpen) logScrollerRef.current?.focus({ preventScroll: true });
  }, [liveOpen]);

  const {
    activePending,
    activeSlice,
    activeNotice,
    highlightedId,
    isLocating,
    displayedMessages,
    sliceHasNewer,
    loadSliceOlder,
    loadSliceNewer,
    exitAnchored,
    retryJump,
    dismissNotice,
    markLocated,
  } = useMessageJump({
    groupId: table.groupId,
    liveMessages: messages,
    liveWindowIds,
    history,
    edge,
    onRetryHistory: retry,
    onLoadWindow: loadWindow,
    onAfterNavigate: focusLogAfterJump,
  });

  if (
    jumpedPrivate !== null &&
    (jumpedPrivate.groupId !== table.groupId ||
      (activePending !== null && jumpedPrivate.message.id !== activePending.messageId))
  ) {
    setJumpedPrivate(null);
  }

  const hasUnloadedNewer = activeSlice !== null && sliceHasNewer;
  const lines = publicLines(displayedMessages, table);

  const jumpToLatest = () => {
    stickBottomRef.current = true;
    setPinnedBottom(true);
    if (hasUnloadedNewer) {
      exitAnchored();
      return;
    }
    const element = logScrollerRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  };

  const syncTablePosition = useCallback(() => {
    const scroller = logScrollerRef.current;
    if (activePending !== null) {
      const logTarget =
        scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(activePending.messageId)}"]`) ?? null;
      if (scroller !== null && logTarget !== null) {
        stickBottomRef.current = false;
        const parentRect = scroller.getBoundingClientRect();
        const targetRect = logTarget.getBoundingClientRect();
        const delta = targetRect.top + targetRect.height / 2 - (parentRect.top + parentRect.height / 2);
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        setPinnedBottom(!hasUnloadedNewer && distance < 24);
        markLocated(activePending.messageId);
        return;
      }

      const located = displayedMessages.find((message) => message.id === activePending.messageId);
      if (located !== undefined && textOfMessage(located) !== null) {
        const hintEl =
          hintAreaRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(located.id)}"]`) ?? null;
        if (hintEl !== null) {
          hintEl.scrollIntoView({ block: "nearest" });
          markLocated(located.id);
          if (activeSlice !== null) exitAnchored();
          return;
        }
        setJumpedPrivate((current) =>
          current?.groupId === table.groupId && current.message.id === located.id
            ? current
            : { groupId: table.groupId, message: located },
        );
        return;
      }
      return;
    }

    // 新话接在末尾，滚到底让它进视野；正在看被定位的旧消息时不拽回底部。
    if (stickBottomRef.current && !hasUnloadedNewer && scroller !== null) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [activePending, activeSlice, displayedMessages, exitAnchored, hasUnloadedNewer, markLocated, table.groupId]);

  useLayoutEffect(syncTablePosition);

  const activeJumpedPrivate = jumpedPrivate?.groupId === table.groupId ? jumpedPrivate.message : null;

  return (
    <>
      <TableLogPanel
        scrollerRef={logScrollerRef}
        lines={lines}
        history={history}
        retry={retry}
        isLocating={isLocating}
        highlightedId={highlightedId}
        showControls={hasUnloadedNewer || !pinnedBottom}
        canLoadOlder={activeSlice !== null && activeSlice.hasMore}
        olderLoading={activeSlice?.olderStatus === "loading"}
        canLoadNewer={hasUnloadedNewer}
        newerLoading={activeSlice?.newerStatus === "loading"}
        activeNotice={activeNotice}
        inAnchoredHistory={activeSlice !== null}
        onLoadOlder={loadSliceOlder}
        onLoadNewer={loadSliceNewer}
        onJumpToLatest={jumpToLatest}
        onRetryJump={retryJump}
        onDismissNotice={dismissNotice}
        onScroll={() => {
          const element = logScrollerRef.current;
          if (element === null) return;
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
          const atBottom = !hasUnloadedNewer && distance < 24;
          stickBottomRef.current = atBottom;
          setPinnedBottom(atBottom);
        }}
      />
      <HostHint
        table={table}
        containerRef={hintAreaRef}
        highlightedId={highlightedId}
        jumpedMessage={activeJumpedPrivate}
        onDismissJump={() => setJumpedPrivate(null)}
      />
    </>
  );
};

export const TableSide = ({ table, liveOpen = false }: { table: PokerTableView | null; liveOpen?: boolean }) =>
  table === null ? null : <TableSideView table={table} liveOpen={liveOpen} />;
