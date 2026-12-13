// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BotId, GroupId, MessageId, type MessageSearchHit, type MessageSearchResponse } from "@baize/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickSwitch } from "./QuickSwitch.js";
import type { SwitchItem } from "./switchItems.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const hit = (id: string, snippet: string, groupId = "grp_1", groupName = "小服"): MessageSearchHit => ({
  messageId: MessageId.parse(id),
  seq: 10,
  groupId: GroupId.parse(groupId),
  groupKind: "solo",
  groupName,
  sender: { kind: "bot", botId: BotId.parse("bot_1"), name: "小服" },
  snippet,
  createdAt: "2026-10-14T08:00:00.000Z",
});

const localItems: SwitchItem[] = [
  { kind: "bot", key: "bot:grp_1", name: "小服", path: "/g/grp_1", bot: null },
  { kind: "group", key: "group:grp_team", name: "订单群", path: "/g/grp_team", bot: null },
];

describe("QuickSwitch 消息搜索", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  const input = () => container.querySelector<HTMLInputElement>('[data-testid="quick-switch-input"]')!;
  const typeQuery = async (value: string) => {
    const el = input();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("空查询和空白查询不发消息搜索请求", async () => {
    const onSearchMessages = vi.fn(async () => ({ items: [] }));
    await act(async () => {
      root.render(
        <QuickSwitch
          items={localItems}
          onPick={vi.fn()}
          onSearchMessages={onSearchMessages}
          onPickMessage={vi.fn()}
          onClose={vi.fn()}
          searchDebounceMs={100}
        />,
      );
    });
    await typeQuery("   ");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(onSearchMessages).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-testid="quick-switch-group"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="quick-switch-messages"]')).toBeNull();
  });

  it("输入关键词经防抖后带着 signal 请求搜索并渲染命中结果", async () => {
    const onSearchMessages = vi.fn(async () => ({
      items: [hit("msg_1", "把报价单发给 Lisa")],
    }));
    await act(async () => {
      root.render(
        <QuickSwitch
          items={localItems}
          onPick={vi.fn()}
          onSearchMessages={onSearchMessages}
          onPickMessage={vi.fn()}
          onClose={vi.fn()}
          searchDebounceMs={100}
        />,
      );
    });

    await typeQuery("  报价单 ");
    expect(onSearchMessages).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(onSearchMessages).toHaveBeenCalledTimes(1);
    expect(onSearchMessages).toHaveBeenCalledWith("报价单", {
      limit: 20,
      signal: expect.any(AbortSignal),
    });
    const messageRows = container.querySelectorAll('[data-testid="quick-switch-message"]');
    expect(messageRows).toHaveLength(1);
    expect(messageRows[0]?.textContent).toContain("把报价单发给 Lisa");
  });

  it("乱序返回的旧请求响应被 AbortSignal 和序号守卫丢弃，不覆盖新查询结果", async () => {
    const calls: Array<{
      query: string;
      signal: AbortSignal;
      req: ReturnType<typeof deferred<MessageSearchResponse>>;
    }> = [];
    const onSearchMessages = vi.fn((query: string, options?: { signal?: AbortSignal }) => {
      const req = deferred<MessageSearchResponse>();
      calls.push({ query, signal: options!.signal!, req });
      return req.promise;
    });

    await act(async () => {
      root.render(
        <QuickSwitch
          items={localItems}
          onPick={vi.fn()}
          onSearchMessages={onSearchMessages}
          onPickMessage={vi.fn()}
          onClose={vi.fn()}
          searchDebounceMs={100}
        />,
      );
    });

    await typeQuery("alpha");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(false);

    await typeQuery("beta");
    expect(calls[0]!.signal.aborted, "输入新词时立刻中止旧请求").toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(calls).toHaveLength(2);

    // 新请求先回来
    await act(async () => {
      calls[1]!.req.resolve({ items: [hit("msg_beta", "beta 最新命中")] });
    });
    expect(container.querySelector('[data-testid="quick-switch-message"]')?.textContent).toContain("beta 最新命中");

    // 即使旧请求的 promise 忽略 signal 晚到并 resolve，也绝不能覆盖当前显示的结果
    await act(async () => {
      calls[0]!.req.resolve({ items: [hit("msg_alpha", "alpha 陈旧结果")] });
    });
    const texts = [...container.querySelectorAll('[data-testid="quick-switch-message"]')].map((n) => n.textContent);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("beta 最新命中");
    expect(texts[0]).not.toContain("alpha 陈旧结果");
  });

  it("关闭面板卸载时中止在途请求且忽略晚到回调", async () => {
    const req = deferred<MessageSearchResponse>();
    let capturedSignal: AbortSignal | undefined;
    const onSearchMessages = vi.fn((_q: string, options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      return req.promise;
    });

    await act(async () => {
      root.render(
        <QuickSwitch
          items={localItems}
          onPick={vi.fn()}
          onSearchMessages={onSearchMessages}
          onPickMessage={vi.fn()}
          onClose={vi.fn()}
          searchDebounceMs={100}
        />,
      );
    });

    await typeQuery("进行中");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      req.resolve({ items: [hit("msg_late", "关掉后才到")] });
    });
  });

  it("超过 100 字的查询不发请求，上下键可从本地项跨进消息结果并用 Enter 选中", async () => {
    const onPickMessage = vi.fn();
    const onSearchMessages = vi.fn(async () => ({
      items: [hit("msg_pick", "小服查完排产")],
    }));

    await act(async () => {
      root.render(
        <QuickSwitch
          items={localItems}
          onPick={vi.fn()}
          onSearchMessages={onSearchMessages}
          onPickMessage={onPickMessage}
          onClose={vi.fn()}
          searchDebounceMs={50}
        />,
      );
    });

    await typeQuery("字".repeat(101));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(onSearchMessages).not.toHaveBeenCalled();

    // 匹配本地 1 项「小服」，同时搜消息命中 1 条
    await typeQuery("小服");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.querySelectorAll('[data-testid="quick-switch-option"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="quick-switch-message"]')).toHaveLength(1);

    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="quick-switch-message"]')?.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onPickMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: "msg_pick" }));
  });
});
