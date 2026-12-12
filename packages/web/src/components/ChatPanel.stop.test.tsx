// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Approval, ApprovalId, Bot, BotId, GroupId, Message, MessageId, RunId, UserId } from "@baize/shared";
import { ChatPanel } from "./ChatPanel.js";
import { ToastProvider } from "./Toasts.js";
import type { ContentBook } from "../state/types.js";
import type { Conversation, GroupTurn } from "../state/app.js";

vi.mock("../state/app.js", async () => {
  const actual = await vi.importActual<typeof import("../state/app.js")>("../state/app.js");
  return {
    ...actual,
    useApp: () => ({
      state: { status: "anonymous", login: { kind: "idle" } },
      actions: new Proxy({}, { get: () => () => Promise.resolve() }),
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GROUP_ID = GroupId.parse("grp_chat_stop");
const BOT_ID = BotId.parse("bot_chat_stop");
const OWNER_ID = UserId.parse("usr_chat_stop");

const bot = Bot.parse({
  id: BOT_ID,
  ownerId: OWNER_ID,
  role: "member",
  name: "小止",
  tags: [],
  description: "测试助手",
  hue: "coral",
  shape: "pillow",
  notify: true,
  toolConnectionIds: [],
  runState: "running",
  createdAt: "2026-10-01T00:00:00.000Z",
});

const conversation: Conversation = {
  kind: "solo",
  groupId: GROUP_ID,
  botId: BOT_ID,
  lastMessage: null,
  pendingApprovals: 0,
  pendingHandoffs: 0,
};

const EMPTY_CONTENT: ContentBook = {
  drafts: {},
  plans: {},
  accounts: {},
  computers: {},
  publications: {},
  logins: {},
  live: {},
  takeover: null,
  terminal: null,
  rescheduling: {},
  stamps: {},
};

const pendingApproval = Approval.parse({
  id: ApprovalId.parse("apr_chat_stop"),
  groupId: GROUP_ID,
  botId: BOT_ID,
  runId: RunId.parse("run_chat_stop"),
  action: "message_person",
  target: null,
  view: { kind: "mcp", server: "邮箱", tool: "send_email", params: [] },
  status: "pending",
  grantId: null,
  deadlineAt: null,
  decidedAt: null,
});

const approvalMsg = Message.parse({
  id: MessageId.parse("msg_chat_apr"),
  groupId: GROUP_ID,
  body: { kind: "approval", approvalId: pendingApproval.id },
  createdAt: "2026-10-01T00:00:00.000Z",
  revision: 0,
  visibleTo: null,
});

describe("ChatPanel 停止按钮", () => {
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
    vi.restoreAllMocks();
  });

  const renderPanel = (options: {
    turn?: GroupTurn | undefined;
    messages?: Message[];
    approvals?: Record<ApprovalId, Approval>;
    stopping?: boolean;
    onStop?: (groupId: GroupId) => Promise<void>;
  }) => {
    const onStop = options.onStop ?? vi.fn(() => Promise.resolve());
    act(() =>
      root.render(
        <MemoryRouter>
          <ToastProvider>
            <ChatPanel
              conversation={conversation}
              turn={options.turn}
              bots={{ [BOT_ID]: bot }}
              messages={options.messages ?? []}
              history="idle"
              onRetryHistory={() => undefined}
              edge={undefined}
              older="idle"
              onLoadOlder={() => Promise.resolve()}
              lookup={() => ({
                name: bot.name,
                tags: bot.tags,
                hue: bot.hue,
                shape: bot.shape,
                runState: bot.runState,
                pendingApproval: false,
              })}
              approvals={options.approvals ?? {}}
              handoffs={{}}
              content={EMPTY_CONTENT}
              contentActions={{
                decideDraft: () => Promise.resolve(),
                approvePlan: () => Promise.resolve(),
                returnPlan: () => Promise.resolve(),
                loginAccount: () => Promise.resolve(),
                openTakeover: () => Promise.resolve(),
              }}
              skills={{ [BOT_ID]: [] }}
              onSend={() => Promise.resolve()}
              onStop={onStop}
              stopping={options.stopping ?? false}
              onDecide={() => Promise.resolve()}
              onDecideSkillOffer={() => Promise.resolve()}
              onDecidePreferenceOffer={() => Promise.resolve()}
              onDecideProjectOffer={() => Promise.resolve()}
              onOpenProject={() => undefined}
              onInspectTool={() => undefined}
              inspectedToolId={null}
              onLoadSkills={() => Promise.resolve()}
              onToggleChecklist={() => Promise.resolve()}
              onOpenTask={() => undefined}
              computerChoices={null}
              botPanelOpen={false}
              onToggleBotPanel={() => undefined}
            />
          </ToastProvider>
        </MemoryRouter>,
      ),
    );
    return { onStop };
  };

  it("空闲时不显示停止按钮，发送按钮照常显示", () => {
    renderPanel({});
    expect(host.querySelector('[data-testid="composer-stop"]')).toBeNull();
    expect(host.querySelector('[data-testid="composer-send"]')).not.toBeNull();
  });

  it("在途回合与停止中状态保留发送按钮，点停止调用 onStop 且停止中禁止重复提交", async () => {
    const { onStop } = renderPanel({
      turn: { type: "group_turn", groupId: GROUP_ID, epoch: 1, current: BOT_ID, next: [] },
    });
    const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.textContent).toContain("停止");
    expect(stopBtn?.disabled).toBe(false);
    expect(host.querySelector('[data-testid="composer-send"]')).not.toBeNull();

    await act(async () => {
      stopBtn?.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith(GROUP_ID);

    const onStopWhileStopping = vi.fn(() => Promise.resolve());
    renderPanel({
      turn: undefined,
      stopping: true,
      onStop: onStopWhileStopping,
    });
    const busyStop = host.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]');
    expect(busyStop).not.toBeNull();
    expect(busyStop?.textContent).toContain("停止中");
    expect(busyStop?.disabled).toBe(true);
    await act(async () => {
      busyStop?.click();
    });
    expect(onStopWhileStopping).not.toHaveBeenCalled();
  });

  it("停止失败时弹出失败提示且不破坏本地消息与待批状态", async () => {
    const failingStop = vi.fn(() => Promise.reject(new Error("服务暂时不可用")));
    renderPanel({
      messages: [approvalMsg],
      approvals: { [pendingApproval.id]: pendingApproval },
      onStop: failingStop,
    });
    const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]');
    expect(stopBtn).not.toBeNull();

    await act(async () => {
      stopBtn?.click();
      await Promise.resolve();
    });

    const toast = host.querySelector('[data-testid="toast"]');
    expect(toast?.textContent).toContain("没能停下来，再试一次");
    const card = host.querySelector('[data-testid="approval-card"]');
    expect(card?.getAttribute("data-status")).toBe("pending");
  });
});
