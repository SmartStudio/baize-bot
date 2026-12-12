import { describe, expect, it } from "vitest";
import { dueMoment, isValidCron, nextMoment } from "../src/routines/cron.js";

describe("cron 时区与合法性", () => {
  it("isValidCron 校验 5 段 cron 和 IANA 时区，非法时区返回 false 不抛错", () => {
    expect(isValidCron("0 9 * * *")).toBe(true);
    expect(isValidCron("0 9 * * *", "Asia/Shanghai")).toBe(true);
    expect(isValidCron("0 9 * * *", "UTC")).toBe(true);
    expect(isValidCron("0 9 * * *", "America/New_York")).toBe(true);

    expect(isValidCron("0 0 9 * * *")).toBe(false);
    expect(isValidCron("0 0 30 2 *")).toBe(false);
    expect(isValidCron("not-a-cron")).toBe(false);

    expect(isValidCron("0 9 * * *", "Not/A_Zone")).toBe(false);
    expect(isValidCron("0 9 * * *", "")).toBe(false);
    expect(isValidCron("0 9 * * *", "UTC+8")).toBe(false);
    expect(isValidCron("0 9 * * *", "  ")).toBe(false);
  });

  it("nextMoment 按指定时区算下一个整分时刻，非法时区返回 null", () => {
    const start = new Date("2030-01-01T00:00:00.000Z");
    expect(nextMoment("0 9 * * *", start)?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "Asia/Shanghai")?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "UTC")?.toISOString()).toBe("2030-01-01T09:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "America/New_York")?.toISOString()).toBe("2030-01-01T14:00:00.000Z");

    const summer = new Date("2030-07-01T00:00:00.000Z");
    expect(nextMoment("0 9 * * *", summer, "America/New_York")?.toISOString()).toBe("2030-07-01T13:00:00.000Z");

    expect(nextMoment("0 9 * * *", start, "Not/A_Zone")).toBeNull();
    expect(nextMoment("0 9 * * *", start, "")).toBeNull();
  });

  it("dueMoment 严格按时区判定到点时刻与 DST 切换", () => {
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-01-01T00:00:00.000Z"),
        new Date("2030-01-01T00:59:59.000Z"),
        "Asia/Shanghai",
      ),
    ).toBeNull();
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-01-01T00:00:00.000Z"),
        new Date("2030-01-01T01:00:00.000Z"),
        "Asia/Shanghai",
      )?.toISOString(),
    ).toBe("2030-01-01T01:00:00.000Z");

    expect(
      dueMoment("0 9 * * *", new Date("2030-01-01T08:00:00.000Z"), new Date("2030-01-01T08:59:59.000Z"), "UTC"),
    ).toBeNull();
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-01-01T08:00:00.000Z"),
        new Date("2030-01-01T09:00:00.000Z"),
        "UTC",
      )?.toISOString(),
    ).toBe("2030-01-01T09:00:00.000Z");

    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-01-01T13:00:00.000Z"),
        new Date("2030-01-01T13:59:59.000Z"),
        "America/New_York",
      ),
    ).toBeNull();
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-01-01T13:00:00.000Z"),
        new Date("2030-01-01T14:00:00.000Z"),
        "America/New_York",
      )?.toISOString(),
    ).toBe("2030-01-01T14:00:00.000Z");

    // DST 春季拨快：America/New_York 在 2030-03-10 07:00Z 从 02:00 EST 跳到 03:00 EDT，09:00 EDT 是 13:00Z。
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-03-10T12:00:00.000Z"),
        new Date("2030-03-10T12:59:59.000Z"),
        "America/New_York",
      ),
    ).toBeNull();
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-03-10T12:00:00.000Z"),
        new Date("2030-03-10T13:00:00.000Z"),
        "America/New_York",
      )?.toISOString(),
    ).toBe("2030-03-10T13:00:00.000Z");
    expect(nextMoment("30 2 * * *", new Date("2030-03-10T06:00:00.000Z"), "America/New_York")?.toISOString()).toBe(
      "2030-03-10T07:30:00.000Z",
    );

    // DST 秋季拨慢：America/New_York 在 2030-11-03 06:00Z 从 02:00 EDT 退回 01:00 EST，09:00 EST 是 14:00Z。
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-11-03T12:00:00.000Z"),
        new Date("2030-11-03T13:00:00.000Z"),
        "America/New_York",
      ),
    ).toBeNull();
    expect(
      dueMoment(
        "0 9 * * *",
        new Date("2030-11-03T12:00:00.000Z"),
        new Date("2030-11-03T14:00:00.000Z"),
        "America/New_York",
      )?.toISOString(),
    ).toBe("2030-11-03T14:00:00.000Z");

    expect(
      dueMoment("0 9 * * *", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), "Not/A_Zone"),
    ).toBeNull();
    expect(
      dueMoment("0 9 * * *", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), ""),
    ).toBeNull();
    expect(
      dueMoment("bad cron", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), "UTC"),
    ).toBeNull();
  });
});
