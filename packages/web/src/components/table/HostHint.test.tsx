// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Message, MessageId, type PokerTableView } from "@baize/shared";
import { pokerCreateTable, pokerStartHand, pokerView, resetPoker } from "../../../mock/state/poker.js";

const tableMessagesMock = vi.hoisted(() => ({
  messages: [] as Message[],
  liveWindowIds: undefined,
  history: "ready" as const,
  edge: undefined,
  retry: vi.fn(),
  loadWindow: vi.fn(async () => undefined),
}));

vi.mock("../../state/app.js", async () => {
  const actual = await vi.importActual<typeof import("../../state/app.js")>("../../state/app.js");
  return {
    ...actual,
    useApp: () => ({
      state: { status: "anonymous", login: { kind: "idle" } },
      actions: new Proxy({}, { get: () => () => Promise.resolve() }),
    }),
  };
});

vi.mock("./use-table-messages.js", () => ({
  useTableMessages: () => tableMessagesMock,
}));

import { HostHint } from "./HostHint.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("HostHint 跳转与活跃建议同 id 时的渲染边界", () => {
  let host: HTMLDivElement;
  let root: Root;
  let baseTable: PokerTableView;
  let hintMessage: Message;
  let doneTable: PokerTableView;

  beforeEach(() => {
    resetPoker();
    const { table } = pokerCreateTable("host-hint-unit");
    pokerStartHand(table, () => undefined);
    baseTable = pokerView(table);
    const seq = baseTable.hand?.view.events.length ?? 0;
    hintMessage = Message.parse({
      id: MessageId.parse("msg_active_hint_dropped"),
      groupId: baseTable.groupId,
      body: { kind: "bot", botId: baseTable.host.botId, text: "这手建议全下施压", streaming: false },
      createdAt: "2026-10-01T00:00:00.000Z",
      revision: 0,
      visibleTo: [{ kind: "user" }],
    });
    doneTable = {
      ...baseTable,
      hint: { seq, status: "done", messageId: hintMessage.id },
    };
    tableMessagesMock.messages = [];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it("stage === done 且 activeHintId === jumpedMessage.id 但实时窗口暂无该消息正文（text === null）时，仍渲染带 data-message-id 的 JumpedHintCard", () => {
    act(() => {
      root.render(
        <HostHint
          table={doneTable}
          highlightedId={hintMessage.id}
          jumpedMessage={hintMessage}
          onDismissJump={() => undefined}
        />,
      );
    });

    const jumpCard = host.querySelector<HTMLElement>('[data-testid="hint-jump-card"]');
    expect(jumpCard).not.toBeNull();
    expect(jumpCard?.dataset.messageId).toBe(hintMessage.id);
    expect(jumpCard?.dataset.highlighted).toBe("true");
    expect(jumpCard?.textContent).toContain("这手建议全下施压");

    const activeCard = host.querySelector<HTMLElement>('[data-testid="hint-card"]');
    expect(activeCard).not.toBeNull();
    expect(activeCard?.dataset.messageId).toBeUndefined();
    expect(activeCard?.dataset.highlighted).toBeUndefined();
  });

  it("stage === done 且实时窗口已有该消息正文（text !== null）时，仅在 hint-card 上直接定位高亮而不再渲染重复的 JumpedHintCard", () => {
    tableMessagesMock.messages = [hintMessage];

    act(() => {
      root.render(
        <HostHint
          table={doneTable}
          highlightedId={hintMessage.id}
          jumpedMessage={hintMessage}
          onDismissJump={() => undefined}
        />,
      );
    });

    expect(host.querySelector('[data-testid="hint-jump-card"]')).toBeNull();
    const activeCard = host.querySelector<HTMLElement>('[data-testid="hint-card"]');
    expect(activeCard?.dataset.messageId).toBe(hintMessage.id);
    expect(activeCard?.dataset.highlighted).toBe("true");
    expect(activeCard?.textContent).toContain("这手建议全下施压");
  });
});
