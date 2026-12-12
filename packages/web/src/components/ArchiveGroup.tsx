import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { GroupId } from "@baize/shared";
import { useEscapeToClose } from "./useEscapeToClose.js";

type Props = {
  groupId: GroupId;
  // 桌上正有一手在打时多一句「这手作废」。
  handInPlay: boolean;
  onArchive: (groupId: GroupId) => Promise<unknown>;
  more?: boolean;
};

export const ArchiveGroup = ({ groupId, handInPlay, onArchive, more = false }: Props) => {
  const [open, setOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLElement>(null);
  const cancel = () => {
    setOpen(false);
    setError(null);
    trigger.current?.focus();
  };
  useEscapeToClose(open && !archiving ? cancel : null);

  const confirm = () => {
    setArchiving(true);
    setError(null);
    onArchive(groupId).catch((cause: unknown) => {
      setArchiving(false);
      setError(cause instanceof Error ? cause.message : "没解散成，再试一次");
    });
  };

  const archiveButton = (
    <button
      ref={trigger}
      type="button"
      className="ghost-button archive-group-open"
      data-testid="archive-group"
      onClick={() => setOpen(true)}
    >
      解散群
    </button>
  );

  return (
    <>
      {more ? (
        <details
          className="project-more"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.preventDefault();
            event.currentTarget.open = false;
            summary.current?.focus();
          }}
        >
          <summary className="ghost-button" ref={summary}>
            更多操作
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="project-more-actions">{archiveButton}</div>
        </details>
      ) : (
        archiveButton
      )}
      {open ? (
        <div className="scrim" data-testid="archive-group-dialog">
          <div className="dialog" role="dialog" aria-modal="true" aria-label="解散这个群">
            <header className="dialog-head">
              <span>
                <b>解散这个群？</b>
                <small>
                  群会从侧栏消失，正在做的活和挂着的审批都会停下{handInPlay ? "，正在打的这手作废" : ""}
                  。解散后找不回来。
                </small>
              </span>
            </header>
            {error === null ? null : (
              <p className="today-inline-error" role="alert" data-testid="archive-group-error">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="archive-group-cancel"
                disabled={archiving}
                autoFocus
                onClick={cancel}
              >
                取消
              </button>
              <button
                type="button"
                className="ghost-button archive-group-confirm"
                data-testid="archive-group-confirm"
                disabled={archiving}
                onClick={confirm}
              >
                解散
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
};
