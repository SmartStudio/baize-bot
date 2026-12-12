import { describe, expect, it } from "vitest";
import { Draft } from "@baize/shared";
import {
  buildMonthDays,
  buildWeekDays,
  calendarRangeBounds,
  calendarRangeLabel,
  clockTextInZone,
  dayKeyOf,
  groupDraftsByDay,
  isUnchangedWallClock,
  rescheduleToDay,
  sameInstant,
  shiftAnchor,
  todayKeyOf,
  zonedWallClockToIso,
} from "./calendar-math.js";

const makeDraft = (input: {
  id: string;
  platform: Draft["platform"];
  status?: Draft["status"];
  scheduledAt: string | null;
}): Draft =>
  Draft.parse({
    id: input.id,
    groupId: "grp_1",
    botId: "bot_1",
    planId: null,
    accountId: "acc_1",
    platform: input.platform,
    content: { kind: "post", title: input.id, text: `正文 ${input.id}`, images: [], github: null },
    scheduledAt: input.scheduledAt,
    status: input.status ?? "approved",
    edits: [],
    failure: null,
    createdAt: "2026-09-20T00:00:00.000Z",
    decidedAt: input.status === "pending" ? null : "2026-09-20T01:00:00.000Z",
  });

describe("日历日期与时区计算", () => {
  it("按目标时区切分日期与时刻，不因 UTC 偏移产生差一天错位", () => {
    const lateUtc = "2026-09-21T16:30:00.000Z";
    expect(dayKeyOf(lateUtc, "Asia/Shanghai")).toBe("2026-09-22");
    expect(clockTextInZone(lateUtc, "Asia/Shanghai")).toBe("00:30");
    expect(dayKeyOf(lateUtc, "America/Los_Angeles")).toBe("2026-09-21");
    expect(clockTextInZone(lateUtc, "America/Los_Angeles")).toBe("09:30");
    expect(dayKeyOf(lateUtc, "UTC")).toBe("2026-09-21");
    expect(clockTextInZone(lateUtc, "UTC")).toBe("16:30");

    const morningUtc = "2026-09-22T06:30:00.000Z";
    expect(dayKeyOf(morningUtc, "Asia/Shanghai")).toBe("2026-09-22");
    expect(dayKeyOf(morningUtc, "America/Los_Angeles")).toBe("2026-09-21");
    expect(clockTextInZone(morningUtc, "America/Los_Angeles")).toBe("23:30");

    expect(todayKeyOf("Asia/Shanghai", new Date("2026-09-21T16:00:00.000Z"))).toBe("2026-09-22");
    expect(todayKeyOf("America/Los_Angeles", new Date("2026-09-21T16:00:00.000Z"))).toBe("2026-09-21");
  });

  it("周视图跨月、跨年边界完整且锚点切换不溢出", () => {
    const crossMonth = buildWeekDays("2026-10-01", "2026-10-01");
    expect(crossMonth.map((day) => day.key)).toEqual([
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
      "2026-10-04",
    ]);
    expect(crossMonth.find((day) => day.isToday)?.key).toBe("2026-10-01");

    const crossYear = buildWeekDays("2026-12-31", "2026-12-31");
    expect(crossYear.map((day) => day.key)).toEqual([
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);

    expect(shiftAnchor("2026-12-28", "week", 1)).toBe("2027-01-04");
    expect(shiftAnchor("2026-01-31", "month", 1)).toBe("2026-02-01");
    expect(shiftAnchor("2026-01-15", "month", -1)).toBe("2025-12-01");
  });

  it("月视图覆盖平年二月、闰年二月与跨年网格，始终为 7 的整数倍", () => {
    const feb2026 = buildMonthDays("2026-02-15", "2026-02-15");
    expect(feb2026).toHaveLength(35);
    expect(feb2026[0]?.key).toBe("2026-01-26");
    expect(feb2026.at(-1)?.key).toBe("2026-03-01");
    expect(feb2026.filter((day) => day.inCurrentMonth).map((day) => day.day)).toEqual(
      Array.from({ length: 28 }, (_, index) => index + 1),
    );

    const febLeap = buildMonthDays("2024-02-10", "2024-02-10");
    expect(febLeap.length % 7).toBe(0);
    expect(febLeap.some((day) => day.key === "2024-02-29" && day.inCurrentMonth)).toBe(true);

    const dec2026 = buildMonthDays("2026-12-12", "2026-12-12");
    expect(dec2026.length % 7).toBe(0);
    expect(dec2026[0]?.key).toBe("2026-11-30");
    expect(dec2026.at(-1)?.key).toBe("2027-01-03");
    expect(calendarRangeLabel("2026-12-12", "month")).toBe("2026年12月");
  });

  it("拖拽落到某天时保留原有时区墙钟时间，跨夏令时和未排期草稿都正确换算", () => {
    expect(rescheduleToDay("2026-09-23T12:00:00.000Z", "2026-09-24", "Asia/Shanghai")).toBe("2026-09-24T12:00:00.000Z");

    const laMoved = rescheduleToDay("2026-09-22T00:15:00.000Z", "2026-09-25", "America/Los_Angeles");
    expect(laMoved).toBe("2026-09-26T00:15:00.000Z");
    expect(dayKeyOf(laMoved, "America/Los_Angeles")).toBe("2026-09-25");
    expect(clockTextInZone(laMoved, "America/Los_Angeles")).toBe("17:15");

    const nyDstMoved = rescheduleToDay("2026-03-07T01:00:00.000Z", "2026-03-09", "America/New_York");
    expect(nyDstMoved).toBe("2026-03-10T00:00:00.000Z");
    expect(dayKeyOf(nyDstMoved, "America/New_York")).toBe("2026-03-09");
    expect(clockTextInZone(nyDstMoved, "America/New_York")).toBe("20:00");

    const springGap = zonedWallClockToIso("2026-03-08", 2, 30, "America/New_York");
    expect(springGap).toBe("2026-03-08T07:30:00.000Z");
    expect(dayKeyOf(springGap, "America/New_York")).toBe("2026-03-08");
    expect(clockTextInZone(springGap, "America/New_York")).toBe("03:30");

    expect(rescheduleToDay(null, "2026-09-24", "Asia/Shanghai")).toBe("2026-09-24T12:00:00.000Z");
  });

  it("按目标时区将跨平台草稿按天分组并按时间升序排列，未排期单独归类", () => {
    const d1 = makeDraft({ id: "d1", platform: "x", scheduledAt: "2026-09-21T18:00:00.000Z" });
    const d2 = makeDraft({
      id: "d2",
      platform: "xiaohongshu",
      status: "pending",
      scheduledAt: "2026-09-22T01:00:00.000Z",
    });
    const d3 = makeDraft({ id: "d3", platform: "github", scheduledAt: "2026-09-21T16:30:00.000Z" });
    const d4 = makeDraft({ id: "d4", platform: "x", scheduledAt: null });

    const { byDay, unscheduled } = groupDraftsByDay([d1, d2, d3, d4], "Asia/Shanghai");
    expect(byDay.get("2026-09-22")?.map((item) => item.id)).toEqual(["d3", "d1", "d2"]);
    expect(unscheduled.map((item) => item.id)).toEqual(["d4"]);
  });

  it("夏令时回拨日第二次 01:30 保持墙钟未改与同天拖拽不回漂 1 小时", () => {
    const second0130Utc = "2026-11-01T06:30:00.000Z";
    expect(dayKeyOf(second0130Utc, "America/New_York")).toBe("2026-11-01");
    expect(clockTextInZone(second0130Utc, "America/New_York")).toBe("01:30");
    expect(isUnchangedWallClock(second0130Utc, "2026-11-01", "01:30", "America/New_York")).toBe(true);
    expect(isUnchangedWallClock(second0130Utc, "2026-11-01", "02:30", "America/New_York")).toBe(false);
    expect(rescheduleToDay(second0130Utc, "2026-11-01", "America/New_York")).toBe(second0130Utc);
    expect(sameInstant(second0130Utc, "2026-11-01T06:30:00Z")).toBe(true);
    expect(sameInstant(second0130Utc, "2026-11-01T05:30:00.000Z")).toBe(false);
  });

  it("calendarRangeBounds 按目标时区整天起止覆盖整段周月网格（含夏令时回拨日）", () => {
    const shanghaiWeek = buildWeekDays("2026-09-22", "2026-09-22");
    expect(calendarRangeBounds(shanghaiWeek, "Asia/Shanghai")).toEqual({
      from: "2026-09-20T16:00:00.000Z",
      to: "2026-09-27T15:59:59.999Z",
    });

    const dstWeek = buildWeekDays("2026-11-01", "2026-11-01");
    const nyBounds = calendarRangeBounds(dstWeek, "America/New_York");
    expect(nyBounds).toEqual({
      from: "2026-10-26T04:00:00.000Z",
      to: "2026-11-02T04:59:59.999Z",
    });
    expect(Date.parse("2026-11-01T06:30:00.000Z")).toBeGreaterThanOrEqual(Date.parse(nyBounds.from));
    expect(Date.parse("2026-11-01T06:30:00.000Z")).toBeLessThanOrEqual(Date.parse(nyBounds.to));
  });
});
