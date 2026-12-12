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
  expect((await patchRequest).postDataJSON()).toEqual({ scheduledAt: thu.iso, expectedScheduledAt: wed.iso });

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

test("键盘与表单改期及取消定时均能持久化，已批准草稿禁用取消定时并返回 409", async ({ page, request }) => {
  const { mon, tue, wed, fri } = await seedCrossPlatformWeek(request);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  await draftCard(page, "draft_today_cal_mon").getByTestId("calendar-reschedule-trigger").click();
  const panel = page.getByTestId("calendar-reschedule-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("改期不会取消已批准状态；已批草稿不可取消定时");
  await expect(page.getByTestId("reschedule-clear")).toHaveCount(0);

  const unscheduleApproved = await page.request.patch("/api/drafts/draft_today_cal_wed/schedule", {
    data: { scheduledAt: null },
  });
  expect(unscheduleApproved.status()).toBe(409);
  expect((await unscheduleApproved.json()) as { error: string }).toMatchObject({
    error: expect.stringContaining("已批准草稿不能取消定时"),
  });
  await expect(dayCell(page, wed.dayKey).locator(`[data-draft-id="draft_today_cal_wed"]`)).toBeVisible();

  await page.getByTestId("reschedule-date").fill(tue.dayKey);
  await page.getByTestId("reschedule-time").fill("21:15");
  await page.getByTestId("reschedule-submit").click();
  await expect(panel).toBeHidden();

  await expect(dayCell(page, tue.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, tue.dayKey)).toContainText("21:15");
  await expect(dayCell(page, tue.dayKey)).toContainText("已批");
  await expect(dayCell(page, mon.dayKey)).toHaveAttribute("data-empty", "true");

  await draftCard(page, "draft_today_cal_fri").getByTestId("calendar-reschedule-trigger").click();
  await expect(page.getByTestId("reschedule-clear")).toBeVisible();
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

test("打开改期表单期间遇到并发改期会同步未改时刻并触发 409 冲突保护，二次确认后落库", async ({ page, request }) => {
  const { mon } = await seedCrossPlatformWeek(request);
  const mon11 = localWeekSlot(0, 11, 0);
  const tue11 = localWeekSlot(1, 11, 0);
  await login(page);

  await page.getByTestId("schedule-view-calendar").click();
  await draftCard(page, "draft_today_cal_mon").getByTestId("calendar-reschedule-trigger").click();
  await expect(page.getByTestId("reschedule-time")).toHaveValue("10:00");

  const concurrent = await page.request.patch("/api/drafts/draft_today_cal_mon/schedule", {
    data: { scheduledAt: mon11.iso },
  });
  expect(concurrent.status()).toBe(200);

  await expect(draftCard(page, "draft_today_cal_mon")).toHaveAttribute("data-scheduled-at", mon11.iso);
  await expect(dayCell(page, mon.dayKey)).toContainText("11:00");
  await expect(page.getByTestId("reschedule-time")).toHaveValue("11:00");
  await expect(page.getByTestId("calendar-reschedule-stale")).toBeVisible();

  await page.getByTestId("reschedule-date").fill(tue11.dayKey);

  const stalePatchReq = page.waitForRequest(
    (req) => req.url().endsWith("/api/drafts/draft_today_cal_mon/schedule") && req.method() === "PATCH",
  );
  const stalePatchRes = page.waitForResponse(
    (res) => res.url().endsWith("/api/drafts/draft_today_cal_mon/schedule") && res.request().method() === "PATCH",
  );
  await page.getByTestId("reschedule-submit").click();

  expect((await stalePatchReq).postDataJSON()).toEqual({
    scheduledAt: tue11.iso,
    expectedScheduledAt: mon.iso,
  });
  expect((await stalePatchRes).status()).toBe(409);

  await expect(page.getByTestId("calendar-error")).toContainText("草稿排期已被更新，请确认最新排期后再改期");
  await expect(page.getByTestId("calendar-reschedule-panel")).toBeVisible();
  await expect(dayCell(page, mon.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, mon.dayKey)).toContainText("11:00");
  await expect(dayCell(page, tue11.dayKey)).toHaveAttribute("data-empty", "true");

  const confirmPatchReq = page.waitForRequest(
    (req) => req.url().endsWith("/api/drafts/draft_today_cal_mon/schedule") && req.method() === "PATCH",
  );
  const confirmPatchRes = page.waitForResponse(
    (res) => res.url().endsWith("/api/drafts/draft_today_cal_mon/schedule") && res.request().method() === "PATCH",
  );
  await page.getByTestId("reschedule-submit").click();

  expect((await confirmPatchReq).postDataJSON()).toEqual({
    scheduledAt: tue11.iso,
    expectedScheduledAt: mon11.iso,
  });
  expect((await confirmPatchRes).status()).toBe(200);

  await expect(page.getByTestId("calendar-reschedule-panel")).toBeHidden();
  await expect(dayCell(page, tue11.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, tue11.dayKey)).toContainText("11:00");

  await page.reload();
  await page.getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, tue11.dayKey).locator(`[data-draft-id="draft_today_cal_mon"]`)).toBeVisible();
  await expect(dayCell(page, tue11.dayKey)).toContainText("11:00");
});

test("超过首页 20 条上限与项目 1 条上限的排期草稿在冷启动周月日历中完整显示，不误标为空档", async ({
  page,
  request,
}) => {
  const monSlots = Array.from({ length: 20 }, (_, index) => localWeekSlot(0, index, 0));
  const tue = localWeekSlot(1, 10, 0);
  const thu = localWeekSlot(3, 14, 0);
  const fri = localWeekSlot(4, 16, 0);

  const seedBatch1 = await request.post("/api/test/calendar/seed", {
    data: {
      clearExisting: true,
      groupId: "grp_assistant",
      drafts: monSlots.map((slot, index) => ({
        id: `draft_cal_cap_${index + 1}`,
        platform: index % 2 === 0 ? "x" : "xiaohongshu",
        title: `周一占用排期 ${index + 1}`,
        text: `周一批量排期正文 ${index + 1}`,
        status: "approved",
        scheduledAt: slot.iso,
      })),
    },
  });
  expect(seedBatch1.status()).toBe(201);

  const seedBatch2 = await request.post("/api/test/calendar/seed", {
    data: {
      groupId: "grp_assistant",
      drafts: [
        {
          id: "draft_cal_beyond_20",
          platform: "github",
          title: "周四超 20 上限独立草稿",
          text: "这条排在周一 20 条之后，不应被首页截断成空档",
          status: "approved",
          scheduledAt: thu.iso,
        },
      ],
    },
  });
  expect(seedBatch2.status()).toBe(201);

  const seedProjectBatch = await request.post("/api/test/calendar/seed", {
    data: {
      groupId: "grp_order",
      drafts: [
        {
          id: "draft_cal_proj_first",
          platform: "x",
          title: "项目第一条排期",
          text: "项目最早的一条排期",
          status: "approved",
          scheduledAt: tue.iso,
        },
        {
          id: "draft_cal_proj_second",
          platform: "xiaohongshu",
          title: "项目第二条超单条上限草稿",
          text: "项目第二条独立排期，在项目页与首页日历都应可见",
          status: "approved",
          scheduledAt: fri.iso,
        },
      ],
    },
  });
  expect(seedProjectBatch.status()).toBe(201);

  const todayResPromise = page.waitForResponse((res) => res.url().endsWith("/api/today") && res.status() === 200);
  await login(page);
  const todayJson = (await (await todayResPromise).json()) as {
    next: Array<{ kind: string; draft?: { id: string } }>;
  };
  expect(todayJson.next).toHaveLength(20);
  expect(todayJson.next.some((item) => item.draft?.id === "draft_cal_beyond_20")).toBe(false);
  expect(todayJson.next.some((item) => item.draft?.id === "draft_cal_proj_second")).toBe(false);

  await page.getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, thu.dayKey)).toHaveAttribute("data-empty", "false");
  await expect(dayCell(page, thu.dayKey)).toContainText("周四超 20 上限独立草稿");
  await expect(dayCell(page, fri.dayKey)).toHaveAttribute("data-empty", "false");
  await expect(dayCell(page, fri.dayKey)).toContainText("项目第二条超单条上限草稿");

  await page.getByTestId("calendar-mode-month").click();
  await expect(dayCell(page, thu.dayKey)).toContainText("周四超 20 上限独立草稿");
  await expect(dayCell(page, fri.dayKey)).toContainText("项目第二条超单条上限草稿");

  await teamItem(page).click();
  await expect(page.getByTestId("project-next")).toBeVisible();

  const coldProjectResPromise = page.waitForResponse(
    (res) => res.url().endsWith("/api/projects/grp_order") && res.status() === 200,
  );
  await page.reload();
  const projectJson = (await (await coldProjectResPromise).json()) as {
    next: { kind: string; draft?: { id: string } } | null;
  };
  expect(projectJson.next?.draft?.id).toBe("draft_cal_proj_first");

  const projectNext = page.getByTestId("project-next");
  await expect(projectNext).toBeVisible();
  const projectCalPromise = page.waitForResponse(
    (res) => res.url().includes("/api/drafts/calendar") && res.url().includes("groupId=grp_order"),
  );
  await projectNext.getByTestId("schedule-view-calendar").click();
  expect((await projectCalPromise).status()).toBe(200);

  await expect(projectNext.locator(`[data-draft-id="draft_cal_proj_first"]`)).toBeVisible();
  await expect(projectNext.locator(`[data-draft-id="draft_cal_proj_second"]`)).toBeVisible();
  await expect(dayCell(page, fri.dayKey)).toHaveAttribute("data-empty", "false");
  await expect(projectNext.locator(`[data-draft-id="draft_cal_beyond_20"]`)).toHaveCount(0);
});

test("项目页仅有已发布排期草稿时冷启动仍提供日历入口并展示该草稿", async ({ page, request }) => {
  const wed = localWeekSlot(2, 16, 0);
  const seed = await request.post("/api/test/calendar/seed", {
    data: {
      clearExisting: true,
      groupId: "grp_order",
      drafts: [
        {
          id: "draft_proj_published_only",
          platform: "x",
          title: "X3 已发排期回顾",
          text: "这条已发草稿保留着 scheduledAt，冷启动也应能看日历",
          status: "published",
          scheduledAt: wed.iso,
        },
      ],
    },
  });
  expect(seed.status()).toBe(201);

  await login(page);

  const projectResPromise = page.waitForResponse(
    (res) => res.url().endsWith("/api/projects/grp_order") && res.status() === 200,
  );
  await teamItem(page).click();
  const projectJson = (await (await projectResPromise).json()) as {
    plan: unknown;
    next: unknown;
  };
  expect(projectJson.plan).toBeNull();
  expect(projectJson.next).toBeNull();

  const projectNext = page.getByTestId("project-next");
  await expect(projectNext).toBeVisible();
  const calToggle = projectNext.getByTestId("schedule-view-calendar");
  await expect(calToggle).toBeVisible();

  const rangeResPromise = page.waitForResponse(
    (res) => res.url().includes("/api/drafts/calendar") && res.url().includes("groupId=grp_order"),
  );
  await calToggle.click();
  expect((await rangeResPromise).status()).toBe(200);

  const card = dayCell(page, wed.dayKey).locator(`[data-draft-id="draft_proj_published_only"]`);
  await expect(card).toBeVisible();
  await expect(card).toContainText("已发");
  await expect(card).toContainText("16:00");
  await expect(card.getByTestId("calendar-reschedule-trigger")).toHaveCount(0);
});

test("项目页取消最后一条待确认草稿定时后日历不消失，草稿保留在未定时间区可重新排期", async ({ page, request }) => {
  const wed = localWeekSlot(2, 14, 0);
  const thu = localWeekSlot(3, 18, 0);
  const seed = await request.post("/api/test/calendar/seed", {
    data: {
      clearExisting: true,
      groupId: "grp_order",
      drafts: [
        {
          id: "draft_proj_last_pending",
          platform: "xiaohongshu",
          title: "X3 唯一待确认排期",
          text: "取消定时后不应把整块日历隐藏，要能在未定时间里重新排期",
          status: "pending",
          scheduledAt: wed.iso,
        },
      ],
    },
  });
  expect(seed.status()).toBe(201);

  await login(page);
  await teamItem(page).click();
  const projectNext = page.getByTestId("project-next");
  await expect(projectNext).toBeVisible();
  await projectNext.getByTestId("schedule-view-calendar").click();

  await expect(dayCell(page, wed.dayKey).locator(`[data-draft-id="draft_proj_last_pending"]`)).toBeVisible();
  await draftCard(page, "draft_proj_last_pending").getByTestId("calendar-reschedule-trigger").click();

  const clearResPromise = page.waitForResponse(
    (res) => res.url().endsWith("/api/drafts/draft_proj_last_pending/schedule") && res.request().method() === "PATCH",
  );
  await page.getByTestId("reschedule-clear").click();
  expect((await clearResPromise).status()).toBe(200);

  await expect(projectNext).toBeVisible();
  await expect(page.getByTestId("content-calendar")).toBeVisible();
  await expect(dayCell(page, wed.dayKey)).toHaveAttribute("data-empty", "true");
  await expect(dayCell(page, wed.dayKey).getByTestId("calendar-empty-slot")).toHaveText("空档");
  const unscheduled = page.getByTestId("calendar-unscheduled");
  await expect(unscheduled).toContainText("X3 唯一待确认排期");

  await unscheduled
    .locator(`[data-draft-id="draft_proj_last_pending"] [data-testid="calendar-reschedule-trigger"]`)
    .click();
  await page.getByTestId("reschedule-date").fill(thu.dayKey);
  await page.getByTestId("reschedule-time").fill("18:00");
  await page.getByTestId("reschedule-submit").click();

  await expect(dayCell(page, thu.dayKey).locator(`[data-draft-id="draft_proj_last_pending"]`)).toBeVisible();
  await expect(dayCell(page, thu.dayKey)).toContainText("18:00");

  await page.reload();
  await page.getByTestId("project-next").getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, thu.dayKey).locator(`[data-draft-id="draft_proj_last_pending"]`)).toBeVisible();
  await expect(dayCell(page, thu.dayKey)).toContainText("18:00");
});

test("漏收跨周并发改期推送后触发 409 与范围刷新，旧周不再残留 10:00 卡片", async ({ page, request }) => {
  const monSlots = Array.from({ length: 20 }, (_, index) => localWeekSlot(0, index, 0));
  const thu10 = localWeekSlot(3, 10, 0);
  const fri = localWeekSlot(4, 15, 0);
  const nextThu11 = localWeekSlot(10, 11, 0);

  const seedBatch1 = await request.post("/api/test/calendar/seed", {
    data: {
      clearExisting: true,
      groupId: "grp_assistant",
      drafts: monSlots.map((slot, index) => ({
        id: `draft_race_mon_${index + 1}`,
        platform: "x",
        title: `周一占位 ${index + 1}`,
        text: `周一占位正文 ${index + 1}`,
        status: "approved",
        scheduledAt: slot.iso,
      })),
    },
  });
  expect(seedBatch1.status()).toBe(201);

  const seedBatch2 = await request.post("/api/test/calendar/seed", {
    data: {
      groupId: "grp_assistant",
      drafts: [
        {
          id: "draft_cal_409_move_next_week",
          platform: "github",
          title: "周四跨周并发草稿",
          text: "在另一端移到下周且漏收 WS 推送后，409 刷新不应继续残留在周四 10:00",
          status: "approved",
          scheduledAt: thu10.iso,
        },
      ],
    },
  });
  expect(seedBatch2.status()).toBe(201);

  let dropTargetPush = false;
  await page.routeWebSocket("**/api/ws", (ws) => {
    const upstream = ws.connectToServer();
    ws.onMessage((message) => upstream.send(message));
    upstream.onMessage((message) => {
      if (dropTargetPush && typeof message === "string") {
        try {
          const parsed = JSON.parse(message) as { type?: string; draft?: { id?: string } };
          if (parsed.type === "draft_updated" && parsed.draft?.id === "draft_cal_409_move_next_week") {
            return;
          }
        } catch {
          // pass through non-JSON frames
        }
      }
      ws.send(message);
    });
  });

  await login(page);
  await page.getByTestId("schedule-view-calendar").click();
  await expect(dayCell(page, thu10.dayKey).locator(`[data-draft-id="draft_cal_409_move_next_week"]`)).toBeVisible();
  await expect(dayCell(page, thu10.dayKey)).toContainText("10:00");

  await draftCard(page, "draft_cal_409_move_next_week").getByTestId("calendar-reschedule-trigger").click();
  await expect(page.getByTestId("reschedule-time")).toHaveValue("10:00");

  dropTargetPush = true;
  const concurrentMove = await page.request.patch("/api/drafts/draft_cal_409_move_next_week/schedule", {
    data: { scheduledAt: nextThu11.iso },
  });
  expect(concurrentMove.status()).toBe(200);

  await page.getByTestId("reschedule-date").fill(fri.dayKey);
  const patch409Promise = page.waitForResponse(
    (res) =>
      res.url().endsWith("/api/drafts/draft_cal_409_move_next_week/schedule") && res.request().method() === "PATCH",
  );
  const refreshRangePromise = page.waitForResponse(
    (res) => res.url().includes("/api/drafts/calendar") && res.status() === 200,
  );
  await page.getByTestId("reschedule-submit").click();

  expect((await patch409Promise).status()).toBe(409);
  expect((await refreshRangePromise).status()).toBe(200);

  await expect(page.getByTestId("calendar-error")).toContainText("草稿排期已被更新，请确认最新排期后再改期");
  await expect(draftCard(page, "draft_cal_409_move_next_week")).toHaveCount(0);
  await expect(dayCell(page, thu10.dayKey)).toHaveAttribute("data-empty", "true");
  await expect(dayCell(page, thu10.dayKey).getByTestId("calendar-empty-slot")).toHaveText("空档");
  await expect(page.getByTestId("calendar-reschedule-panel")).toBeHidden();

  await page.getByTestId("calendar-next").click();
  await expect(dayCell(page, nextThu11.dayKey).locator(`[data-draft-id="draft_cal_409_move_next_week"]`)).toBeVisible();
  await expect(dayCell(page, nextThu11.dayKey)).toContainText("11:00");
  await expect(page.getByTestId("calendar-reschedule-panel")).toHaveCount(0);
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
