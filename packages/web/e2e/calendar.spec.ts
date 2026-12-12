import { expect, login, teamItem, test, type APIRequestContext, type Page } from "./fixtures";

function localWeekSlot(weekdayIndex: number, hour: number, minute = 0): { dayKey: string; iso: string } {
  const now = new Date();
  const currentWeekday = (now.getDay() + 6) % 7;
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - currentWeekday + weekdayIndex,
    hour,
    minute,
    0,
    0,
  );
  const dayKey = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, "0")}-${String(target.getDate()).padStart(2, "0")}`;
  return { dayKey, iso: target.toISOString() };
}

async function seedCrossPlatformWeek(request: APIRequestContext) {
  const mon = localWeekSlot(0, 10, 0);
  const tue = localWeekSlot(1, 21, 15);
  const wed = localWeekSlot(2, 20, 0);
  const thu = localWeekSlot(3, 20, 0);
  const fri = localWeekSlot(4, 15, 30);

  const res = await request.post("/api/test/calendar/seed", {
    data: {
      clearExisting: true,
      drafts: [
        {
          id: "draft_today_cal_mon",
          platform: "x",
          title: "周一 X 排期推文",
          text: "周一 X 平台新品预告正文",
          status: "approved",
          scheduledAt: mon.iso,
        },
        {
          id: "draft_today_cal_wed",
          platform: "xiaohongshu",
          title: "周三小红书笔记",
          text: "周三小红书三图上手笔记正文",
          status: "approved",
          scheduledAt: wed.iso,
        },
        {
          id: "draft_today_cal_fri",
          platform: "github",
          title: "周五 GitHub 发布说明",
          text: "周五 GitHub Release 讨论帖正文",
          status: "pending",
          scheduledAt: fri.iso,
        },
      ],
    },
  });
  expect(res.status()).toBe(201);
  return { mon, tue, wed, thu, fri };
}

function dayCell(page: Page, dayKey: string) {
  return page.locator(`[data-testid="calendar-day"][data-day="${dayKey}"]`);
}

function draftCard(page: Page, draftId: string) {
  return page.locator(`[data-testid="calendar-draft"][data-draft-id="${draftId}"]`);
}

test("周月视图展示跨平台草稿与空档提示，并可切换年月导航", async ({ page, request }) => {
  const { mon, tue, wed, fri } = await seedCrossPlatformWeek(request);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  const calendar = page.getByTestId("content-calendar");
  await expect(calendar).toBeVisible();
  await expect(calendar).toHaveAttribute("data-mode", "week");
  await expect(page.getByTestId("calendar-day")).toHaveCount(7);

  await expect(dayCell(page, mon.dayKey)).toContainText("X");
  await expect(dayCell(page, mon.dayKey)).toContainText("10:00");
  await expect(dayCell(page, mon.dayKey)).toContainText("周一 X 排期推文");
  await expect(dayCell(page, mon.dayKey)).toContainText("已批");

  await expect(dayCell(page, wed.dayKey)).toContainText("小红书");
  await expect(dayCell(page, wed.dayKey)).toContainText("20:00");
  await expect(dayCell(page, wed.dayKey)).toContainText("周三小红书笔记");

  await expect(dayCell(page, fri.dayKey)).toContainText("GitHub");
  await expect(dayCell(page, fri.dayKey)).toContainText("15:30");
  await expect(dayCell(page, fri.dayKey)).toContainText("待确认");

  await expect(dayCell(page, tue.dayKey)).toHaveAttribute("data-empty", "true");
  await expect(dayCell(page, tue.dayKey).getByTestId("calendar-empty-slot")).toHaveText("空档");

  await page.getByTestId("calendar-mode-month").click();
  await expect(calendar).toHaveAttribute("data-mode", "month");
  const monthDaysCount = await page.getByTestId("calendar-day").count();
  expect(monthDaysCount).toBeGreaterThanOrEqual(28);
  expect(monthDaysCount % 7).toBe(0);
  await expect(dayCell(page, wed.dayKey)).toContainText("周三小红书笔记");

  const currentRange = await page.getByTestId("calendar-range").innerText();
  await page.getByTestId("calendar-next").click();
  await expect(page.getByTestId("calendar-range")).not.toHaveText(currentRange);
  await page.getByTestId("calendar-today").click();
  await expect(page.getByTestId("calendar-range")).toHaveText(currentRange);
});

test("拖拽改期保留当天时刻与已批状态，刷新后仍然持久", async ({ page, request }) => {
  const { wed, thu } = await seedCrossPlatformWeek(request);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  const card = draftCard(page, "draft_today_cal_wed");
  const targetDay = dayCell(page, thu.dayKey);

  const patchRequest = page.waitForRequest(
    (req) => req.url().endsWith("/api/drafts/draft_today_cal_wed/schedule") && req.method() === "PATCH",
  );
  await card.dragTo(targetDay);
  expect((await patchRequest).postDataJSON()).toEqual({ scheduledAt: thu.iso });

  await expect(targetDay.locator(`[data-draft-id="draft_today_cal_wed"]`)).toBeVisible();
  await expect(targetDay).toContainText("20:00");
  await expect(targetDay).toContainText("已批");
  await expect(dayCell(page, wed.dayKey)).toHaveAttribute("data-empty", "true");
  await expect(dayCell(page, wed.dayKey).getByTestId("calendar-empty-slot")).toHaveText("空档");

  await page.reload();
  await page.getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, thu.dayKey).locator(`[data-draft-id="draft_today_cal_wed"]`)).toBeVisible();
  await expect(dayCell(page, thu.dayKey)).toContainText("20:00");
  await expect(dayCell(page, thu.dayKey)).toContainText("已批");
});

test("键盘与表单改期及取消定时均能持久化，刷新后保持一致", async ({ page, request }) => {
  const { mon, tue, fri } = await seedCrossPlatformWeek(request);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  await draftCard(page, "draft_today_cal_mon").getByTestId("calendar-reschedule-trigger").click();
  const panel = page.getByTestId("calendar-reschedule-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("改期不会取消已批准状态");

  await page.getByTestId("reschedule-date").fill(tue.dayKey);
  await page.getByTestId("reschedule-time").fill("21:15");
  await page.getByTestId("reschedule-submit").click();
  await expect(panel).toBeHidden();

  await expect(dayCell(page, tue.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, tue.dayKey)).toContainText("21:15");
  await expect(dayCell(page, tue.dayKey)).toContainText("已批");
  await expect(dayCell(page, mon.dayKey)).toHaveAttribute("data-empty", "true");

  await draftCard(page, "draft_today_cal_fri").getByTestId("calendar-reschedule-trigger").click();
  await page.getByTestId("reschedule-clear").click();
  await expect(page.getByTestId("calendar-unscheduled")).toContainText("周五 GitHub 发布说明");
  await expect(dayCell(page, fri.dayKey)).toHaveAttribute("data-empty", "true");

  await page.reload();
  await page.getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, tue.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, tue.dayKey)).toContainText("21:15");
  await expect(page.getByTestId("calendar-unscheduled")).toContainText("周五 GitHub 发布说明");
});

test("改期在途防重与服务端 409 错误提示不破坏当前日历状态", async ({ page, request }) => {
  const { mon, tue } = await seedCrossPlatformWeek(request);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let requestCount = 0;
  await page.route("**/api/drafts/draft_today_cal_mon/schedule", async (route) => {
    requestCount += 1;
    await gate;
    await route.continue();
  });

  await draftCard(page, "draft_today_cal_mon").getByTestId("calendar-reschedule-trigger").click();
  await page.getByTestId("reschedule-date").fill(tue.dayKey);
  await page.getByTestId("reschedule-time").fill("21:15");
  await page.getByTestId("reschedule-submit").click();

  await expect(page.getByTestId("reschedule-submit")).toBeDisabled();
  await expect(page.getByTestId("reschedule-submit")).toHaveText("保存中…");
  await expect(draftCard(page, "draft_today_cal_mon")).toHaveAttribute("data-busy", "true");
  expect(requestCount).toBe(1);

  releaseGate();
  await expect(page.getByTestId("calendar-reschedule-panel")).toBeHidden();
  await expect(dayCell(page, tue.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();

  await page.unroute("**/api/drafts/draft_today_cal_mon/schedule");
  await page.route("**/api/drafts/draft_today_cal_mon/schedule", (route) =>
    route.fulfill({ status: 409, json: { error: "这条草稿已经发出，不能改期" } }),
  );

  await draftCard(page, "draft_today_cal_mon").getByTestId("calendar-reschedule-trigger").click();
  await page.getByTestId("reschedule-date").fill(mon.dayKey);
  await page.getByTestId("reschedule-time").fill("10:00");
  await page.getByTestId("reschedule-submit").click();

  await expect(page.getByTestId("calendar-error")).toContainText("这条草稿已经发出，不能改期");
  await expect(page.getByTestId("calendar-reschedule-panel")).toBeVisible();
  await expect(dayCell(page, tue.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, mon.dayKey)).toHaveAttribute("data-empty", "true");
});

test("项目页支持周月日历排期视图与改期持久", async ({ page, request }) => {
  const mon = localWeekSlot(0, 9, 30);
  const thu = localWeekSlot(3, 18, 45);
  const seed = await request.post("/api/test/calendar/seed", {
    data: {
      groupId: "grp_order",
      planTitle: "订单交付传播计划",
      drafts: [
        {
          id: "draft_today_proj_cal_1",
          platform: "x",
          title: "X3 交付周报",
          text: "X3 交付进展周报正文",
          status: "approved",
          scheduledAt: mon.iso,
        },
        {
          id: "draft_today_proj_cal_2",
          platform: "xiaohongshu",
          title: "X3 工厂探访",
          text: "X3 工厂探访笔记正文",
          status: "approved",
          scheduledAt: thu.iso,
        },
      ],
    },
  });
  expect(seed.status()).toBe(201);

  await login(page);
  await teamItem(page).click();
  await expect(page.getByTestId("project-plan")).toBeVisible();
  await page.getByTestId("project-plan").getByTestId("schedule-view-calendar").click();

  await expect(dayCell(page, mon.dayKey)).toContainText("X3 交付周报");
  await expect(dayCell(page, thu.dayKey)).toContainText("X3 工厂探访");

  await draftCard(page, "draft_today_proj_cal_1").getByTestId("calendar-reschedule-trigger").click();
  await page.getByTestId("reschedule-date").fill(thu.dayKey);
  await page.getByTestId("reschedule-time").fill("14:20");
  await page.getByTestId("reschedule-submit").click();

  await expect(dayCell(page, thu.dayKey).locator(`[data-draft-id="draft_today_proj_cal_1"]`)).toBeVisible();
  await expect(dayCell(page, thu.dayKey)).toContainText("14:20");

  await page.reload();
  await page.getByTestId("project-plan").getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, thu.dayKey).locator(`[data-draft-id="draft_today_proj_cal_1"]`)).toBeVisible();
  await expect(dayCell(page, thu.dayKey)).toContainText("14:20");
});

test("窄屏下周视图与月视图均不产生页面横向溢出", async ({ page, request }) => {
  await seedCrossPlatformWeek(request);
  await page.setViewportSize({ width: 780, height: 720 });
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  await expect(page.getByTestId("content-calendar")).toBeVisible();
  expect(await page.getByTestId("today-page").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await page.getByTestId("calendar-mode-month").click();
  await expect(page.getByTestId("content-calendar")).toHaveAttribute("data-mode", "month");
  expect(await page.getByTestId("today-page").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
