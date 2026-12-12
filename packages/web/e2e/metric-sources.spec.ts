import { GroupListResponse, type TopicTask } from "@baize/shared";
import {
  EMAIL,
  PASSWORD,
  TEAM_TITLE,
  expect,
  login,
  teamItem,
  test,
  type APIRequestContext,
  type Page,
} from "./fixtures";

const loginApi = async (request: APIRequestContext) => {
  expect((await request.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD } })).status()).toBe(200);
};

const connectOAuth = async (request: APIRequestContext, platform: "github" | "x") => {
  const res = await request.get(`/api/oauth/${platform}/start`, { maxRedirects: 0 });
  expect(res.status(), `mock 连接 ${platform} 账号`).toBe(302);
};

const orderTask = async (request: APIRequestContext): Promise<TopicTask> => {
  const list = GroupListResponse.parse(await (await request.get("/api/groups")).json());
  const item = list.items.find((entry) => entry.group.id === "grp_order");
  if (item === undefined) throw new Error("mock 里没有订单群");
  return item.task;
};

const openOrderProject = async (page: Page) => {
  await teamItem(page).click();
  await expect(page).toHaveURL(/\/p\/grp_order$/);
  await expect(page.getByTestId("project-page").getByRole("heading", { name: TEAM_TITLE })).toBeVisible();
};

test("没有已连账号时提示并可直达账号设置", async ({ page, request }) => {
  expect((await request.post("/api/test/today", { data: { mode: "empty" } })).status()).toBe(204);
  await login(page);
  await openOrderProject(page);

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await expect(form.getByTestId("metric-source-no-account")).toContainText("还没有已连接的 GitHub 账号");
  await expect(form.getByTestId("metric-source-save")).toBeDisabled();

  await form.getByTestId("metric-source-kind").selectOption("x_followers");
  await expect(form.getByTestId("metric-source-no-account")).toContainText("还没有已接口授权的 X 账号");
  await expect(form.getByTestId("metric-source-save")).toBeDisabled();

  await form.getByTestId("metric-source-open-accounts").click();
  await expect(page.getByTestId("settings-window")).toBeVisible();
  await expect(page.getByTestId("account-connect")).toBeVisible();
});

test("在项目页添加、编辑、移除三种指标来源并在刷新后保留", async ({ page, request }) => {
  await loginApi(request);
  await connectOAuth(request, "github");
  await connectOAuth(request, "x");

  await login(page);
  await openOrderProject(page);

  await page.getByTestId("project-metric-add").click();
  let form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-repo").fill("baize/web-ui");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("GitHub 星数 · baize/web-ui");

  await page.getByTestId("project-metric-add").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("x_followers");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("X 粉丝数");

  await page.getByTestId("project-metric-add").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-platform").selectOption("xiaohongshu");
  await form.getByTestId("metric-source-label").fill("  小红书曝光  ");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(3);
  await expect(page.getByTestId("project-metric").nth(2)).toContainText("小红书曝光");

  await page.getByTestId("project-metric").nth(2).getByTestId("project-metric-edit").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-label").fill("小红书互动率");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("project-metric").nth(2)).toContainText("小红书互动率");

  await page.reload();
  await expect(page.getByTestId("project-metric")).toHaveCount(3);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("GitHub 星数 · baize/web-ui");
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("X 粉丝数");
  await expect(page.getByTestId("project-metric").nth(2)).toContainText("小红书互动率");

  await page.getByTestId("project-metric").nth(1).getByTestId("project-metric-remove").click();
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metrics")).not.toContainText("X 粉丝数");

  await page.getByTestId("project-metric-add").click();
  await page.getByTestId("metric-source-cancel").click();
  await expect(page.getByTestId("project-metric-form")).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);

  await page.reload();
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
});

test("拦截重复指标、格式错误、服务端报错与 8 个指标上限", async ({ page, request }) => {
  await loginApi(request);
  await connectOAuth(request, "github");

  await login(page);
  await openOrderProject(page);

  await page.getByTestId("project-metric-add").click();
  let form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-repo").fill("bad-repo");
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toBeVisible();
  await expect(page.getByTestId("project-metric")).toHaveCount(0);

  await form.getByTestId("metric-source-repo").fill("baize/web-ui");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);

  await page.getByTestId("project-metric-add").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-repo").fill("baize/web-ui");
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toContainText("这个指标已经挂上了");

  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("   ");
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toBeVisible();

  await form.getByTestId("metric-source-label").fill("曝光量");
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);

  await page.getByTestId("project-metric-add").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("曝光量");
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toContainText("这个指标已经挂上了");

  await page.route("**/api/tasks/*", (route) =>
    route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "服务端拒绝配置" }),
    }),
  );
  await form.getByTestId("metric-source-label").fill("点击率");
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toHaveText("服务端拒绝配置");
  await page.unroute("**/api/tasks/*");

  const task = await orderTask(request);
  const eight = Array.from({ length: 8 }, (_, i) => ({
    kind: "reported" as const,
    platform: "xiaohongshu" as const,
    label: `指标${i}`,
  }));
  expect((await request.patch(`/api/tasks/${task.id}`, { data: { metricSources: eight } })).status()).toBe(200);
  await expect(page.getByTestId("project-metric")).toHaveCount(8);
  await expect(page.getByTestId("project-metric-add")).toHaveCount(0);
  await expect(page.getByTestId("project-metric-cap")).toHaveText("已挂满 8 个指标");
});

test("项目目标可追踪新增指标，移除被追踪来源时同步复位并不留悬空选项", async ({ page }) => {
  await login(page);
  await openOrderProject(page);

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-platform").selectOption("xiaohongshu");
  await form.getByTestId("metric-source-label").fill("新增粉丝");
  await form.getByTestId("metric-source-save").click();
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  await page.getByTestId("project-open-group").click();
  await page.getByTestId("task-goal").click();
  const goalForm = page.getByTestId("task-goal-form");
  const select = goalForm.getByTestId("task-goal-metric");
  await expect(select.locator("option")).toHaveText(["新增粉丝", "手记的数"]);
  await select.selectOption({ label: "新增粉丝" });
  await goalForm.getByTestId("task-goal-target").fill("3000");
  await goalForm.getByTestId("task-goal-unit").fill("人");
  await goalForm.getByTestId("task-goal-save").click();
  await expect(goalForm).toHaveCount(0);
  await expect(page.getByTestId("task-goal")).toHaveText("目标 3000 人 · 还没读到数");

  await openOrderProject(page);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("新增粉丝目标");

  await page.getByTestId("project-metric").nth(0).getByTestId("project-metric-remove").click();
  await expect(page.getByTestId("project-metric")).toHaveCount(0);
  await expect(page.getByTestId("project-progress")).toContainText("3000 人");

  await page.getByTestId("project-open-group").click();
  await page.getByTestId("task-goal").click();
  await expect(page.getByTestId("task-goal-metric")).toHaveCount(0);
  await page.getByTestId("task-goal-target").fill("3500");
  await page.getByTestId("task-goal-save").click();
  await expect(page.getByTestId("task-goal-form")).toHaveCount(0);
  await expect(page.getByTestId("task-goal")).toHaveText("目标 3500 人 · 还没读到数");
});

test("390px 窄屏打开指标表单无横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.getByTestId("nav-open").click();
  await openOrderProject(page);

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await expect(form).toBeVisible();
  await form.getByTestId("metric-source-kind").selectOption("reported");

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});
