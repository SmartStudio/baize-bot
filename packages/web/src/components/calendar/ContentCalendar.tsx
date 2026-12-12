import { useEffect, useRef, useState } from "react";
import { AtSign, BookOpen, CalendarClock, ChevronLeft, ChevronRight, Github, GripVertical, X } from "lucide-react";
import {
  isSchedulableDraftStatus,
  resolveTimeZone,
  type Draft,
  type DraftId,
  type DraftStatus,
  type GroupId,
  type Platform,
  type TimeZone,
} from "@baize/shared";
import { RequestFailed } from "../../api/client.js";
import { PLATFORM, draftText } from "../messages/content.js";
import { browserTimeZone } from "../routines/timezone.js";
import {
  WEEKDAY_LABELS,
  buildMonthDays,
  buildWeekDays,
  calendarRangeLabel,
  clockTextInZone,
  dayKeyOf,
  groupDraftsByDay,
  parseDayKey,
  rescheduleToDay,
  shiftAnchor,
  todayKeyOf,
  zonedWallClockToIso,
  type CalendarDay,
  type CalendarMode,
} from "./calendar-math.js";

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const STATUS_BADGE: Record<DraftStatus, { readonly label: string; readonly tone: string }> = {
  pending: { label: "待确认", tone: "badge-pending" },
  approved: { label: "已批", tone: "badge-accepted" },
  publishing: { label: "发布中", tone: "badge-running" },
  submitting: { label: "发布中", tone: "badge-running" },
  unconfirmed: { label: "待核实", tone: "badge-pending" },
  published: { label: "已发", tone: "badge-accepted" },
  failed: { label: "没发出去", tone: "badge-failed" },
  returned: { label: "已退回", tone: "badge-muted" },
};

const PlatformIcon = ({ platform }: { platform: Platform }) => {
  switch (platform) {
    case "github":
      return <Github size={12} aria-hidden="true" />;
    case "x":
      return <AtSign size={12} aria-hidden="true" />;
    case "xiaohongshu":
      return <BookOpen size={12} aria-hidden="true" />;
  }
};

function parseTimeInput(value: string): { readonly hour: number; readonly minute: number } | null {
  const match = TIME_RE.exec(value);
  if (match === null) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function dayHeaderLabel(day: CalendarDay, mode: CalendarMode): string {
  if (mode === "week" || day.day === 1) return `${day.month}月${day.day}日`;
  return String(day.day);
}

function nearestScheduledDay(drafts: readonly Draft[], todayKey: string, timeZone: TimeZone): string | null {
  const scheduled = drafts
    .filter((draft): draft is Draft & { scheduledAt: string } => draft.scheduledAt !== null)
    .toSorted((left, right) => left.scheduledAt.localeCompare(right.scheduledAt));
  if (scheduled.length === 0) return null;
  const upcoming = scheduled.find((draft) => dayKeyOf(draft.scheduledAt, timeZone) >= todayKey);
  const target = upcoming ?? scheduled.at(-1);
  return target === undefined ? null : dayKeyOf(target.scheduledAt, timeZone);
}

type Props = {
  drafts: readonly Draft[];
  rescheduling: Partial<Record<DraftId, true>>;
  onReschedule: (draftId: DraftId, scheduledAt: string | null) => Promise<void>;
  onOpenGroup?: (groupId: GroupId) => void;
  timeZone?: TimeZone;
  now?: Date;
};

export const ContentCalendar = ({ drafts, rescheduling, onReschedule, onOpenGroup, timeZone, now }: Props) => {
  const tz = resolveTimeZone(timeZone ?? browserTimeZone());
  const todayKey = todayKeyOf(tz, now);
  const [mode, setMode] = useState<CalendarMode>("week");
  const [anchorKey, setAnchorKey] = useState<string>(() => todayKey);
  const [draggingId, setDraggingId] = useState<DraftId | null>(null);
  const [dropTargetDay, setDropTargetDay] = useState<string | null>(null);
  const [editingDraftId, setEditingDraftId] = useState<DraftId | null>(null);
  const [editDate, setEditDate] = useState("");
  const [editTime, setEditTime] = useState("20:00");
  const [error, setError] = useState<string | null>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);

  const activeEditingDraft =
    editingDraftId === null
      ? undefined
      : drafts.find((draft) => draft.id === editingDraftId && isSchedulableDraftStatus(draft.status));
  const editingOpen = activeEditingDraft !== undefined;

  useEffect(() => {
    if (editingOpen) dateInputRef.current?.focus();
  }, [editingOpen, editingDraftId]);

  const days = mode === "week" ? buildWeekDays(anchorKey, todayKey) : buildMonthDays(anchorKey, todayKey);
  const { byDay, unscheduled } = groupDraftsByDay(drafts, tz);
  const schedulableUnscheduled = unscheduled.filter((draft) => isSchedulableDraftStatus(draft.status));

  let inRangeCount = 0;
  let emptyDaysCount = 0;
  for (const day of days) {
    const count = byDay.get(day.key)?.length ?? 0;
    inRangeCount += count;
    if (count === 0 && (mode === "week" || day.inCurrentMonth)) emptyDaysCount += 1;
  }
  const totalScheduledCount = drafts.filter((draft) => draft.scheduledAt !== null).length;
  const outsideCount = Math.max(0, totalScheduledCount - inRangeCount);
  const nearestDay = inRangeCount === 0 && outsideCount > 0 ? nearestScheduledDay(drafts, todayKey, tz) : null;

  const runReschedule = async (draftId: DraftId, nextScheduledAt: string | null): Promise<boolean> => {
    if (rescheduling[draftId]) return false;
    setError(null);
    try {
      await onReschedule(draftId, nextScheduledAt);
      return true;
    } catch (cause) {
      setError(cause instanceof RequestFailed && cause.reason !== null ? cause.reason : "改期没成功，请重试");
      return false;
    }
  };

  const openEditor = (draft: Draft) => {
    if (!isSchedulableDraftStatus(draft.status) || rescheduling[draft.id]) return;
    setError(null);
    setEditingDraftId(draft.id);
    if (draft.scheduledAt !== null) {
      setEditDate(dayKeyOf(draft.scheduledAt, tz));
      setEditTime(clockTextInZone(draft.scheduledAt, tz));
    } else {
      setEditDate(anchorKey);
      setEditTime("20:00");
    }
  };

  const handleDropOnDay = (event: React.DragEvent<HTMLElement>, targetDayKey: string) => {
    event.preventDefault();
    const transferred = event.dataTransfer.getData("text/plain");
    const draftId = transferred !== "" ? transferred : draggingId;
    setDropTargetDay(null);
    setDraggingId(null);
    if (draftId === null) return;
    const draft = drafts.find((item) => item.id === draftId);
    if (draft === undefined || !isSchedulableDraftStatus(draft.status) || rescheduling[draft.id]) return;
    const nextIso = rescheduleToDay(draft.scheduledAt, targetDayKey, tz);
    if (nextIso === draft.scheduledAt) return;
    void runReschedule(draft.id, nextIso).then((ok) => {
      if (ok) setEditingDraftId((current) => (current === draft.id ? null : current));
    });
  };

  const parsedDate = parseDayKey(editDate);
  const parsedTime = parseTimeInput(editTime);
  const editingBusy = activeEditingDraft !== undefined && Boolean(rescheduling[activeEditingDraft.id]);
  const canSubmitEdit = activeEditingDraft !== undefined && parsedDate !== null && parsedTime !== null && !editingBusy;

  const handleEditorSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (activeEditingDraft === undefined || parsedDate === null || parsedTime === null || editingBusy) return;
    const nextIso = zonedWallClockToIso(editDate, parsedTime.hour, parsedTime.minute, tz);
    const ok = await runReschedule(activeEditingDraft.id, nextIso);
    if (ok) setEditingDraftId(null);
  };

  const handleClearSchedule = async () => {
    if (activeEditingDraft === undefined || editingBusy) return;
    const ok = await runReschedule(activeEditingDraft.id, null);
    if (ok) setEditingDraftId(null);
  };

  return (
    <div className="calendar-root" data-testid="content-calendar" data-mode={mode}>
      <div className="calendar-toolbar" data-testid="calendar-toolbar">
        <div className="calendar-nav">
          <button
            type="button"
            className="ghost-button calendar-nav-button"
            data-testid="calendar-prev"
            aria-label={mode === "week" ? "上一周" : "上一月"}
            onClick={() => setAnchorKey((current) => shiftAnchor(current, mode, -1))}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ghost-button calendar-today-button"
            data-testid="calendar-today"
            onClick={() => setAnchorKey(todayKey)}
          >
            今天
          </button>
          <button
            type="button"
            className="ghost-button calendar-nav-button"
            data-testid="calendar-next"
            aria-label={mode === "week" ? "下一周" : "下一月"}
            onClick={() => setAnchorKey((current) => shiftAnchor(current, mode, 1))}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
          <strong className="calendar-range" data-testid="calendar-range">
            {calendarRangeLabel(anchorKey, mode)}
          </strong>
        </div>
        <div className="calendar-controls">
          <span className="calendar-timezone" data-testid="calendar-timezone">
            {tz}
          </span>
          <div className="calendar-segmented" role="group" aria-label="日历周期">
            <button
              type="button"
              className="calendar-seg-btn"
              data-testid="calendar-mode-week"
              aria-pressed={mode === "week"}
              onClick={() => setMode("week")}
            >
              周视图
            </button>
            <button
              type="button"
              className="calendar-seg-btn"
              data-testid="calendar-mode-month"
              aria-pressed={mode === "month"}
              onClick={() => setMode("month")}
            >
              月视图
            </button>
          </div>
        </div>
      </div>

      <div className="calendar-summary" data-testid="calendar-summary">
        <span>
          已排期 {inRangeCount} 条 · 空档 {emptyDaysCount} 天{outsideCount > 0 ? ` · 其他时段 ${outsideCount} 条` : ""}
        </span>
        {nearestDay === null ? null : (
          <button
            type="button"
            className="link-button"
            data-testid="calendar-jump-nearest"
            onClick={() => setAnchorKey(nearestDay)}
          >
            跳到最近排期
          </button>
        )}
      </div>

      {error === null ? null : (
        <div className="calendar-error" role="alert" data-testid="calendar-error">
          <span>{error}</span>
          <button type="button" className="icon-button" aria-label="关闭错误提示" onClick={() => setError(null)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {activeEditingDraft === undefined ? null : (
        <section
          className="calendar-reschedule-panel"
          data-testid="calendar-reschedule-panel"
          aria-label="调整发布时间"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !editingBusy) setEditingDraftId(null);
          }}
        >
          <div className="calendar-reschedule-head">
            <div className="calendar-reschedule-title">
              <span className="calendar-platform" data-platform={activeEditingDraft.platform}>
                <PlatformIcon platform={activeEditingDraft.platform} />
                {PLATFORM[activeEditingDraft.platform]}
              </span>
              <strong>{draftText(activeEditingDraft)}</strong>
              <span className={`badge ${STATUS_BADGE[activeEditingDraft.status].tone}`}>
                {STATUS_BADGE[activeEditingDraft.status].label}
              </span>
            </div>
            {activeEditingDraft.status === "approved" ? (
              <small className="calendar-reschedule-note">改期不会取消已批准状态</small>
            ) : null}
          </div>
          <form className="calendar-reschedule-form" onSubmit={(event) => void handleEditorSubmit(event)}>
            <label className="field calendar-reschedule-field">
              <span>发布日期</span>
              <input
                ref={dateInputRef}
                type="date"
                required
                data-testid="reschedule-date"
                value={editDate}
                disabled={editingBusy}
                onChange={(event) => setEditDate(event.target.value)}
              />
            </label>
            <label className="field calendar-reschedule-field">
              <span>发布时间</span>
              <input
                type="time"
                required
                data-testid="reschedule-time"
                value={editTime}
                disabled={editingBusy}
                onChange={(event) => setEditTime(event.target.value)}
              />
            </label>
            <div className="calendar-reschedule-actions">
              <button
                type="submit"
                className="primary-button"
                data-testid="reschedule-submit"
                disabled={!canSubmitEdit}
              >
                {editingBusy ? "保存中…" : "保存改期"}
              </button>
              {activeEditingDraft.scheduledAt === null ? null : (
                <button
                  type="button"
                  className="ghost-button"
                  data-testid="reschedule-clear"
                  disabled={editingBusy}
                  onClick={() => void handleClearSchedule()}
                >
                  取消定时
                </button>
              )}
              <button
                type="button"
                className="ghost-button"
                data-testid="reschedule-cancel"
                disabled={editingBusy}
                onClick={() => setEditingDraftId(null)}
              >
                取消
              </button>
            </div>
          </form>
        </section>
      )}

      <div className="calendar-grid-scroll">
        <div className="calendar-weekdays" aria-hidden="true">
          {WEEKDAY_LABELS.map((label) => (
            <div className="calendar-weekday" key={label}>
              {label}
            </div>
          ))}
        </div>
        <div className="calendar-grid" data-mode={mode}>
          {days.map((day) => {
            const dayDrafts = byDay.get(day.key) ?? [];
            const empty = dayDrafts.length === 0;
            const isDropTarget = dropTargetDay === day.key;
            return (
              <section
                key={day.key}
                className="calendar-day"
                data-testid="calendar-day"
                data-day={day.key}
                data-empty={empty ? "true" : "false"}
                data-today={day.isToday ? "true" : "false"}
                data-outside={day.inCurrentMonth ? "false" : "true"}
                data-drop-target={isDropTarget ? "true" : "false"}
                aria-label={`${day.month}月${day.day}日 ${WEEKDAY_LABELS[day.weekday] ?? ""}`}
                onDragEnter={(event) => {
                  event.preventDefault();
                  setDropTargetDay(day.key);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropTargetDay !== day.key) setDropTargetDay(day.key);
                }}
                onDragLeave={(event) => {
                  if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
                    return;
                  }
                  setDropTargetDay((current) => (current === day.key ? null : current));
                }}
                onDrop={(event) => handleDropOnDay(event, day.key)}
              >
                <header className="calendar-day-head">
                  <span className="calendar-day-num">{dayHeaderLabel(day, mode)}</span>
                  <span className="calendar-day-weekday">{WEEKDAY_LABELS[day.weekday]}</span>
                  {day.isToday ? <span className="calendar-today-pill">今天</span> : null}
                </header>
                {empty ? (
                  <div className="calendar-empty-slot" data-testid="calendar-empty-slot">
                    {isDropTarget ? "松手改到这天" : "空档"}
                  </div>
                ) : (
                  <div className="calendar-day-list">
                    {dayDrafts.map((draft) => {
                      const schedulable = isSchedulableDraftStatus(draft.status);
                      const busy = Boolean(rescheduling[draft.id]);
                      const statusInfo = STATUS_BADGE[draft.status];
                      const title = draftText(draft);
                      return (
                        <article
                          key={draft.id}
                          className="calendar-draft"
                          data-testid="calendar-draft"
                          data-draft-id={draft.id}
                          data-platform={draft.platform}
                          data-status={draft.status}
                          data-scheduled-at={draft.scheduledAt ?? ""}
                          data-busy={busy ? "true" : "false"}
                          aria-busy={busy}
                          draggable={schedulable && !busy}
                          onDragStart={(event) => {
                            if (!schedulable || busy) {
                              event.preventDefault();
                              return;
                            }
                            setDraggingId(draft.id);
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("text/plain", draft.id);
                          }}
                          onDragEnd={() => {
                            setDraggingId(null);
                            setDropTargetDay(null);
                          }}
                        >
                          <div className="calendar-draft-top">
                            <span className="calendar-platform" data-platform={draft.platform}>
                              {schedulable ? <GripVertical size={12} aria-hidden="true" /> : null}
                              <PlatformIcon platform={draft.platform} />
                              {PLATFORM[draft.platform]}
                            </span>
                            {draft.scheduledAt === null ? null : (
                              <time className="calendar-draft-time" dateTime={draft.scheduledAt}>
                                {clockTextInZone(draft.scheduledAt, tz)}
                              </time>
                            )}
                          </div>
                          <strong className="calendar-draft-title" title={title}>
                            {title}
                          </strong>
                          <div className="calendar-draft-foot">
                            <span className={`badge ${statusInfo.tone}`}>{statusInfo.label}</span>
                            <div className="calendar-draft-actions">
                              {schedulable ? (
                                <button
                                  type="button"
                                  className="calendar-draft-action"
                                  data-testid="calendar-reschedule-trigger"
                                  disabled={busy}
                                  aria-expanded={editingDraftId === draft.id}
                                  aria-label={`改期：${title}`}
                                  onClick={() => openEditor(draft)}
                                >
                                  {busy ? "改期中…" : "改期"}
                                </button>
                              ) : null}
                              {onOpenGroup === undefined ? null : (
                                <button
                                  type="button"
                                  className="calendar-draft-action"
                                  data-testid="calendar-draft-open"
                                  onClick={() => onOpenGroup(draft.groupId)}
                                >
                                  进群
                                </button>
                              )}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>

      {schedulableUnscheduled.length === 0 ? null : (
        <section className="calendar-unscheduled" data-testid="calendar-unscheduled" aria-label="未定时间草稿">
          <div className="calendar-unscheduled-head">
            <CalendarClock size={14} aria-hidden="true" />
            <span>未定时间（{schedulableUnscheduled.length} 条 · 可拖入日历或点排期）</span>
          </div>
          <div className="calendar-unscheduled-list">
            {schedulableUnscheduled.map((draft) => {
              const busy = Boolean(rescheduling[draft.id]);
              const title = draftText(draft);
              return (
                <article
                  key={draft.id}
                  className="calendar-unscheduled-chip"
                  data-testid="calendar-draft"
                  data-draft-id={draft.id}
                  data-platform={draft.platform}
                  data-status={draft.status}
                  data-scheduled-at=""
                  data-busy={busy ? "true" : "false"}
                  aria-busy={busy}
                  draggable={!busy}
                  onDragStart={(event) => {
                    if (busy) {
                      event.preventDefault();
                      return;
                    }
                    setDraggingId(draft.id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", draft.id);
                  }}
                  onDragEnd={() => {
                    setDraggingId(null);
                    setDropTargetDay(null);
                  }}
                >
                  <span className="calendar-platform" data-platform={draft.platform}>
                    <PlatformIcon platform={draft.platform} />
                    {PLATFORM[draft.platform]}
                  </span>
                  <span className="calendar-unscheduled-title">{title}</span>
                  <button
                    type="button"
                    className="calendar-draft-action"
                    data-testid="calendar-reschedule-trigger"
                    disabled={busy}
                    aria-expanded={editingDraftId === draft.id}
                    aria-label={`排期：${title}`}
                    onClick={() => openEditor(draft)}
                  >
                    {busy ? "改期中…" : "排期"}
                  </button>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
