import type { WebSocketRoute } from "@playwright/test";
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
  await expect(form.getByTestId("metric-source-no-account")).toContainText("还没有通过接口授权的 X 账号");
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

type PushProxy = { offline: boolean; sides: WebSocketRoute[] };

const TASK_READS = "**/api/groups?for=task";
const isTaskRead = (url: string) => {
  const parsed = new URL(url);
  return parsed.pathname === "/api/groups" && parsed.searchParams.get("for") === "task";
};
const settleRender = (page: Page) =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

const proxyPush = async (page: Page): Promise<PushProxy> => {
  const socket: PushProxy = { offline: false, sides: [] };
  await page.routeWebSocket("**/api/ws", (ws) => {
    const server = ws.connectToServer();
    const side = socket.sides.length;
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (!socket.offline && side === socket.sides.length - 1) ws.send(message);
    });
    socket.sides.push(ws);
  });
  return socket;
};

test("保存指标后补读失败时锁定修改，重新读取后恢复且不覆盖服务端数据", async ({ page, request }) => {
  const socket = await proxyPush(page);
  await loginApi(request);
  const initial = await orderTask(request);
  const first = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "已有指标" };
  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { metricSources: [first] } })).status()).toBe(200);

  await login(page);
  await openOrderProject(page);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route("**/api/tasks/*", async (route) => {
    held = true;
    await gate;
    await route.fulfill({ response: await route.fetch() });
  });

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("新指标");
  await form.getByTestId("metric-source-save").click();
  await expect.poll(() => held).toBe(true);

  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { cadence: "每周一" } })).status()).toBe(200);
  await expect(page.getByTestId("project-cadence")).toContainText("每周一");

  socket.offline = true;
  await page.route("**/api/groups?for=task", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "补读失败" }) }),
  );
  release();
  await page.unroute("**/api/tasks/*");

  const notice = page.getByTestId("project-metrics-refresh-failed");
  await expect(notice).toBeVisible();
  await expect(page.getByTestId("project-metric-form")).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  await page.getByTestId("today-nav").click();
  await openOrderProject(page);
  await expect(notice).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  await page.unroute("**/api/groups?for=task");
  await notice.getByRole("button", { name: "重新读取" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("新指标");
  await expect(page.getByTestId("project-metric-add")).toBeEnabled();

  await page.getByTestId("project-metric-add").click();
  const nextForm = page.getByTestId("project-metric-form");
  await nextForm.getByTestId("metric-source-kind").selectOption("reported");
  await nextForm.getByTestId("metric-source-label").fill("第三个指标");
  await nextForm.getByTestId("metric-source-save").click();
  await expect(page.getByTestId("project-metric")).toHaveCount(3);
  expect((await orderTask(request)).metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
    "已有指标",
    "新指标",
    "第三个指标",
  ]);
});

test("目标表单打开期间来源被改名，只改目标数不把追踪指标清成手记", async ({ page, request }) => {
  await loginApi(request);
  const task = await orderTask(request);
  const oldSource = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "旧指标" };
  expect(
    (
      await request.patch(`/api/tasks/${task.id}`, {
        data: {
          metricSources: [oldSource],
          goal: { target: 1000, unit: "粉", dueAt: null, metric: "reported:旧指标" },
        },
      })
    ).status(),
  ).toBe(200);

  await login(page);
  await openOrderProject(page);
  await page.getByTestId("project-open-group").click();
  await page.getByTestId("task-goal").click();
  const form = page.getByTestId("task-goal-form");
  await expect(form.getByTestId("task-goal-metric")).toHaveValue("reported:旧指标");

  const newSource = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "新指标" };
  expect(
    (
      await request.patch(`/api/tasks/${task.id}`, {
        data: {
          metricSources: [newSource],
          goal: { target: 1000, unit: "粉", dueAt: null, metric: "reported:新指标" },
        },
      })
    ).status(),
  ).toBe(200);

  await expect(form.getByTestId("task-goal-metric")).toHaveValue("reported:新指标");
  await expect(form.getByTestId("task-goal-metric-switch")).toHaveCount(0);

  await form.getByTestId("task-goal-target").fill("2000");
  await form.getByTestId("task-goal-save").click();
  await expect(form).toHaveCount(0);
  expect((await orderTask(request)).goal).toEqual({
    target: 2000,
    unit: "粉",
    dueAt: null,
    metric: "reported:新指标",
  });

  await page.getByTestId("task-goal").click();
  await form.getByTestId("task-goal-metric").selectOption("");
  await form.getByTestId("task-goal-save").click();
  await expect(form).toHaveCount(0);
  expect((await orderTask(request)).goal?.metric).toBeNull();
});

test("reported 指标名带首尾空白的 40 字不被截断，超过 40 字提示错误", async ({ page, request }) => {
  await loginApi(request);
  await login(page);
  await openOrderProject(page);

  const forty = "长".repeat(40);
  await page.getByTestId("project-metric-add").click();
  let form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill(` ${forty} `);
  await form.getByTestId("metric-source-save").click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText(forty);
  expect((await orderTask(request)).metricSources).toEqual([
    { kind: "reported", platform: "xiaohongshu", label: forty },
  ]);

  await page.getByTestId("project-metric-add").click();
  form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("长".repeat(41));
  await form.getByTestId("metric-source-save").click();
  await expect(form.getByTestId("metric-source-error")).toHaveText("指标名最多 40 个字");
  await expect(page.getByTestId("project-metric")).toHaveCount(1);
});

test("保存或补读在途时切页返回仍锁定指标修改，503 后保持失步锁定，重试成功恢复", async ({ page, request }) => {
  const socket = await proxyPush(page);
  await loginApi(request);
  const initial = await orderTask(request);
  const first = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "已有指标" };
  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { metricSources: [first] } })).status()).toBe(200);

  await login(page);
  await openOrderProject(page);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  let releasePatch = () => {};
  const patchGate = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let patchHeld = false;
  await page.route("**/api/tasks/*", async (route) => {
    patchHeld = true;
    await patchGate;
    await route.fulfill({ response: await route.fetch() });
  });

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("新指标");
  await form.getByTestId("metric-source-save").click();
  await expect.poll(() => patchHeld).toBe(true);

  const syncing = page.getByTestId("project-metrics-syncing");
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  await page.getByTestId("today-nav").click();
  await openOrderProject(page);
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { cadence: "每周二" } })).status()).toBe(200);
  await expect(page.getByTestId("project-cadence")).toContainText("每周二");
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  let releaseR1 = () => {};
  const r1Gate = new Promise<void>((resolve) => {
    releaseR1 = resolve;
  });
  let releaseR2 = () => {};
  const r2Gate = new Promise<void>((resolve) => {
    releaseR2 = resolve;
  });
  let reads = 0;
  let r1Held = false;
  let r2Held = false;
  await page.route(TASK_READS, async (route) => {
    reads += 1;
    if (reads === 1) {
      r1Held = true;
      await r1Gate;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "补读失败" }),
      });
      return;
    }
    if (reads === 2) {
      const response = await route.fetch();
      r2Held = true;
      await r2Gate;
      await route.fulfill({ response });
      return;
    }
    await route.fallback();
  });

  socket.offline = true;
  const patchDone = page.waitForResponse(
    (res) => res.request().method() === "PATCH" && res.url().includes("/api/tasks/"),
  );
  releasePatch();
  await patchDone;
  await page.unroute("**/api/tasks/*");
  await expect.poll(() => r1Held).toBe(true);

  await page.getByTestId("today-nav").click();
  await openOrderProject(page);
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  releaseR1();
  const notice = page.getByTestId("project-metrics-refresh-failed");
  await expect(notice).toBeVisible();
  await expect(syncing).toHaveCount(0);
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  await notice.getByRole("button", { name: "重新读取" }).click();
  await expect.poll(() => r2Held).toBe(true);
  await page.getByTestId("today-nav").click();
  await openOrderProject(page);
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  const r2Done = page.waitForResponse((res) => isTaskRead(res.url()) && res.status() === 200);
  releaseR2();
  await r2Done;
  await expect(syncing).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("已有指标");
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("新指标");
  await expect(page.getByTestId("project-metric-add")).toBeEnabled();
  expect((await orderTask(request)).metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
    "已有指标",
    "新指标",
  ]);
});

test("写入前发出的旧补读在写入后返回，不会覆盖或解锁指标失步状态", async ({ page, request }) => {
  const socket = await proxyPush(page);
  await loginApi(request);
  const initial = await orderTask(request);
  const first = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "已有指标" };
  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { metricSources: [first] } })).status()).toBe(200);

  await login(page);
  await openOrderProject(page);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  let releasePatch = () => {};
  const patchGate = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let patchHeld = false;
  await page.route("**/api/tasks/*", async (route) => {
    patchHeld = true;
    await patchGate;
    await route.fulfill({ response: await route.fetch() });
  });

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("新指标");
  await form.getByTestId("metric-source-save").click();
  await expect.poll(() => patchHeld).toBe(true);

  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { cadence: "每周三" } })).status()).toBe(200);
  await expect(page.getByTestId("project-cadence")).toContainText("每周三");

  let releaseR0 = () => {};
  const r0Gate = new Promise<void>((resolve) => {
    releaseR0 = resolve;
  });
  let reads = 0;
  let r0Held = false;
  await page.route(TASK_READS, async (route) => {
    reads += 1;
    if (reads === 1) {
      const response = await route.fetch();
      r0Held = true;
      await r0Gate;
      await route.fulfill({ response });
      return;
    }
    if (reads === 2) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "补读失败" }),
      });
      return;
    }
    await route.fallback();
  });

  socket.offline = true;
  const sideCount = socket.sides.length;
  await socket.sides.at(-1)?.close();
  await expect.poll(() => socket.sides.length).toBe(sideCount + 1);
  await expect.poll(() => r0Held).toBe(true);

  const patchDone = page.waitForResponse(
    (res) => res.request().method() === "PATCH" && res.url().includes("/api/tasks/"),
  );
  releasePatch();
  await patchDone;
  await page.unroute("**/api/tasks/*");

  const notice = page.getByTestId("project-metrics-refresh-failed");
  await expect(notice).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  const r0Done = page.waitForResponse((res) => isTaskRead(res.url()) && res.status() === 200);
  releaseR0();
  await r0Done;
  await settleRender(page);

  await expect(notice).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  await page.unroute(TASK_READS);
  await notice.getByRole("button", { name: "重新读取" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("已有指标");
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("新指标");
  await expect(page.getByTestId("project-metric-add")).toBeEnabled();
});

type BufferedPush = {
  bufferTaskUpdates: boolean;
  buffered: { send: () => void; cadence: string; sources: string[] }[];
};

const bufferedPush = async (page: Page): Promise<BufferedPush> => {
  const control: BufferedPush = { bufferTaskUpdates: false, buffered: [] };
  let activeSide = -1;
  await page.routeWebSocket("**/api/ws", (ws) => {
    const server = ws.connectToServer();
    activeSide += 1;
    const side = activeSide;
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (side !== activeSide) return;
      if (control.bufferTaskUpdates && typeof message === "string") {
        const parsed = JSON.parse(message) as { type?: string; task?: TopicTask };
        if (parsed.type === "task_updated" && parsed.task !== undefined) {
          const sources = parsed.task.metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind));
          control.buffered.push({ send: () => ws.send(message), cadence: parsed.task.cadence, sources });
          return;
        }
      }
      ws.send(message);
    });
  });
  return control;
};

test("确认补读在途时收到迟到的旧 task_updated 推送不解锁也不丢弃已保存指标", async ({ page, request }) => {
  const push = await bufferedPush(page);
  await loginApi(request);
  const initial = await orderTask(request);
  const first = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "原指标" };
  expect(
    (await request.patch(`/api/tasks/${initial.id}`, { data: { metricSources: [first], cadence: "初始" } })).status(),
  ).toBe(200);

  await login(page);
  await openOrderProject(page);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  let releasePatch = () => {};
  const patchGate = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let patchHeld = false;
  await page.route("**/api/tasks/*", async (route) => {
    patchHeld = true;
    await patchGate;
    await route.fulfill({ response: await route.fetch() });
  });

  await page.getByTestId("project-metric-add").click();
  const form = page.getByTestId("project-metric-form");
  await form.getByTestId("metric-source-kind").selectOption("reported");
  await form.getByTestId("metric-source-label").fill("已保存指标");
  await form.getByTestId("metric-source-save").click();
  await expect.poll(() => patchHeld).toBe(true);

  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { cadence: "旧一" } })).status()).toBe(200);
  await expect(page.getByTestId("project-cadence")).toContainText("旧一");

  push.bufferTaskUpdates = true;
  expect((await request.patch(`/api/tasks/${initial.id}`, { data: { cadence: "旧二" } })).status()).toBe(200);
  await expect.poll(() => push.buffered.length).toBe(1);
  expect(push.buffered[0]?.cadence).toBe("旧二");

  let releaseR1 = () => {};
  const r1Gate = new Promise<void>((resolve) => {
    releaseR1 = resolve;
  });
  let reads = 0;
  let r1Held = false;
  await page.route(TASK_READS, async (route) => {
    reads += 1;
    if (reads === 1) {
      const response = await route.fetch();
      r1Held = true;
      await r1Gate;
      await route.fulfill({ response });
      return;
    }
    await route.fallback();
  });

  const patchDone = page.waitForResponse(
    (res) => res.request().method() === "PATCH" && res.url().includes("/api/tasks/"),
  );
  releasePatch();
  await patchDone;
  await page.unroute("**/api/tasks/*");
  await expect.poll(() => r1Held).toBe(true);

  await page.getByTestId("today-nav").click();
  await openOrderProject(page);
  const syncing = page.getByTestId("project-metrics-syncing");
  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();

  push.buffered[0]?.send();
  await settleRender(page);

  await expect(syncing).toBeVisible();
  await expect(page.getByTestId("project-metric-add")).toBeDisabled();
  await expect(page.getByTestId("project-metric-edit").first()).toBeDisabled();
  await expect(page.getByTestId("project-metric-remove").first()).toBeDisabled();
  await expect(page.getByTestId("project-cadence")).toContainText("旧一");

  push.bufferTaskUpdates = false;
  releaseR1();

  await expect(syncing).toHaveCount(0);
  await expect(page.getByTestId("project-metrics-refresh-failed")).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(2);
  await expect(page.getByTestId("project-metric").nth(0)).toContainText("原指标");
  await expect(page.getByTestId("project-metric").nth(1)).toContainText("已保存指标");
  await expect(page.getByTestId("project-metric-add")).toBeEnabled();

  await page.getByTestId("project-metric-add").click();
  const nextForm = page.getByTestId("project-metric-form");
  await nextForm.getByTestId("metric-source-kind").selectOption("reported");
  await nextForm.getByTestId("metric-source-label").fill("下一指标");
  await nextForm.getByTestId("metric-source-save").click();
  await expect(nextForm).toHaveCount(0);
  await expect(page.getByTestId("project-metric")).toHaveCount(3);
  expect((await orderTask(request)).metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
    "原指标",
    "已保存指标",
    "下一指标",
  ]);
});

test("在途指标改名与移除 PATCH 不会覆盖并发保存的新目标数", async ({ context, page, request }) => {
  await loginApi(request);
  const initial = await orderTask(request);
  const first = { kind: "reported" as const, platform: "xiaohongshu" as const, label: "原指标" };
  expect(
    (
      await request.patch(`/api/tasks/${initial.id}`, {
        data: {
          metricSources: [first],
          goal: { target: 1000, unit: "粉", dueAt: null, metric: "reported:原指标" },
        },
      })
    ).status(),
  ).toBe(200);

  await login(page);
  await openOrderProject(page);
  await expect(page.getByTestId("project-metric")).toHaveCount(1);

  const groupPage = await context.newPage();
  try {
    await groupPage.goto("/g/grp_order");
    await expect(groupPage.getByTestId("task-goal")).toHaveText(/1000 粉/);

    let releaseRename = () => {};
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let renameHeld = false;
    await page.route("**/api/tasks/*", async (route) => {
      renameHeld = true;
      await renameGate;
      await route.fulfill({ response: await route.fetch() });
    });

    await page.getByTestId("project-metric").first().getByTestId("project-metric-edit").click();
    const form = page.getByTestId("project-metric-form");
    await form.getByTestId("metric-source-label").fill("新指标");
    await form.getByTestId("metric-source-save").click();
    await expect.poll(() => renameHeld).toBe(true);

    await groupPage.getByTestId("task-goal").click();
    await groupPage.getByTestId("task-goal-target").fill("2000");
    await groupPage.getByTestId("task-goal-save").click();
    await expect(groupPage.getByTestId("task-goal-form")).toHaveCount(0);
    await expect(groupPage.getByTestId("task-goal")).toHaveText(/2000 粉/);
    expect((await orderTask(request)).goal?.target).toBe(2000);

    const renameDone = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/api/tasks/"),
    );
    releaseRename();
    await renameDone;
    await page.unroute("**/api/tasks/*");
    await expect(form).toHaveCount(0);

    const afterRename = await orderTask(request);
    expect(afterRename.metricSources).toEqual([{ kind: "reported", platform: "xiaohongshu", label: "新指标" }]);
    expect(afterRename.goal).toEqual({ target: 2000, unit: "粉", dueAt: null, metric: "reported:新指标" });
    await expect(page.getByTestId("project-progress")).toContainText("2000 粉");
    await expect(page.getByTestId("project-metric").first()).toContainText("新指标目标");

    let releaseRemove = () => {};
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    let removeHeld = false;
    await page.route("**/api/tasks/*", async (route) => {
      removeHeld = true;
      await removeGate;
      await route.fulfill({ response: await route.fetch() });
    });

    await page.getByTestId("project-metric").first().getByTestId("project-metric-remove").click();
    await expect.poll(() => removeHeld).toBe(true);

    await groupPage.getByTestId("task-goal").click();
    await groupPage.getByTestId("task-goal-target").fill("3000");
    await groupPage.getByTestId("task-goal-save").click();
    await expect(groupPage.getByTestId("task-goal-form")).toHaveCount(0);
    expect((await orderTask(request)).goal?.target).toBe(3000);

    const removeDone = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/api/tasks/"),
    );
    releaseRemove();
    await removeDone;
    await page.unroute("**/api/tasks/*");

    const afterRemove = await orderTask(request);
    expect(afterRemove.metricSources).toEqual([]);
    expect(afterRemove.goal).toEqual({ target: 3000, unit: "粉", dueAt: null, metric: null });
    await expect(page.getByTestId("project-progress")).toContainText("3000 粉");
  } finally {
    await groupPage.close();
  }
});
