import { afterEach, describe, expect, it, vi } from "vitest";
import { browserTimeZone, timeZoneOptionsOf } from "./timezone.js";

describe("routine timezone helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("browserTimeZone 返回浏览器有效时区，非法或异常时回退 Asia/Shanghai", () => {
    const original = Intl.DateTimeFormat;
    const spy = vi.spyOn(Intl, "DateTimeFormat");
    spy.mockImplementation(function (locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      if (options?.timeZone !== undefined) return new original(locale, options);
      return { resolvedOptions: () => ({ timeZone: "America/New_York" }) } as unknown as Intl.DateTimeFormat;
    });
    expect(browserTimeZone()).toBe("America/New_York");

    spy.mockImplementation(function (locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      if (options?.timeZone !== undefined) return new original(locale, options);
      return { resolvedOptions: () => ({ timeZone: "Not/A_Zone" }) } as unknown as Intl.DateTimeFormat;
    });
    expect(browserTimeZone()).toBe("Asia/Shanghai");

    spy.mockImplementation(function () {
      throw new Error("no intl");
    });
    expect(browserTimeZone()).toBe("Asia/Shanghai");
  });

  it("timeZoneOptionsOf 会把不在预设里的有效时区补进去且不去重失控", () => {
    const options = timeZoneOptionsOf("Asia/Kolkata", "Pacific/Auckland");
    const values = options.map((option) => option.value);
    expect(values).toContain("Asia/Shanghai");
    expect(values).toContain("America/New_York");
    expect(values).toContain("Asia/Kolkata");
    expect(values).toContain("Pacific/Auckland");
    expect(new Set(values).size).toBe(values.length);
  });
});
