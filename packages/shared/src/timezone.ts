import { z } from "zod";

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

// 拒绝固定偏移写法（+05:30、-08:00 等）；IANA 时区名（含 UTC、US/Eastern、Etc/GMT+8）均以字母开头、只含字母数字下划线加减号及分段斜杠。
const IANA_TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

export function isValidTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 100 || !IANA_TIMEZONE.test(value)) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const TimeZone = z.string().min(1).max(100).refine(isValidTimeZone, { message: "时区不合法" });
export type TimeZone = z.infer<typeof TimeZone>;

export function resolveTimeZone(candidate: string | null | undefined): TimeZone {
  return typeof candidate === "string" && isValidTimeZone(candidate) ? candidate : DEFAULT_TIMEZONE;
}
