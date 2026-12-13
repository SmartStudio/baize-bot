// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Draft, DraftId } from "@baize/shared";
import type { Seq } from "../../state/stamped.js";
import { ContentCalendar } from "./ContentCalendar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDraft(overrides: Omit<Partial<Draft>, "id"> & { id: string; scheduledAt: string | null }): Draft {
  return Draft.parse({
    id: DraftId.parse(overrides.id),
    groupId: overrides.groupId ?? "grp_1",
    botId: overrides.botId ?? "bot_1",
    planId: overrides.planId ?? null,
    accountId: overrides.accountId ?? "acc_1",
    platform: overrides.platform ?? "x",
    content: overrides.content ?? { kind: "post", title: "日历单测", text: "正文内容", images: [], github: null },
    scheduledAt: overrides.scheduledAt,
    status: overrides.status ?? "approved",
    edits: overrides.edits ?? [],
    failure: overrides.failure ?? null,
    createdAt: overrides.createdAt ?? "2026-10-20T00:00:00.000Z",
    decidedAt: overrides.status === "pending" ? null : (overrides.decidedAt ?? "2026-10-20T01:00:00.000Z"),
  });
}

describe("ContentCalendar", () => {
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

  it("夏令时回拨日打开第二次 01:30 后未改动表单直接保存，不发出改期请求且保留原 UTC 时刻", () => {
    const second0130 = "2026-11-01T06:30:00.000Z";
    const draft = makeDraft({ id: "draft_dst_fallback", status: "approved", scheduledAt: second0130 });
    const onReschedule = vi.fn(() => Promise.resolve());

    act(() => {
      root.render(
        <ContentCalendar
          drafts={[draft]}
          rescheduling={{}}
          onReschedule={onReschedule}
          timeZone="America/New_York"
          now={new Date("2026-11-01T12:00:00.000Z")}
        />,
      );
    });

    const card = host.querySelector<HTMLElement>('[data-draft-id="draft_dst_fallback"]');
    expect(card?.getAttribute("data-scheduled-at")).toBe(second0130);

    const trigger = card?.querySelector<HTMLButtonElement>('[data-testid="calendar-reschedule-trigger"]');
    expect(trigger).not.toBeNull();
    act(() => trigger?.click());

    const dateInput = host.querySelector<HTMLInputElement>('[data-testid="reschedule-date"]');
    const timeInput = host.querySelector<HTMLInputElement>('[data-testid="reschedule-time"]');
    expect(dateInput?.value).toBe("2026-11-01");
    expect(timeInput?.value).toBe("01:30");

    const form = host.querySelector<HTMLFormElement>(".calendar-reschedule-form");
    expect(form).not.toBeNull();
    act(() => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onReschedule).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="calendar-reschedule-panel"]')).toBeNull();
    expect(host.querySelector('[data-draft-id="draft_dst_fallback"]')?.getAttribute("data-scheduled-at")).toBe(
      second0130,
    );
  });

  it("已批准草稿的改期面板不展示取消定时按钮，待确认草稿允许取消定时", () => {
    const approvedDraft = makeDraft({
      id: "draft_approved_only",
      status: "approved",
      scheduledAt: "2026-11-02T14:00:00.000Z",
    });
    const pendingDraft = makeDraft({
      id: "draft_pending_clearable",
      status: "pending",
      scheduledAt: "2026-11-03T14:00:00.000Z",
    });

    act(() => {
      root.render(
        <ContentCalendar
          drafts={[approvedDraft, pendingDraft]}
          rescheduling={{}}
          onReschedule={vi.fn(() => Promise.resolve())}
          timeZone="Asia/Shanghai"
          now={new Date("2026-11-02T12:00:00.000Z")}
        />,
      );
    });

    const approvedTrigger = host.querySelector<HTMLButtonElement>(
      '[data-draft-id="draft_approved_only"] [data-testid="calendar-reschedule-trigger"]',
    );
    act(() => approvedTrigger?.click());
    expect(host.querySelector('[data-testid="calendar-reschedule-panel"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="reschedule-clear"]')).toBeNull();

    const pendingTrigger = host.querySelector<HTMLButtonElement>(
      '[data-draft-id="draft_pending_clearable"] [data-testid="calendar-reschedule-trigger"]',
    );
    act(() => pendingTrigger?.click());
    expect(host.querySelector('[data-testid="reschedule-clear"]')).not.toBeNull();
  });

  it("权威范围查询省略窗口内陈旧草稿时将其剔除，同时保留晚于范围查询序号的新推送草稿", async () => {
    const staleDraft = makeDraft({
      id: "draft_stale_in_range",
      status: "approved",
      scheduledAt: "2026-11-02T02:00:00.000Z",
    });
    const freshDraft = makeDraft({
      id: "draft_fresh_after_range",
      status: "approved",
      scheduledAt: "2026-11-03T02:00:00.000Z",
    });

    await act(async () => {
      root.render(
        <ContentCalendar
          drafts={[]}
          liveDrafts={{
            [staleDraft.id]: staleDraft,
            [freshDraft.id]: freshDraft,
          }}
          liveStamps={{
            [staleDraft.id]: 5 as Seq,
            [freshDraft.id]: 11 as Seq,
          }}
          onLoadRange={() => Promise.resolve({ drafts: [], truncated: false, seq: 10 as Seq })}
          rescheduling={{}}
          onReschedule={vi.fn(() => Promise.resolve())}
          timeZone="Asia/Shanghai"
          now={new Date("2026-11-02T12:00:00.000Z")}
        />,
      );
    });

    expect(host.querySelector('[data-draft-id="draft_stale_in_range"]')).toBeNull();
    expect(host.querySelector('[data-draft-id="draft_fresh_after_range"]')).not.toBeNull();
  });
});
