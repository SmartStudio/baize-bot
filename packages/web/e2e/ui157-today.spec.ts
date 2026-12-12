import { ProjectResponse, TodayResponse } from "@baize/shared";
import { expect, login, openTeamGroup, TEAM_TITLE, teamItem, test } from "./fixtures";

test.use({ viewport: { width: 1440, height: 738 } });

test("先核对报价邮件，再一次性批准，原位置保留审批回执和进度入口", async ({ page }) => {
  await login(page);
  const pending = page.getByTestId("today-pending");
  const row = pending.getByTestId("today-row").filter({ hasText: "发送 Globex" });
  const count = Number(await pending.getByTestId("today-section-count").innerText());

  await row.getByText("查看审批内容", { exact: true }).click();
  await expect(row.getByText("收件人", { exact: true })).toBeVisible();
  await expect(row.getByText("lisa@globex.example", { exact: true })).toBeVisible();
  await expect(row.getByText("发件账号", { exact: true })).toBeVisible();
  await expect(row.getByText("sales@baize.example", { exact: true })).toBeVisible();
  await expect(row.getByText("Lisa，你好", { exact: false })).toBeVisible();
  await expect(row.getByText("仅这一次", { exact: true }).last()).toBeVisible();
  const approval = row.getByRole("button", { name: "批准" });
  const body = await row.getByText("Lisa，你好", { exact: false }).boundingBox();
  if (body === null) throw new Error("没有显示邮件正文");
  expect((await approval.boundingBox())?.y, "读完邮件后再决定是否批准").toBeGreaterThanOrEqual(body.y + body.height);

  const decision = page.waitForRequest((request) => request.url().endsWith("/api/approvals/apr_today_publish"));
  await approval.click();
  expect((await decision).postDataJSON()).toEqual({ decision: "approved", scope: "once" });
  await expect(pending.getByTestId("today-section-count")).toHaveText(String(count - 1));
  await expect(row).toContainText("已批准 · 执行结果待核对");
  await expect(row.getByRole("button", { name: "拒绝" })).toHaveCount(0);
  const progress = row.getByRole("button", { name: "查看执行进度" });
  await expect(progress).toBeInViewport({ ratio: 1 });
  await progress.click();
  await expect(page).toHaveURL(/\/g\/grp_buy$/);
  await expect(page.getByTestId("approval-card").filter({ hasText: "Globex X3 报价确认邮件" })).toHaveAttribute(
    "data-status",
    "approved",
  );
});

test("窄菜单栏可核对审批主题、正文和账号", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 560 });
  await login(page);
  await page.goto("/menubar");
  const row = page.getByTestId("menubar-page").getByTestId("today-row").filter({ hasText: "发送 Globex" });
  await row.getByText("查看审批内容", { exact: true }).click();
  await expect(row.getByText("主题", { exact: true })).toBeVisible();
  await expect(row.getByText("正文", { exact: true })).toBeVisible();
  await expect(row.getByText("sales@baize.example", { exact: true })).toBeVisible();
  await expect(row.getByText("lisa@globex.example", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "批准" })).toBeVisible();
});

test("审批摘要只有命令时仍可回原任务，拒绝后收起审批行", async ({ page, request }) => {
  expect((await request.post("/api/test/today/pending", { data: { title: "新来的合同发送确认" } })).status()).toBe(204);
  await login(page);
  const row = page.getByTestId("today-pending").getByTestId("today-row").filter({ hasText: "新来的合同发送确认" });
  await row.getByRole("button", { name: "查看原任务" }).click();
  await expect(page).toHaveURL(/\/g\/grp_sales$/);
  await expect(page.getByTestId("approval-card").filter({ hasText: "新来的合同发送确认" })).toBeVisible();
  await page.getByTestId("today-nav").click();
  await row.getByRole("button", { name: "拒绝" }).click();
  await expect(row).toHaveCount(0);
});

test("项目审批保留可读摘要并支持核对实际参数", async ({ page, request }) => {
  expect(
    (
      await request.post("/api/test/approval", {
        data: { action: "message_person", groupId: "grp_order" },
      })
    ).status(),
  ).toBe(201);
  await page.route("**/api/projects/grp_order", async (route) => {
    const response = await route.fetch();
    const data = ProjectResponse.parse(await response.json());
    const pending = data.pending.map((item) =>
      item.kind !== "approval"
        ? item
        : {
            ...item,
            approval: {
              ...item.approval,
              view: {
                kind: "mcp",
                server: "助理浏览器",
                tool: "browser_click",
                params: [
                  { key: "文字", value: "提交报价" },
                  { key: "recipient", value: "lisa@globex.example" },
                ],
              },
            },
          },
    );
    await route.fulfill({ response, json: { ...data, pending } });
  });
  await login(page);
  await teamItem(page).click();
  const row = page.getByTestId("project-pending").getByTestId("today-row");
  await expect(row.getByText("文字=提交报价", { exact: true })).toBeVisible();
  await row.getByText("查看审批内容", { exact: true }).click();
  await expect(row.getByText("lisa@globex.example", { exact: true })).toBeVisible();
});

test("今天展开一次即可连读五条草稿，成果在整行展示", async ({ page, request }) => {
  let bodies: string[] = [];
  await page.route("**/api/today", async (route) => {
    const response = await route.fetch();
    const data = TodayResponse.parse(await response.json());
    const plan = data.pending.find((item) => item.kind === "plan");
    bodies = (plan?.drafts ?? []).map(({ content }) => content.text);
    const result = data.done[0];
    if (result === undefined) throw new Error("样例应有成果");
    await route.fulfill({
      response,
      json: {
        ...data,
        done: Array.from({ length: 6 }, (_, index) => ({ ...result, title: `${result.title} ${index + 1}` })),
      },
    });
  });
  expect((await request.post("/api/test/today", { data: { mode: "full" } })).status()).toBe(204);
  expect((await request.post("/api/test/today/pending", { data: { title: "核对下一批交付确认" } })).status()).toBe(204);
  await login(page);
  const pending = page.getByTestId("today-pending");
  await expect(pending.getByTestId("today-section-count")).toHaveText("7");
  const done = page.getByTestId("today-done");
  const row = pending.getByTestId("today-row").filter({ hasText: "本周推广计划" });
  const pendingBefore = await pending.boundingBox();
  const doneBefore = await done.boundingBox();
  expect(doneBefore?.x ?? 0, "折叠时成果在待办右侧").toBeGreaterThan(pendingBefore?.x ?? 0);
  expect(doneBefore?.y ?? 0, "待办结束前可以看到成果").toBeLessThan(
    (pendingBefore?.y ?? 0) + (pendingBefore?.height ?? 0),
  );
  await row.getByTestId("today-expand").focus();
  await row.getByTestId("today-expand").press("Enter");
  const card = row.getByTestId("plan-card");
  await expect(card.getByTestId("plan-draft")).toHaveCount(5);
  expect(bodies).toHaveLength(5);
  for (const body of bodies) {
    await expect(card.getByText(body, { exact: true })).toBeVisible();
  }
  const pendingAfter = await pending.boundingBox();
  expect(pendingAfter?.width ?? 0, "展开计划后待办通栏").toBeGreaterThan((pendingBefore?.width ?? 0) * 1.5);
  const rows = done.getByTestId("today-row");
  await expect(rows).toHaveCount(6);
  const first = await rows.first().boundingBox();
  const second = await rows.nth(1).boundingBox();
  expect(first?.y, "桌面两列并排展示成果").toEqual(second?.y);
  expect(second?.x ?? 0).toBeGreaterThan(first?.x ?? 0);

  const draft = card.getByTestId("plan-draft").first();
  await draft.getByTestId("plan-draft-toggle").click();
  await draft.getByTestId("draft-editor").fill("新增交付范围说明");
  await draft.getByTestId("plan-draft-toggle").click();
  await expect(draft.getByText("新增交付范围说明", { exact: true })).toBeVisible();
  await expect(card.getByTestId("plan-approve")).toHaveText("批准 5 条（改了 1 条）");
  await draft.getByText("查看修改前正文").click();
  await expect(draft.getByText("第一天就把排产会从两小时缩到二十分钟。", { exact: false })).toBeVisible();

  await page.setViewportSize({ width: 780, height: 720 });
  await expect(card.getByTestId("plan-approve")).toBeVisible();
  expect(await page.getByTestId("today-page").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    (await page.getByTestId("today-page").boundingBox())?.width ?? 0,
  );
});

test("今天页关键类别和排期文字在卡片上看得清", async ({ page }) => {
  await login(page);
  const section = page.getByTestId("today-next");
  const row = section.getByTestId("today-row").first();
  await expect(row).toBeVisible();
  const styles = await row.evaluate((element) => {
    const luminance = (color: string) =>
      (color.match(/[\d.]+/g) ?? []).slice(0, 3).reduce((sum, component, index) => {
        const part = Number(component) / 255;
        const linear = part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
        return sum + ([0.2126, 0.7152, 0.0722][index] ?? 0) * linear;
      }, 0);
    const background = luminance(getComputedStyle(element.closest("section") ?? element).backgroundColor);
    return Array.from(element.querySelectorAll(".today-kicker, small"), (label) => {
      const style = getComputedStyle(label);
      const text = luminance(style.color);
      return {
        fontSize: Number.parseFloat(style.fontSize),
        contrast: (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05),
      };
    });
  });
  expect(styles).toHaveLength(2);
  for (const style of styles) {
    expect(style.fontSize).toBeGreaterThanOrEqual(12);
    expect(style.contrast).toBeGreaterThanOrEqual(4.5);
  }
});

test("首页隐藏默认引导，真实消息保留作者、时间和原对话入口", async ({ page, request }) => {
  await login(page);
  await expect(page.getByTestId("today-composer-input")).toBeVisible();
  await expect(page.getByTestId("today-assistant-latest")).toHaveCount(0);

  const text = "报价单已核对，等你确认收件账号";
  expect(
    (
      await request.post("/api/test/messages", {
        data: { groupId: "grp_assistant", botId: "bot_assistant", text },
      })
    ).status(),
  ).toBe(204);
  const latest = page.getByTestId("today-assistant-latest");
  await expect(latest).toContainText("主助理");
  await expect(latest).toContainText(/\d{2}:\d{2}/);
  await expect(latest).toContainText(text);
  await latest.getByRole("button", { name: "查看主助理的上一条消息" }).click();
  await expect(page).toHaveURL(/\/g\/grp_assistant$/);
});

test("项目群交期草稿按输入框宽度展开，窄屏也保留账号和批准", async ({ page, request }) => {
  expect((await request.post("/api/test/project")).status()).toBe(204);
  await login(page);
  await openTeamGroup(page, TEAM_TITLE);
  const card = page.getByTestId("draft-card").filter({ hasText: "Globex 交期答疑" });
  const editor = card.getByTestId("draft-editor");
  await expect(editor).toHaveValue("200 台 X3 分三批交付，第一批下周发出。");
  const composer = await page.getByTestId("composer-input").boundingBox();
  const editorBox = await editor.boundingBox();
  expect(editorBox?.width ?? 0, "交期草稿编辑器接近聊天输入框宽度").toBeGreaterThan((composer?.width ?? 0) * 0.8);

  await page.setViewportSize({ width: 780, height: 720 });
  await editor.fill("200 台 X3 分三批交付，下周发出第一批。");
  await expect(card.getByTestId("draft-meta")).toContainText("X · @globex_x3");
  await expect(card.getByTestId("draft-approve")).toBeVisible();
});
