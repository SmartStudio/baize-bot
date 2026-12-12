import { RoutineListResponse } from "@baize/shared";
import { expect, login, openRoutines, sendText, test, type Page } from "./fixtures";

const desktop = { width: 1440, height: 738 };
const rowOf = (page: Page, name: string) => page.locator(`[data-testid=routine-row][data-routine-name="${name}"]`);

const offerWeekly = async (page: Page) => {
  expect((await page.request.post("/api/test/routine-offer")).status()).toBe(201);
  const offer = page.getByTestId("message-list").getByTestId("routine-offer");
  await expect(offer).toBeVisible();
  return offer;
};

test("新加周报、已有运行记录和手动暂停的状态各有明确说明", async ({ page }) => {
  await page.setViewportSize(desktop);
  await login(page);
  await page.getByTestId("assistant-nav").click();
  const offer = await offerWeekly(page);
  await offer.getByTestId("routine-offer-add").click();
  await expect(offer).toHaveAttribute("data-status", "added");
  await openRoutines(page, "小服");

  const weekly = rowOf(page, "同类项目周报");
  await expect(weekly.getByTestId("routine-state")).toHaveText("已启用");
  await expect(weekly).toContainText("首次定时：每周五 17:00");
  await expect(weekly).not.toContainText("运行中");
  const daily = rowOf(page, "每日工单早报");
  await expect(daily.getByTestId("routine-state")).toHaveText("已启用");
  await expect(daily).toContainText("等待下次：工作日 09:00");

  await weekly.getByTestId("routine-toggle").click();
  await expect(weekly.getByTestId("routine-state")).toHaveText("已暂停");
  await expect(weekly).not.toContainText("首次定时");
});

test("详情里试跑，按钮旁等真实运行结果，记录能打开要处理的会话", async ({ page }) => {
  await page.setViewportSize(desktop);
  await login(page);
  await openRoutines(page, "小服");
  await rowOf(page, "每日工单早报").getByTestId("routine-open").click();
  const trial = page.getByTestId("routine-run-now");
  const feedback = page.getByTestId("routine-trial-feedback");
  let release = () => {};
  const allowRequest = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/routines/*/run", async (route) => {
    await allowRequest;
    await route.continue();
  });

  await trial.focus();
  await trial.press("Enter");
  try {
    await expect(feedback).toHaveText("正在发起试跑…");
    await expect(trial).toBeDisabled();
  } finally {
    release();
  }

  const newestRun = page.getByTestId("run-row").first();
  await expect(newestRun).toHaveAttribute("data-status", "running");
  await expect(feedback).toContainText("试跑运行中");
  await expect(feedback).toContainText("试跑等待处理 · 1 条等你点头");
  await expect(feedback).toBeInViewport();
  await expect(trial).toBeEnabled();

  await newestRun.getByRole("link", { name: "查看会话" }).click();
  await expect(page).toHaveURL(/\/g\/grp_service$/);
  const latestApproval = page.getByTestId("message-list").getByTestId("approval-card").last();
  await expect(latestApproval).toHaveAttribute("data-status", "pending");
  await expect(latestApproval).toBeInViewport();
});

test("试跑明确区分运行失败和完成", async ({ page }) => {
  await page.setViewportSize(desktop);
  await login(page);
  await openRoutines(page, "小服");
  await rowOf(page, "每日工单早报").getByTestId("routine-open").click();
  const trial = page.getByTestId("routine-run-now");
  const feedback = page.getByTestId("routine-trial-feedback");
  await page.route("**/api/routines/*/run", (route) =>
    route.fulfill({ status: 409, json: { error: "试跑请求被拒绝" } }),
  );
  await trial.click();
  await expect(feedback).toHaveText("没开始试跑：试跑请求被拒绝");
  await expect(trial).toBeEnabled();
  await page.unroute("**/api/routines/*/run");

  const instruction = page.getByTestId("routine-instruction-input");
  await instruction.fill("读工单，按紧急度排序");
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH");
  await instruction.blur();
  expect((await saved).ok()).toBe(true);
  await trial.click();
  await expect(feedback).toHaveText("试跑完成");
  await expect(page.getByTestId("run-row").first()).toHaveAttribute("data-status", "ok");
});

test("试跑回 202 时按运行记录反馈，缺记录或未派出都不显示完成", async ({ page }) => {
  await login(page);
  await openRoutines(page, "小服");
  const routines = RoutineListResponse.parse(await (await page.request.get("/api/routines")).json());
  const routine = routines.items.find(({ name }) => name === "每日工单早报");
  if (routine === undefined) throw new Error("找不到预置的工单早报");
  await rowOf(page, routine.name).getByTestId("routine-open").click();
  const trial = page.getByTestId("routine-run-now");
  const feedback = page.getByTestId("routine-trial-feedback");
  const runUrl = `**/api/routines/${routine.id}/run`;
  await page.route(runUrl, (route) => route.fulfill({ status: 202, json: { routine } }));
  await trial.click();
  await expect(feedback).toHaveText("试跑已提交，等待确认运行记录");
  await page.unroute(runUrl);

  const failed = {
    startedAt: new Date().toISOString(),
    status: "failed",
    note: "电脑不在线，没跑起来",
    seenAt: null,
  };
  await page.route(runUrl, (route) =>
    route.fulfill({
      status: 202,
      json: { routine: { ...routine, runs: [failed, ...routine.runs] } },
    }),
  );
  await trial.click();
  await expect(feedback).toHaveText("试跑失败 · 电脑不在线，没跑起来");
  await expect(trial).toBeEnabled();
});

test("试跑响应同时新增两条记录时，可以直接查看各自的结果", async ({ page }) => {
  await page.setViewportSize(desktop);
  await login(page);
  await openRoutines(page, "小服");
  const routines = RoutineListResponse.parse(await (await page.request.get("/api/routines")).json());
  const routine = routines.items.find(({ name }) => name === "每日工单早报");
  if (routine === undefined) throw new Error("找不到预置的工单早报");
  await rowOf(page, routine.name).getByTestId("routine-open").click();
  const trial = page.getByTestId("routine-run-now");
  const feedback = page.getByTestId("routine-trial-feedback");
  const now = Date.now();
  const addedRuns = [
    { startedAt: new Date(now).toISOString(), status: "ok", note: "工单汇总已生成", seenAt: null },
    { startedAt: new Date(now - 1000).toISOString(), status: "failed", note: "电脑不在线，没跑起来", seenAt: null },
  ];
  await page.route(`**/api/routines/${routine.id}/run`, (route) =>
    route.fulfill({ status: 202, json: { routine: { ...routine, runs: [...addedRuns, ...routine.runs] } } }),
  );
  await trial.press("Enter");
  await expect(feedback).toHaveText("试跑已提交，同时新增 2 条运行记录");
  const disclosure = page.getByText("查看新增记录", { exact: true });
  await expect(disclosure).toBeInViewport();
  await disclosure.press("Enter");
  const results = page.locator("details[open]").filter({ has: disclosure }).getByTestId("run-row");
  await expect(results).toHaveCount(2);
  await expect(results.nth(0)).toHaveAttribute("data-status", "ok");
  await expect(results.nth(0)).toContainText("工单汇总已生成");
  await expect(results.nth(1)).toHaveAttribute("data-status", "failed");
  await expect(results.nth(1)).toContainText("电脑不在线，没跑起来");
});

for (const width of [1440, 1024]) {
  test(`主助理对话里的例行提案沿用项目方案的内容和动作间距（${width} 像素）`, async ({ page }) => {
    await page.setViewportSize({ width, height: desktop.height });
    await login(page);
    await page.getByTestId("assistant-nav").click();
    await sendText(page, "推广白泽的开源仓库，年底 1000 星");
    const project = page.getByTestId("message-list").getByTestId("project-offer");
    await expect(project).toHaveAttribute("data-status", "offered");
    const routine = await offerWeekly(page);

    const spacing = (card: typeof project) =>
      card.evaluate((element) => {
        const { padding, rowGap } = getComputedStyle(element);
        const actions = element.querySelector(".approval-actions");
        if (actions === null) throw new Error("方案卡缺少操作区");
        const { alignItems, justifyContent } = getComputedStyle(actions);
        return { padding, rowGap, alignItems, justifyContent };
      });
    expect(await spacing(routine)).toEqual(await spacing(project));
    const add = routine.getByTestId("routine-offer-add");
    await add.focus();
    await expect(add).toBeFocused();
    expect(await routine.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}
