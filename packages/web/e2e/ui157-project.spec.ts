import { TEAM_TITLE, expect, handoffFromService, login, teamItem, test } from "./fixtures";

const DESKTOP = { width: 1440, height: 738 };

test("新项目首屏能看见队员和已确认的第一步，且能把指令放入输入框", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await login(page);
  await page.getByTestId("new-project").click();
  await page.getByTestId("new-project-input").fill("推广白泽的开源仓库，年底 1000 星");
  await page.getByTestId("new-project-submit").click();
  const offer = page.getByTestId("project-offer");
  const firstStep = await offer.getByTestId("project-offer-first-step").innerText();
  await offer.getByTestId("project-offer-start").click();

  const team = page.getByTestId("project-team-preview");
  await expect(team).toContainText("主助理");
  await expect(team).toContainText("小内");
  await expect(team).toContainText("小社");
  await expect(team).toBeInViewport({ ratio: 1 });
  const step = page.getByTestId("project-first-step");
  await expect(step).toContainText(firstStep);
  await expect(step).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("project-open-group")).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("还没有待处理事项或成果")).toBeInViewport({ ratio: 1 });

  const useStep = step.getByRole("button", { name: "用这条指令" });
  await useStep.focus();
  await page.keyboard.press("Enter");
  const composer = page.getByTestId("project-composer-input");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(firstStep);
  await composer.fill("补充项目背景");
  await useStep.click();
  await expect(composer, "已有草稿保留").toHaveValue("补充项目背景");
  await composer.fill(firstStep);
  await page.getByTestId("project-composer-send").click();
  await expect(page.getByTestId("project-latest-turn")).toContainText(firstStep);
  await expect(step).toHaveCount(0);
});

test("进群是项目的主入口，键盘打开更多操作后才显示解散", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await login(page);
  await teamItem(page).click();
  await expect(page.getByTestId("project-open-group")).toHaveClass(/primary-button/);
  await expect(page.getByRole("button", { name: "解散群" })).toBeHidden();
  const more = page.getByText("更多操作", { exact: true });
  await more.focus();
  await page.keyboard.press("Enter");
  const archive = page.getByRole("button", { name: "解散群" });
  await expect(archive).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(archive).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "解散这个群" })).toContainText("解散后找不回来");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "解散这个群" })).toBeHidden();
  await expect(archive).toBeFocused();
  await expect(teamItem(page)).toBeVisible();
});

test("390px 的项目页和群头都能在视口内阅读和操作", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.getByTestId("nav-open").click();
  await teamItem(page).click();
  const open = page.getByTestId("project-open-group");
  await expect(open).toBeInViewport({ ratio: 1 });
  const more = page.getByText("更多操作", { exact: true });
  await more.click();
  await expect(page.getByRole("button", { name: "解散群" })).toBeInViewport({ ratio: 1 });
  await more.press("Escape");
  await open.click();
  await expect(page.getByTestId("task-current")).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("task-card").getByText(/^截止 /)).toBeInViewport({ ratio: 1 });
});

test("交接前后在群头直接看到谁负责和是否确认", async ({ page, request }) => {
  await page.setViewportSize(DESKTOP);
  await login(page);
  const card = await handoffFromService(page, request);
  const header = page.locator(".chat-header");
  const owner = header.getByTestId("task-current");
  await expect(owner).toHaveText("负责人 小服");
  const state = header.getByTestId("task-handoff-status");
  await expect(state).toHaveText("等待小采确认接手");
  await expect(owner).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("task-card").getByTestId("task-current")).toHaveCount(0);

  expect((await request.post("/api/test/handoff/accept")).status()).toBe(204);
  await expect(owner).toHaveText("负责人 小采");
  await expect(state).toHaveText("已确认接手");
  await expect(card.getByTestId("handoff-next")).toContainText("最早到货日");

  await page.reload();
  await expect(owner).toHaveText("负责人 小采");
  await expect(state).toHaveText("已确认接手");
});

test("交接卡不在当前消息页时，群头仍提示待确认，收到确认后移除提示", async ({ page, request }) => {
  expect((await request.post("/api/test/handoff/pending")).status()).toBe(201);
  await login(page);
  await teamItem(page).click();
  await page.getByTestId("project-open-group").click();
  const status = page.getByTestId("task-handoff-status");
  await expect(page.getByTestId("handoff-card")).toHaveCount(0);
  await expect(status).toContainText("等待确认接手");
  expect((await request.post("/api/test/handoff/accept")).status()).toBe(204);
  await expect(status).toHaveCount(0);
});

test("群头负责人和任务截止以正文大小显示", async ({ page, request }) => {
  await login(page);
  await handoffFromService(page, request);
  await expect(page.getByTestId("task-current")).toHaveCSS("font-size", "14px");
  const task = page.getByTestId("task-card");
  const deadline = task.getByText(/^截止 /);
  await expect(deadline).toHaveCSS("font-size", "14px");
  const decisionColor = await task.evaluate((el) => {
    const sample = document.createElement("span");
    sample.style.color = "var(--fg-2)";
    el.append(sample);
    const color = getComputedStyle(sample).color;
    sample.remove();
    return color;
  });
  await expect(deadline).toHaveCSS("color", decisionColor);
});

test("同一目标在首页与项目详情共享轨道和填充外观，保留读数单位", async ({ page, request }) => {
  expect((await request.post("/api/test/project-goal")).status()).toBe(204);
  await page.setViewportSize(DESKTOP);
  await login(page);
  const today = page.getByTestId("today-running").getByTestId("today-row").filter({ hasText: TEAM_TITLE });
  const todayBar = today.locator("progress");
  await expect(today).toContainText("412 / 1000 星");
  const appearance = (element: Element) => {
    const base = getComputedStyle(element);
    return {
      height: base.height,
      border: base.borderWidth,
      radius: base.borderRadius,
      accent: base.accentColor,
      track: getComputedStyle(element, "::-webkit-progress-bar").backgroundColor,
      fill: getComputedStyle(element, "::-webkit-progress-value").backgroundColor,
    };
  };
  const todayStyle = await todayBar.evaluate(appearance);
  await teamItem(page).click();
  const project = page.getByTestId("project-progress");
  await expect(project).toContainText("412 / 1000 星");
  await expect(project.getByTestId("project-goal-week")).toHaveText("本周 +37");
  const projectBar = project.locator("progress");
  await expect(projectBar).toHaveAttribute("value", "412");
  await expect(projectBar).toHaveAttribute("max", "1000");
  expect(await projectBar.evaluate(appearance)).toEqual(todayStyle);
});

test("新项目弹窗聚焦目标输入，首页仍能直接开牌桌", async ({ page }) => {
  await login(page);
  await page.getByTestId("new-project").click();
  const dialog = page.getByTestId("new-project-dialog");
  await expect(dialog.getByTestId("new-project-input")).toBeFocused();
  await expect(dialog.getByRole("button")).toHaveText(["取消", "交给主助理"]);
  await dialog.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "和 AI 打一局" }).click();
  await expect(page).toHaveURL(/\/p\/grp_poker_/);
  await expect(page.getByTestId("poker-project")).toBeVisible();
});
