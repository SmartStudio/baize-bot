import { resolveTimeZone, type Draft, type TimeZone } from "@baize/shared";

export type CalendarMode = "week" | "month";

export type CalendarDay = {
  readonly key: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** 0 = 周一, 6 = 周日 */
  readonly weekday: number;
  readonly inCurrentMonth: boolean;
  readonly isToday: boolean;
};

export type WallClockParts = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
};

export const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
export const DEFAULT_DROP_TIME = { hour: 20, minute: 0 } as const;

const DAY_MS = 86_400_000;
const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let cached = formatterCache.get(key);
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, cached);
  }
  return cached;
}

export function formatDayKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseDayKey(
  key: string,
): { readonly year: number; readonly month: number; readonly day: number } | null {
  const match = DAY_KEY_RE.exec(key);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

export function wallClockInZone(instant: Date, timeZone: TimeZone): WallClockParts {
  const formatter = getFormatter("en-US", {
    timeZone: resolveTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(instant)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

export function dayKeyOf(isoTimestamp: string, timeZone: TimeZone): string {
  const parts = wallClockInZone(new Date(isoTimestamp), timeZone);
  return formatDayKey(parts.year, parts.month, parts.day);
}

export function todayKeyOf(timeZone: TimeZone, now = new Date()): string {
  const parts = wallClockInZone(now, timeZone);
  return formatDayKey(parts.year, parts.month, parts.day);
}

export function clockTextInZone(isoTimestamp: string, timeZone: TimeZone): string {
  const formatter = getFormatter("zh-CN", {
    timeZone: resolveTimeZone(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  let hour = "00";
  let minute = "00";
  for (const part of formatter.formatToParts(new Date(isoTimestamp))) {
    if (part.type === "hour") hour = part.value === "24" ? "00" : part.value.padStart(2, "0");
    else if (part.type === "minute") minute = part.value.padStart(2, "0");
  }
  return `${hour}:${minute}`;
}

export function addDays(key: string, delta: number): string {
  const parsed = parseDayKey(key);
  if (parsed === null) throw new Error(`非法的日期键：${key}`);
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day) + delta * DAY_MS);
  return formatDayKey(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

export function weekdayOf(key: string): number {
  const parsed = parseDayKey(key);
  if (parsed === null) throw new Error(`非法的日期键：${key}`);
  return (new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay() + 6) % 7;
}

export function startOfWeekKey(anchorKey: string): string {
  return addDays(anchorKey, -weekdayOf(anchorKey));
}

export function shiftAnchor(anchorKey: string, mode: CalendarMode, direction: -1 | 1): string {
  if (mode === "week") return addDays(anchorKey, direction * 7);
  const parsed = parseDayKey(anchorKey);
  if (parsed === null) throw new Error(`非法的日期键：${anchorKey}`);
  const firstOfNextMonth = new Date(Date.UTC(parsed.year, parsed.month - 1 + direction, 1));
  return formatDayKey(
    firstOfNextMonth.getUTCFullYear(),
    firstOfNextMonth.getUTCMonth() + 1,
    firstOfNextMonth.getUTCDate(),
  );
}

function makeCalendarDay(
  key: string,
  currentMonth: number | null,
  currentYear: number | null,
  todayKey: string,
): CalendarDay {
  const parsed = parseDayKey(key);
  if (parsed === null) throw new Error(`非法的日期键：${key}`);
  return {
    key,
    year: parsed.year,
    month: parsed.month,
    day: parsed.day,
    weekday: weekdayOf(key),
    inCurrentMonth:
      currentMonth === null || currentYear === null
        ? true
        : parsed.month === currentMonth && parsed.year === currentYear,
    isToday: key === todayKey,
  };
}

export function buildWeekDays(anchorKey: string, todayKey: string): CalendarDay[] {
  const start = startOfWeekKey(anchorKey);
  return Array.from({ length: 7 }, (_, offset) => makeCalendarDay(addDays(start, offset), null, null, todayKey));
}

export function buildMonthDays(anchorKey: string, todayKey: string): CalendarDay[] {
  const parsed = parseDayKey(anchorKey);
  if (parsed === null) throw new Error(`非法的日期键：${anchorKey}`);
  const firstOfMonth = formatDayKey(parsed.year, parsed.month, 1);
  const gridStart = addDays(firstOfMonth, -weekdayOf(firstOfMonth));
  const lastOfMonthDate = new Date(Date.UTC(parsed.year, parsed.month, 0));
  const lastOfMonth = formatDayKey(
    lastOfMonthDate.getUTCFullYear(),
    lastOfMonthDate.getUTCMonth() + 1,
    lastOfMonthDate.getUTCDate(),
  );
  const gridEnd = addDays(lastOfMonth, 6 - weekdayOf(lastOfMonth));
  const days: CalendarDay[] = [];
  for (let key = gridStart; key <= gridEnd; key = addDays(key, 1)) {
    days.push(makeCalendarDay(key, parsed.month, parsed.year, todayKey));
  }
  return days;
}

function utcOffsetMs(instantMs: number, timeZone: TimeZone): number {
  const parts = wallClockInZone(new Date(instantMs), timeZone);
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wallAsUtc - Math.floor(instantMs / 1000) * 1000;
}

export function zonedWallClockToIso(targetDayKey: string, hour: number, minute: number, timeZone: TimeZone): string {
  const parsed = parseDayKey(targetDayKey);
  if (parsed === null) throw new Error(`非法的日期键：${targetDayKey}`);
  const tz = resolveTimeZone(timeZone);
  const targetWallUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day, hour, minute, 0);
  const approxMs = targetWallUtc - utcOffsetMs(targetWallUtc, tz);
  let candidate = targetWallUtc - utcOffsetMs(approxMs - 6 * 3_600_000, tz);
  const visited = new Set<number>();

  for (let step = 0; step < 4; step += 1) {
    const parts = wallClockInZone(new Date(candidate), tz);
    const observedWallUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
    const diffMs = targetWallUtc - observedWallUtc;
    if (diffMs === 0) return new Date(candidate).toISOString();
    if (visited.has(candidate)) {
      return new Date(Math.max(...visited)).toISOString();
    }
    visited.add(candidate);
    candidate += diffMs;
  }
  return new Date(candidate).toISOString();
}

export function sameInstant(left: string | null, right: string | null): boolean {
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  return Date.parse(left) === Date.parse(right);
}

export function isUnchangedWallClock(
  currentScheduledAt: string | null,
  dateKey: string,
  timeText: string,
  timeZone: TimeZone,
): boolean {
  if (currentScheduledAt === null) return false;
  const tz = resolveTimeZone(timeZone);
  return dayKeyOf(currentScheduledAt, tz) === dateKey && clockTextInZone(currentScheduledAt, tz) === timeText;
}

export function calendarRangeBounds(
  days: readonly CalendarDay[],
  timeZone: TimeZone,
): { readonly from: string; readonly to: string } {
  const tz = resolveTimeZone(timeZone);
  const first = days[0];
  const last = days.at(-1);
  if (first === undefined || last === undefined) {
    const today = todayKeyOf(tz);
    const from = zonedWallClockToIso(today, 0, 0, tz);
    const afterEnd = zonedWallClockToIso(addDays(today, 1), 0, 0, tz);
    return { from, to: new Date(Date.parse(afterEnd) - 1).toISOString() };
  }
  const from = zonedWallClockToIso(first.key, 0, 0, tz);
  const afterEnd = zonedWallClockToIso(addDays(last.key, 1), 0, 0, tz);
  return { from, to: new Date(Date.parse(afterEnd) - 1).toISOString() };
}

export function rescheduleToDay(
  currentScheduledAt: string | null,
  targetDayKey: string,
  timeZone: TimeZone,
  defaultTime: { readonly hour: number; readonly minute: number } = DEFAULT_DROP_TIME,
): string {
  const tz = resolveTimeZone(timeZone);
  if (currentScheduledAt === null) {
    return zonedWallClockToIso(targetDayKey, defaultTime.hour, defaultTime.minute, tz);
  }
  if (dayKeyOf(currentScheduledAt, tz) === targetDayKey) return currentScheduledAt;
  const parts = wallClockInZone(new Date(currentScheduledAt), tz);
  return zonedWallClockToIso(targetDayKey, parts.hour, parts.minute, tz);
}

export function calendarRangeLabel(anchorKey: string, mode: CalendarMode): string {
  const parsed = parseDayKey(anchorKey);
  if (parsed === null) throw new Error(`非法的日期键：${anchorKey}`);
  if (mode === "month") return `${parsed.year}年${parsed.month}月`;
  const days = buildWeekDays(anchorKey, anchorKey);
  const first = days[0];
  const last = days.at(-1);
  if (first === undefined || last === undefined) return `${parsed.year}年${parsed.month}月`;
  if (first.year === last.year && first.month === last.month) {
    return `${first.year}年${first.month}月${first.day}日 - ${last.day}日`;
  }
  if (first.year === last.year) {
    return `${first.year}年${first.month}月${first.day}日 - ${last.month}月${last.day}日`;
  }
  return `${first.year}年${first.month}月${first.day}日 - ${last.year}年${last.month}月${last.day}日`;
}

export function groupDraftsByDay(
  drafts: readonly Draft[],
  timeZone: TimeZone,
): {
  readonly byDay: ReadonlyMap<string, readonly Draft[]>;
  readonly unscheduled: readonly Draft[];
} {
  const tz = resolveTimeZone(timeZone);
  const buckets = new Map<string, Draft[]>();
  const unscheduled: Draft[] = [];
  for (const draft of drafts) {
    if (draft.scheduledAt === null) {
      unscheduled.push(draft);
      continue;
    }
    const key = dayKeyOf(draft.scheduledAt, tz);
    const list = buckets.get(key);
    if (list === undefined) buckets.set(key, [draft]);
    else list.push(draft);
  }
  for (const [key, list] of buckets) {
    buckets.set(
      key,
      list.toSorted(
        (left, right) =>
          (left.scheduledAt ?? "").localeCompare(right.scheduledAt ?? "") || left.id.localeCompare(right.id),
      ),
    );
  }
  return { byDay: buckets, unscheduled };
}
