import { DEFAULT_TIMEZONE, isValidTimeZone, resolveTimeZone, type TimeZone } from "@baize/shared";

export type TimeZoneOption = { readonly value: TimeZone; readonly label: string };

export const COMMON_TIMEZONES: readonly TimeZoneOption[] = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai (北京/上海)" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong (香港)" },
  { value: "Asia/Taipei", label: "Asia/Taipei (台北)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (东京)" },
  { value: "Asia/Seoul", label: "Asia/Seoul (首尔)" },
  { value: "Asia/Singapore", label: "Asia/Singapore (新加坡)" },
  { value: "Australia/Sydney", label: "Australia/Sydney (悉尼)" },
  { value: "Europe/London", label: "Europe/London (伦敦)" },
  { value: "Europe/Berlin", label: "Europe/Berlin (柏林)" },
  { value: "Europe/Paris", label: "Europe/Paris (巴黎)" },
  { value: "America/New_York", label: "America/New_York (美东/纽约)" },
  { value: "America/Chicago", label: "America/Chicago (美中/芝加哥)" },
  { value: "America/Denver", label: "America/Denver (山地/丹佛)" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles (美西/洛杉矶)" },
  { value: "UTC", label: "UTC (协调世界时)" },
];

export function browserTimeZone(): TimeZone {
  try {
    return resolveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function timeZoneOptionsOf(current: TimeZone, local: TimeZone = browserTimeZone()): readonly TimeZoneOption[] {
  const seen = new Set(COMMON_TIMEZONES.map((option) => option.value));
  const extra: TimeZoneOption[] = [];
  for (const candidate of [local, current]) {
    if (isValidTimeZone(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      extra.push({ value: candidate, label: candidate });
    }
  }
  return [...COMMON_TIMEZONES, ...extra];
}
