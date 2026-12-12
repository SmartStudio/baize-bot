import { describe, expect, it } from "vitest";
import { dueMoment, isValidCron, nextMoment } from "../src/routines/cron.js";

describe("cron 时区与合法性", () => {
  it("isValidCron 校验 5 段 cron 和 IANA 时区，非法时区返回 false 不抛错", () => {
    expect(isValidCron("0 9 * * *")).toBe(true);
    expect(isValidCron("0 9 * * *", "Asia/Shanghai")).toBe(true);
    expect(isValidCron("0 9 * * *", "UTC")).toBe(true);
    expect(isValidCron("0 9 * * *", "US/Eastern")).toBe(true);
    expect(isValidCron("0 9 * * *", "America/New_York")).toBe(true);

    expect(isValidCron("0 0 9 * * *")).toBe(false);
    expect(isValidCron("0 0 30 2 *")).toBe(false);
    expect(isValidCron("not-a-cron")).toBe(false);

    expect(isValidCron("0 9 * * *", "Not/A_Zone")).toBe(false);
    expect(isValidCron("0 9 * * *", "")).toBe(false);
    expect(isValidCron("0 9 * * *", "+05:30")).toBe(false);
    expect(isValidCron("0 9 * * *", "-08:00")).toBe(false);
    expect(isValidCron("0 9 * * *", "+00:00")).toBe(false);
    expect(isValidCron("0 9 * * *", "UTC+8")).toBe(false);
    expect(isValidCron("0 9 * * *", "  ")).toBe(false);
  });

  it("nextMoment 按指定时区算下一个整分时刻，非法时区返回 null", () => {
    const start = new Date("2030-01-01T00:00:00.000Z");
    expect(nextMoment("0 9 * * *", start)?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "Asia/Shanghai")?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "UTC")?.toISOString()).toBe("2030-01-01T09:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "US/Eastern")?.toISOString()).toBe("2030-01-01T14:00:00.000Z");
    expect(nextMoment("0 9 * * *", start, "America/New_York")?.toISOString()).toBe("2030-01-01T14:00:00.000Z");

    const summer = new Date("2030-07-01T00:00:00.000Z");
    expect(nextMoment("0 9 * * *", summer, "America/New_York")?.toISOString()).toBe("2030-07-01T13:00:00.000Z");

    expect(nextMoment("0 9 * * *", start, "Not/A_Zone")).toBeNull();
    expect(nextMoment("0 9 * * *", start, "+05:30")).toBeNull();
    expect(nextMoment("0 9 * * *", start, "-08:00")).toBeNull();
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
      dueMoment("0 9 * * *", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), "+05:30"),
    ).toBeNull();
    expect(
      dueMoment("0 9 * * *", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), ""),
    ).toBeNull();
    expect(
      dueMoment("bad cron", new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T10:00:00.000Z"), "UTC"),
    ).toBeNull();
  });

  it("DST 回拨重复小时与春季跳过小时内 nextMoment 和 dueMoment 保持单调一致", () => {
    const tz = "America/New_York";
    const t0400 = new Date("2030-11-03T04:00:00.000Z");
    const t0530 = new Date("2030-11-03T05:30:00.000Z");
    const t0600 = new Date("2030-11-03T06:00:00.000Z");
    const t0630 = new Date("2030-11-03T06:30:00.000Z");
    const t0700 = new Date("2030-11-03T07:00:00.000Z");

    // 重复小时 01:30（首次 05:30Z EDT、第二次 06:30Z EST）：只认首次 05:30Z，且 nextMoment 永远严格晚于 after。
    expect(nextMoment("30 1 * * *", t0400, tz)?.toISOString()).toBe("2030-11-03T05:30:00.000Z");
    for (const after of [t0530, t0600, t0630, t0700]) {
      expect(nextMoment("30 1 * * *", after, tz)?.toISOString(), after.toISOString()).toBe("2030-11-04T06:30:00.000Z");
    }

    // 游标还在 04:00Z 时，无论调度器在 05:30Z、06:00Z、06:30Z 还是 07:00Z 醒来都应认出 05:30Z 到点。
    expect(dueMoment("30 1 * * *", t0400, t0400, tz)).toBeNull();
    for (const now of [t0530, t0600, t0630, t0700]) {
      expect(dueMoment("30 1 * * *", t0400, now, tz)?.toISOString(), now.toISOString()).toBe(
        "2030-11-03T05:30:00.000Z",
      );
    }

    // 认领 05:30Z 后游标推到 05:30Z，同一个重复小时里不能再触发第二次。
    for (const now of [t0530, t0600, t0630, t0700]) {
      expect(dueMoment("30 1 * * *", t0530, now, tz), now.toISOString()).toBeNull();
    }

    // 每分钟 cron 在回拨重入边界 06:00Z 时，nextMoment 不能退回 05:01Z，dueMoment 不能丢掉 05:59Z。
    expect(nextMoment("* * * * *", t0600, tz)?.toISOString()).toBe("2030-11-03T07:00:00.000Z");
    expect(dueMoment("* * * * *", t0400, t0600, tz)?.toISOString()).toBe("2030-11-03T05:59:00.000Z");
    expect(dueMoment("* * * * *", new Date("2030-11-03T05:59:00.000Z"), t0630, tz)).toBeNull();

    // 春季拨快跳过 02:30（2030-03-10 07:00Z 跳到 03:00 EDT，croner 落到 07:30Z）。
    expect(nextMoment("30 2 * * *", new Date("2030-03-10T07:00:00.000Z"), tz)?.toISOString()).toBe(
      "2030-03-10T07:30:00.000Z",
    );
    expect(
      dueMoment(
        "30 2 * * *",
        new Date("2030-03-09T00:00:00.000Z"),
        new Date("2030-03-10T07:00:00.000Z"),
        tz,
      )?.toISOString(),
    ).toBe("2030-03-09T07:30:00.000Z");
    expect(
      dueMoment(
        "30 2 * * *",
        new Date("2030-03-10T07:00:00.000Z"),
        new Date("2030-03-10T07:30:00.000Z"),
        tz,
      )?.toISOString(),
    ).toBe("2030-03-10T07:30:00.000Z");

    // 稀疏 cron（窗口内无命中时）在 DST 边界仍能回退找到更早的上一次命中。
    expect(dueMoment("0 9 1 1 *", new Date("2030-01-01T00:00:00.000Z"), t0600, tz)?.toISOString()).toBe(
      "2030-01-01T14:00:00.000Z",
    );
  });

  it("离开 DST 窗口后 dueMoment 仍与 nextMoment 保持一致，不因 previousRuns 倒排丢失命中", () => {
    const tz = "Pacific/Chatham";
    const expr = "15,45 1,3 * * *";
    const after = new Date("2030-09-28T14:00:00.000Z");

    expect(nextMoment(expr, after, tz)?.toISOString()).toBe("2030-09-28T14:30:00.000Z");

    for (const t of [
      "2030-09-28T14:30:00.000Z",
      "2030-09-28T16:59:59.000Z",
      "2030-09-28T17:00:00.000Z",
      "2030-09-28T17:17:00.000Z",
      "2030-09-28T20:00:00.000Z",
      "2030-09-29T11:29:59.000Z",
    ]) {
      expect(dueMoment(expr, after, new Date(t), tz)?.toISOString(), t).toBe("2030-09-28T14:30:00.000Z");
    }

    expect(dueMoment(expr, after, new Date("2030-09-29T11:30:00.000Z"), tz)?.toISOString()).toBe(
      "2030-09-29T11:30:00.000Z",
    );

    const advancedAfter = new Date("2030-09-28T14:30:00.000Z");
    expect(dueMoment(expr, advancedAfter, new Date("2030-09-28T17:00:00.000Z"), tz)).toBeNull();
    expect(dueMoment(expr, advancedAfter, new Date("2030-09-28T20:00:00.000Z"), tz)).toBeNull();

    // 长停机跨越 DST 拨快与多日空窗时，只落到最近已发生的整分。
    const longAfter = new Date("2030-09-20T00:00:00.000Z");
    expect(dueMoment("15,45 3 * * *", longAfter, new Date("2030-09-28T14:15:00.000Z"), tz)?.toISOString()).toBe(
      "2030-09-27T15:00:00.000Z",
    );
    expect(dueMoment("15,45 3 * * *", longAfter, new Date("2030-09-28T14:30:00.000Z"), tz)?.toISOString()).toBe(
      "2030-09-28T14:30:00.000Z",
    );
    expect(dueMoment("15,45 3 * * *", longAfter, new Date("2030-09-28T20:00:00.000Z"), tz)?.toISOString()).toBe(
      "2030-09-28T14:30:00.000Z",
    );

    // 跨年 * * * * * 长停机也能经二分搜索快速对齐到 DST 边界前后的最后一次命中。
    expect(
      dueMoment(
        "* * * * *",
        new Date("2029-01-01T00:00:00.000Z"),
        new Date("2030-11-03T06:30:00.000Z"),
        "America/New_York",
      )?.toISOString(),
    ).toBe("2030-11-03T05:59:00.000Z");
    expect(
      dueMoment(
        "* * * * *",
        new Date("2029-01-01T00:00:00.000Z"),
        new Date("2030-09-28T17:17:00.000Z"),
        "Pacific/Chatham",
      )?.toISOString(),
    ).toBe("2030-09-28T17:17:00.000Z");
  });
});
