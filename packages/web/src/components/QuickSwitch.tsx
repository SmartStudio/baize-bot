import { useEffect, useId, useRef, useState } from "react";
import {
  MESSAGE_SEARCH_DEFAULT_LIMIT,
  MESSAGE_SEARCH_MAX_QUERY,
  type MessageSearchHit,
  type MessageSearchResponse,
} from "@baize/shared";
import { FolderOpen, MessageSquare, MessagesSquare, Search } from "lucide-react";
import { BotAvatar } from "./BotAvatar.js";
import { matchItems, SWITCH_KIND_LABEL, SWITCH_KINDS, type SwitchItem } from "./switchItems.js";
import { trapTab } from "./trapTab.js";

type Props = {
  items: readonly SwitchItem[];
  onPick: (item: SwitchItem) => void;
  onSearchMessages: (
    query: string,
    options?: { readonly limit?: number; readonly signal?: AbortSignal },
  ) => Promise<MessageSearchResponse | undefined>;
  onPickMessage: (hit: MessageSearchHit) => void;
  onClose: () => void;
  searchDebounceMs?: number;
};

type SearchState =
  | { readonly status: "idle" }
  | { readonly status: "ready"; readonly query: string; readonly items: readonly MessageSearchHit[] }
  | { readonly status: "error"; readonly query: string };

type QuickOption =
  { readonly kind: "local"; readonly item: SwitchItem } | { readonly kind: "message"; readonly hit: MessageSearchHit };

const DEFAULT_SEARCH_DEBOUNCE_MS = 180;

const iconOf = (item: SwitchItem) =>
  item.kind === "bot" && item.bot !== null ? (
    <BotAvatar shape={item.bot.shape} hue={item.bot.hue} size="xs" />
  ) : item.kind === "project" ? (
    <FolderOpen size={16} aria-hidden="true" />
  ) : (
    <MessagesSquare size={16} aria-hidden="true" />
  );

const senderLabel = (hit: MessageSearchHit): string => {
  switch (hit.sender.kind) {
    case "user":
      return "你";
    case "bot":
      return hit.sender.name ?? "Bot";
    case "system":
      return "系统";
  }
};

const formatMessageTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return `${date.getMonth() + 1}月${date.getDate()}日`;
};

const isAbortError = (cause: unknown): boolean =>
  cause instanceof DOMException ? cause.name === "AbortError" : cause instanceof Error && cause.name === "AbortError";

export const QuickSwitch = ({
  items,
  onPick,
  onSearchMessages,
  onPickMessage,
  onClose,
  searchDebounceMs = DEFAULT_SEARCH_DEBOUNCE_MS,
}: Props) => {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [searchState, setSearchState] = useState<SearchState>({ status: "idle" });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);
  const listId = useId();

  const trimmed = query.trim();
  const canSearch = trimmed.length > 0 && trimmed.length <= MESSAGE_SEARCH_MAX_QUERY;
  const found = matchItems(items, query);
  const searchSettled = searchState.status !== "idle" && searchState.query === trimmed;
  const messageHits = canSearch && searchState.status === "ready" && searchSettled ? searchState.items : [];
  const allOptions: QuickOption[] = [
    ...found.map((item): QuickOption => ({ kind: "local", item })),
    ...messageHits.map((hit): QuickOption => ({ kind: "message", hit })),
  ];
  const at = Math.min(selected, Math.max(allOptions.length - 1, 0));
  const current = allOptions[at];
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!canSearch) return;

    let active = true;
    const controller = new AbortController();

    const timer = setTimeout(() => {
      void onSearchMessages(trimmed, { limit: MESSAGE_SEARCH_DEFAULT_LIMIT, signal: controller.signal })
        .then((response) => {
          if (!active || controller.signal.aborted || seq !== searchSeqRef.current) return;
          setSearchState({ status: "ready", query: trimmed, items: response?.items ?? [] });
        })
        .catch((cause: unknown) => {
          if (!active || controller.signal.aborted || seq !== searchSeqRef.current || isAbortError(cause)) return;
          setSearchState({ status: "error", query: trimmed });
        });
    }, searchDebounceMs);

    return () => {
      active = false;
      searchSeqRef.current += 1;
      clearTimeout(timer);
      controller.abort();
    };
  }, [canSearch, trimmed, onSearchMessages, searchDebounceMs]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at, query, messageHits.length]);

  const pickOption = (option: QuickOption) => {
    if (option.kind === "local") onPick(option.item);
    else onPickMessage(option.hit);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    trapTab(event);
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (allOptions.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelected((at + step + allOptions.length) % allOptions.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (current !== undefined) pickOption(current);
    }
  };

  const isSearching = canSearch && !searchSettled;
  const searchFailed = canSearch && searchState.status === "error" && searchSettled;
  const showMessagesSection = canSearch && (isSearching || searchFailed || messageHits.length > 0);
  const showEmpty = allOptions.length === 0 && !isSearching && !searchFailed;

  return (
    <div
      className="scrim quick-switch-scrim"
      data-testid="quick-switch-scrim"
      // 按下的默认动作会在遮罩卸掉之后把焦点清到 body，盖过 RestoreFocus 还回去的那个。
      onMouseDown={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <section
        className="quick-switch"
        role="dialog"
        aria-modal="true"
        aria-label="快速切换"
        data-testid="quick-switch"
        onKeyDown={onKeyDown}
        onMouseDown={(event) => {
          event.stopPropagation();
          if (event.target !== inputRef.current) event.preventDefault();
        }}
      >
        <label className="quick-switch-field">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            data-testid="quick-switch-input"
            role="combobox"
            aria-label="找 Bot、群、项目，或搜消息"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={current === undefined ? undefined : optionId(at)}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder="找 Bot、群、项目，或搜消息"
            onChange={(event) => {
              const next = event.target.value;
              setQuery(next);
              setSelected(0);
              if (next.trim().length === 0) setSearchState({ status: "idle" });
            }}
          />
        </label>
        <div ref={listRef} id={listId} className="quick-switch-list" role="listbox" aria-label="找到的">
          {showEmpty ? (
            <p className="quick-switch-empty" data-testid="quick-switch-empty">
              没有匹配的 Bot、群、项目或消息
            </p>
          ) : (
            <>
              {SWITCH_KINDS.map((kind) => {
                const rows = found.flatMap((item, index) => (item.kind === kind ? [{ item, index }] : []));
                if (rows.length === 0) return null;
                return (
                  <div
                    key={kind}
                    className="quick-switch-group"
                    role="group"
                    aria-label={SWITCH_KIND_LABEL[kind]}
                    data-testid="quick-switch-group"
                    data-kind={kind}
                  >
                    <div className="quick-switch-label" aria-hidden="true">
                      {SWITCH_KIND_LABEL[kind]}
                    </div>
                    {rows.map(({ item, index }) => (
                      <div
                        key={item.key}
                        id={optionId(index)}
                        className={`menu-row quick-switch-option${index === at ? " is-selected" : ""}`}
                        role="option"
                        aria-selected={index === at}
                        data-testid="quick-switch-option"
                        data-kind={item.kind}
                        data-name={item.name}
                        onMouseMove={() => {
                          if (index !== at) setSelected(index);
                        }}
                        onClick={() => onPick(item)}
                      >
                        {iconOf(item)}
                        <span className="quick-switch-name">{item.name}</span>
                        <span className="menu-trail">{SWITCH_KIND_LABEL[item.kind]}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
              {showMessagesSection ? (
                <div
                  className="quick-switch-group"
                  role="group"
                  aria-label="消息"
                  data-testid="quick-switch-messages"
                  data-kind="message"
                >
                  <div className="quick-switch-label" aria-hidden="true">
                    消息
                  </div>
                  {isSearching ? (
                    <p className="quick-switch-status" data-testid="quick-switch-searching">
                      正在搜索消息…
                    </p>
                  ) : searchFailed ? (
                    <p className="quick-switch-status" data-testid="quick-switch-search-error">
                      消息没搜到，稍后再试
                    </p>
                  ) : (
                    messageHits.map((hit, hitIndex) => {
                      const index = found.length + hitIndex;
                      const when = formatMessageTime(hit.createdAt);
                      return (
                        <div
                          key={hit.messageId}
                          id={optionId(index)}
                          className={`menu-row quick-switch-option quick-switch-message${index === at ? " is-selected" : ""}`}
                          role="option"
                          aria-selected={index === at}
                          data-testid="quick-switch-message"
                          data-kind="message"
                          data-message-id={hit.messageId}
                          data-group-id={hit.groupId}
                          onMouseMove={() => {
                            if (index !== at) setSelected(index);
                          }}
                          onClick={() => onPickMessage(hit)}
                        >
                          {hit.groupKind === "solo" ? (
                            <MessageSquare size={16} aria-hidden="true" />
                          ) : (
                            <MessagesSquare size={16} aria-hidden="true" />
                          )}
                          <div className="quick-switch-message-body">
                            <span className="quick-switch-message-snippet">{hit.snippet}</span>
                            <span className="quick-switch-message-meta">
                              {senderLabel(hit)} · {hit.groupName}
                              {when === "" ? "" : ` · ${when}`}
                            </span>
                          </div>
                          <span className="menu-trail">消息</span>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>
    </div>
  );
};
