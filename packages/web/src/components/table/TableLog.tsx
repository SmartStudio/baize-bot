import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { PokerTableView } from "@baize/shared";
import { BotAvatar } from "../BotAvatar.js";
import { useMessageJump } from "../useMessageJump.js";
import { publicLines } from "./table-side.js";
import { useTableMessages } from "./use-table-messages.js";
import "./table-side.css";

export const VirtualChipsNote = () => (
  <p className="table-chips-note" data-testid="table-chips-note">
    虚拟筹码，不涉及真钱
  </p>
);

const TableLogView = ({ table, liveOpen = false }: { table: PokerTableView; liveOpen?: boolean }) => {
  const { messages, history, edge, retry, loadWindow } = useTableMessages(table.groupId);
  const scroller = useRef<HTMLElement>(null);
  const stickBottomRef = useRef(true);
  const [pinnedBottom, setPinnedBottom] = useState(true);

  const focusLogAfterJump = useCallback(() => {
    if (!liveOpen) scroller.current?.focus({ preventScroll: true });
  }, [liveOpen]);

  const {
    activePending,
    activeSlice,
    activeNotice,
    highlightedId,
    isLocating,
    displayedMessages,
    loadSliceOlder,
    loadSliceNewer,
    exitAnchored,
    retryJump,
    dismissNotice,
    markLocated,
    markHiddenInTable,
  } = useMessageJump({
    groupId: table.groupId,
    liveMessages: messages,
    history,
    edge,
    onRetryHistory: retry,
    onLoadWindow: loadWindow,
    onAfterNavigate: focusLogAfterJump,
  });

  const lines = publicLines(displayedMessages, table);

  const jumpToLatest = () => {
    stickBottomRef.current = true;
    setPinnedBottom(true);
    if (activeSlice === null) {
      const element = scroller.current;
      if (element !== null) element.scrollTop = element.scrollHeight;
      return;
    }
    exitAnchored();
  };

  const syncLogPosition = useCallback(() => {
    const element = scroller.current;
    if (element === null) return;
    if (activePending !== null) {
      const target = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(activePending.messageId)}"]`);
      if (target !== null) {
        stickBottomRef.current = false;
        const parentRect = element.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const delta = targetRect.top + targetRect.height / 2 - (parentRect.top + parentRect.height / 2);
        element.scrollTop = Math.max(0, element.scrollTop + delta);
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
        setPinnedBottom(activeSlice === null && distance < 24);
        markLocated(activePending.messageId);
        return;
      }
      if (
        displayedMessages.some((message) => message.id === activePending.messageId) &&
        !lines.some((line) => line.id === activePending.messageId)
      ) {
        markHiddenInTable(activePending.messageId);
        return;
      }
      return;
    }
    // 新话接在末尾，滚到底让它进视野；正在看被定位的旧消息时不拽回底部。
    if (stickBottomRef.current && activeSlice === null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [activePending, activeSlice, displayedMessages, lines, markHiddenInTable, markLocated]);

  useLayoutEffect(syncLogPosition);

  const noticeText =
    activeNotice === null
      ? null
      : activeNotice.kind === "missing"
        ? "这条消息已不存在或不可见。"
        : activeNotice.kind === "hidden_in_table"
          ? "这条消息不在公开牌桌记录里。"
          : "没能定位到这条消息。";

  return (
    <aside className="table-log" data-testid="table-log" aria-label="牌桌上">
      <div className="table-log-head">
        <h4>牌桌上</h4>
        {activeSlice !== null || !pinnedBottom ? (
          <div className="table-log-controls" data-testid="table-log-controls">
            {activeSlice !== null && activeSlice.hasMore ? (
              <button
                type="button"
                className="link-button"
                disabled={activeSlice.olderStatus === "loading"}
                onClick={loadSliceOlder}
              >
                更早
              </button>
            ) : null}
            {activeSlice !== null && activeSlice.hasNewer ? (
              <button
                type="button"
                className="link-button"
                disabled={activeSlice.newerStatus === "loading"}
                onClick={loadSliceNewer}
              >
                更新
              </button>
            ) : null}
            <button type="button" className="link-button" data-testid="table-log-latest" onClick={jumpToLatest}>
              回到最新
            </button>
          </div>
        ) : null}
      </div>
      {noticeText !== null ? (
        <p className="table-log-notice" data-testid="jump-notice" data-kind={activeNotice?.kind} role="alert">
          <span>{noticeText}</span>
          {activeNotice?.kind === "failed" ? (
            <button type="button" className="link-button" data-testid="jump-retry" onClick={retryJump}>
              重试
            </button>
          ) : null}
          <button type="button" className="link-button" data-testid="jump-dismiss" onClick={dismissNotice}>
            关闭
          </button>
        </p>
      ) : null}
      <section
        ref={scroller}
        className="table-log-lines"
        data-testid="table-log-lines"
        tabIndex={0}
        aria-label="牌桌上的话"
        onScroll={() => {
          const element = scroller.current;
          if (element === null) return;
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
          const atBottom = activeSlice === null && distance < 24;
          stickBottomRef.current = atBottom;
          setPinnedBottom(atBottom);
        }}
      >
        {isLocating ? (
          <p className="table-log-hint" data-testid="jump-loading">
            正在定位消息…
          </p>
        ) : null}
        {lines.map((line) => {
          const highlighted = line.id === highlightedId;
          return (
            <div
              key={line.id}
              className={`table-log-line${highlighted ? " is-highlighted" : ""}`}
              data-testid="table-log-line"
              data-message-id={line.id}
              data-highlighted={highlighted ? "true" : undefined}
            >
              <BotAvatar shape={line.shape} hue={line.hue} size="sm" />
              <span>
                <b className="table-log-name">{line.name}</b>
                <span className="table-log-text">{line.text}</span>
              </span>
            </div>
          );
        })}
        {history === "loading" && lines.length === 0 ? <p className="table-log-hint">正在取牌桌上的话……</p> : null}
        {history === "ready" && lines.length === 0 ? <p className="table-log-hint">还没人说话。</p> : null}
      </section>
      {history === "failed" && activeSlice === null ? (
        <p className="error" role="alert">
          牌桌上的话没拉回来。
          <button type="button" className="link-button" onClick={retry}>
            重试
          </button>
        </p>
      ) : null}
      <p className="table-log-note" data-testid="table-log-note">
        你的手牌只有你和发牌引擎看得见。
      </p>
    </aside>
  );
};

export const TableLog = ({ table, liveOpen = false }: { table: PokerTableView | null; liveOpen?: boolean }) =>
  table === null ? null : <TableLogView table={table} liveOpen={liveOpen} />;
