import { DEFAULT_TIMEZONE, isValidTimeZone } from "@baize/shared";
import { Cron } from "croner";

const DST_WINDOW_MS = 3 * 60 * 60 * 1000;
const MAX_DST_STEPS = 1000;

function cronOptions(timezone: string) {
  if (!isValidTimeZone(timezone)) return null;
  return { mode: "5-part" as const, timezone };
}

function utcOffsetMinutes(formatter: Intl.DateTimeFormat, date: Date): number {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(date)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/** 检测参考时刻前后 3 小时窗口内是否存在时区偏移切换，涵盖 2 小时以内的夏令时拨钟与重入窗口。 */
function isNearDstTransition(date: Date, timezone: string): boolean {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const at = utcOffsetMinutes(formatter, date);
  const before = utcOffsetMinutes(formatter, new Date(date.getTime() - DST_WINDOW_MS));
  const after = utcOffsetMinutes(formatter, new Date(date.getTime() + DST_WINDOW_MS));
  return at !== before || at !== after;
}

/** 解得开、而且今后还会响。「2 月 30 号」这种解得开但永远不到点的，收下来只是一条永远不跑的例行任务。 */
export function isValidCron(expr: string, timezone: string = DEFAULT_TIMEZONE): boolean {
  const options = cronOptions(timezone);
  if (options === null) return false;
  try {
    return new Cron(expr, options).nextRun() !== null;
  } catch {
    return false;
  }
}

export function nextMoment(expr: string, after: Date, timezone: string = DEFAULT_TIMEZONE): Date | null {
  const options = cronOptions(timezone);
  if (options === null || Number.isNaN(after.getTime())) return null;
  try {
    const cron = new Cron(expr, options);
    if (!isNearDstTransition(after, timezone)) {
      const next = cron.nextRun(after);
      if (next === null || next.getTime() > after.getTime()) return next;
    }
    // 夏令时回拨的重复小时内，croner.nextRun(after) 可能倒退到首次出现的旧时刻；从窗口起点单向步进保证结果严格晚于 after。
    let cursor = new Date(after.getTime() - DST_WINDOW_MS);
    for (let step = 0; step < MAX_DST_STEPS; step += 1) {
      const candidate = cron.nextRun(cursor);
      if (candidate === null) return null;
      if (candidate.getTime() > after.getTime()) return candidate;
      cursor = candidate.getTime() > cursor.getTime() ? candidate : new Date(cursor.getTime() + 60_000);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * `after` 之后、`now` 之前（含）最晚的那个 cron 时刻，没有就是 null。
 *
 * 取最晚的那一个而不是最早的：停机三小时再起来，每分钟跑的例行任务只补这一刻，不把错过的 180 次排队跑一遍。
 * croner 的 `previousRuns` 先把参考时刻截到整秒再取严格早于它的那一个，所以参考时刻往后推一秒，
 * 恰好落在整分上的 `now` 自己才算数；五段 cron 的时刻都在整分上，推一秒不会跨到下一个。
 *
 * 夏令时回拨的重复小时内，croner.previousRuns 会在重复区间内退回到上一天，
 * 因此窗口内改从 windowStart 沿 nextRun 正向扫描至 now，若窗口内无命中再从 windowStart 之前调用 previousRuns。
 */
export function dueMoment(expr: string, after: Date, now: Date, timezone: string = DEFAULT_TIMEZONE): Date | null {
  const options = cronOptions(timezone);
  if (
    options === null ||
    Number.isNaN(after.getTime()) ||
    Number.isNaN(now.getTime()) ||
    now.getTime() <= after.getTime()
  ) {
    return null;
  }
  try {
    const cron = new Cron(expr, options);
    if (!isNearDstTransition(now, timezone)) {
      const [latest] = cron.previousRuns(1, new Date(now.getTime() + 1000));
      if (latest === undefined || latest.getTime() > now.getTime()) return null;
      return latest.getTime() > after.getTime() ? latest : null;
    }
    const windowStart = new Date(now.getTime() - DST_WINDOW_MS);
    let cursor = windowStart;
    let latestInWindow: Date | null = null;
    for (let step = 0; step < MAX_DST_STEPS; step += 1) {
      const candidate = cron.nextRun(cursor);
      if (candidate === null || candidate.getTime() > now.getTime()) break;
      if (candidate.getTime() <= cursor.getTime()) {
        cursor = new Date(cursor.getTime() + 60_000);
        continue;
      }
      latestInWindow = candidate;
      cursor = candidate;
    }
    if (latestInWindow !== null) {
      return latestInWindow.getTime() > after.getTime() ? latestInWindow : null;
    }
    const [latest] = cron.previousRuns(1, new Date(windowStart.getTime() + 1000));
    if (latest === undefined || latest.getTime() > now.getTime()) return null;
    return latest.getTime() > after.getTime() ? latest : null;
  } catch {
    return null;
  }
}
