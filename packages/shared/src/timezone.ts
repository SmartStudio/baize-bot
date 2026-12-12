import { z } from "zod";

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

export function isValidTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 100 || value.trim() !== value) return false;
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
