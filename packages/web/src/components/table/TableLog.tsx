import type { RefObject } from "react";
import type { MessageId } from "@baize/shared";
import { BotAvatar } from "../BotAvatar.js";
import type { JumpNotice } from "../useMessageJump.js";
import type { LoadStatus } from "../../state/types.js";
import type { LogLine } from "./table-side.js";
import "./table-side.css";

export const VirtualChipsNote = () => (
  <p className="table-chips-note" data-testid="table-chips-note">
    虚拟筹码，不涉及真钱
  </p>
);

type Props = {
  readonly scrollerRef: RefObject<HTMLElement>;
  readonly lines: readonly LogLine[];
  readonly history: "loading" | "ready" | "failed";
  readonly retry: () => void;
  readonly isLocating: boolean;
  readonly highlightedId: MessageId | null;
  readonly showControls: boolean;
  readonly canLoadOlder: boolean;
  readonly olderLoading: boolean;
  readonly canLoadNewer: boolean;
  readonly newerLoading: boolean;
  readonly activeNotice: JumpNotice | null;
  readonly inAnchoredHistory: boolean;
  readonly onLoadOlder: () => void;
  readonly onLoadNewer: () => void;
  readonly onJumpToLatest: () => void;
  readonly onRetryJump: () => void;
  readonly onDismissNotice: () => void;
  readonly onScroll: () => void;
};

export const TableLogPanel = ({
  scrollerRef,
  lines,
  history,
  retry,
  isLocating,
  highlightedId,
  showControls,
  canLoadOlder,
  olderLoading,
  canLoadNewer,
  newerLoading,
  activeNotice,
  inAnchoredHistory,
  onLoadOlder,
  onLoadNewer,
  onJumpToLatest,
  onRetryJump,
  onDismissNotice,
  onScroll,
}: Props) => {
  const noticeText =
    activeNotice === null
      ? null
      : activeNotice.kind === "missing"
        ? "这条消息已不存在或不可见。"
        : "没能定位到这条消息。";

  return (
    <aside className="table-log" data-testid="table-log" aria-label="牌桌上">
      <div className="table-log-head">
        <h4>牌桌上</h4>
        {showControls ? (
          <div className="table-log-controls" data-testid="table-log-controls">
            {canLoadOlder ? (
              <button type="button" className="link-button" disabled={olderLoading} onClick={onLoadOlder}>
                更早
              </button>
            ) : null}
            {canLoadNewer ? (
              <button type="button" className="link-button" disabled={newerLoading} onClick={onLoadNewer}>
                更新
              </button>
            ) : null}
            <button type="button" className="link-button" data-testid="table-log-latest" onClick={onJumpToLatest}>
              回到最新
            </button>
          </div>
        ) : null}
      </div>
      {noticeText !== null ? (
        <p className="table-log-notice" data-testid="jump-notice" data-kind={activeNotice?.kind} role="alert">
          <span>{noticeText}</span>
          {activeNotice?.kind === "failed" ? (
            <button type="button" className="link-button" data-testid="jump-retry" onClick={onRetryJump}>
              重试
            </button>
          ) : null}
          <button type="button" className="link-button" data-testid="jump-dismiss" onClick={onDismissNotice}>
            关闭
          </button>
        </p>
      ) : null}
      <section
        ref={scrollerRef}
        className="table-log-lines"
        data-testid="table-log-lines"
        tabIndex={0}
        aria-label="牌桌上的话"
        onScroll={onScroll}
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
      {history === "failed" && !inAnchoredHistory ? (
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

export type { LoadStatus };
