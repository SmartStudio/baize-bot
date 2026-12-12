import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { Bot } from "@baize/shared";
import { useApp } from "../state/app.js";
import { EditBotDialog } from "./EditBotDialog.js";

const SHOWN_MS = 10_000;

type Undo = { status: "idle" } | { status: "busy" } | { status: "failed"; message: string };

type Props = { bot: Bot; onUndo: () => Promise<void>; onClose: () => void };

// 点「新 Bot」不问名字直接建，建错了在这里一步撤回。撤销失败时不自动收起，免得人以为撤掉了。
export const BotCreatedNotice = ({ bot, onUndo, onClose }: Props) => {
  const { state, actions } = useApp();
  const current = state.status === "ready" ? (state.bots[bot.id] ?? bot) : bot;
  const [undo, setUndo] = useState<Undo>({ status: "idle" });
  const [editing, setEditing] = useState(false);
  const configureButton = useRef<HTMLButtonElement>(null);
  const canExpire = undo.status === "idle" && !editing;
  useEffect(() => {
    if (!canExpire) return;
    const timer = setTimeout(onClose, SHOWN_MS);
    return () => clearTimeout(timer);
  }, [canExpire, onClose]);

  const closeEditor = () => {
    setEditing(false);
    configureButton.current?.focus();
  };

  const run = () => {
    setUndo({ status: "busy" });
    onUndo().catch((cause: unknown) =>
      setUndo({ status: "failed", message: cause instanceof Error ? cause.message : "请重试" }),
    );
  };

  return (
    <>
      <div className="oauth-notice bot-created-notice" data-testid="bot-created-notice">
        <span role="status">{undo.status === "failed" ? `没撤销成：${undo.message}` : `建好了 ${current.name}`}</span>
        <button
          ref={configureButton}
          type="button"
          className="link-button"
          disabled={undo.status === "busy"}
          onClick={() => setEditing(true)}
        >
          命名和设置职责
        </button>
        <button
          type="button"
          className="link-button"
          data-testid="bot-created-undo"
          disabled={editing || undo.status === "busy"}
          onClick={run}
        >
          撤销
        </button>
        <button type="button" className="icon-button" aria-label="关掉提示" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {editing
        ? createPortal(
            <EditBotDialog bot={current} onSave={(draft) => actions.updateBot(bot.id, draft)} onClose={closeEditor} />,
            document.body,
          )
        : null}
    </>
  );
};
