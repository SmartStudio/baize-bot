import { expect, test, login, openBot, openSeededBot, skillRow, type Page } from "./fixtures";

const thread = (page: Page) => page.getByTestId("message-list");
const bottomDistance = (page: Page) =>
  thread(page).evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);

for (const viewport of [
  { width: 1440, height: 738 },
  { width: 1280, height: 720 },
  { width: 1280, height: 640 },
]) {
  test(`${viewport.width} × ${viewport.height} 展开技能时仍能阅读最后一组问答和更早的消息`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await login(page);
    await openSeededBot(page, "小销");
    const offer = page.getByTestId("skill-offer");
    await offer.getByTestId("skill-offer-save").click();
    await expect(offer).toHaveAttribute("data-status", "saved");
    const latest = ["报价已核对了吗？", "两份报价都核对过了。"] as const;
    const history = [...Array.from({ length: 12 }, (_, i) => `报价往来第 ${i + 1} 条`), ...latest];
    for (const [i, text] of history.entries()) {
      const pushed = await page.request.post("/api/test/messages", {
        data: { groupId: "grp_sales", text, ...(i % 2 ? { botId: "bot_sales" } : {}) },
      });
      expect(pushed.status()).toBe(204);
    }
    await expect(page.getByTestId("bot-panel")).toBeVisible();
    await expect(thread(page).getByText(latest[1])).toBeInViewport({ ratio: 1 });
    const know = page.getByTestId("bot-know-toggle");
    await know.click();
    const skill = skillRow(page, "Initech 报价");
    const toggle = skill.getByTestId("bot-skill-toggle");
    await toggle.click();
    await expect(skill.getByTestId("bot-skill-step")).toHaveCount(3);
    await expect.poll(() => bottomDistance(page), "打开资料时仍贴着消息底部").toBeLessThan(2);
    for (const text of latest) await expect(thread(page).getByText(text)).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("composer-input")).toBeInViewport({ ratio: 1 });
    expect(await thread(page).evaluate((list) => list.clientHeight), "消息区留足问答上下文").toBeGreaterThanOrEqual(
      200,
    );

    if (viewport.width === 1440) {
      await page.setViewportSize({ width: 1280, height: 640 });
      await expect.poll(() => bottomDistance(page), "资料展开时缩小窗口，仍贴着消息底部").toBeLessThan(2);
      for (const text of latest) await expect(thread(page).getByText(text)).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("composer-input")).toBeInViewport({ ratio: 1 });
    }

    const knowledge = page.getByTestId("bot-know");
    const scrollTop = await knowledge.evaluate((panel) => {
      panel.scrollTop = panel.scrollHeight;
      return panel.scrollTop;
    });
    expect(scrollTop, "资料超高时能独立滚动").toBeGreaterThan(0);
    await expect.poll(() => bottomDistance(page), "滚资料不滚消息").toBeLessThan(2);

    const message = thread(page).getByText("报价往来第 6 条", { exact: true });
    const offset = () =>
      message.evaluate((element) => {
        const list = element.closest("[data-testid=message-list]");
        if (list === null) throw new Error("消息列表不存在");
        return Math.abs(element.getBoundingClientRect().top - list.getBoundingClientRect().top);
      });
    await message.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await expect.poll(offset).toBeLessThan(1);
    await toggle.click();
    await expect(skill.getByTestId("bot-skill-step")).toHaveCount(0);
    await expect.poll(offset, "收起步骤时保留上翻后的阅读位置").toBeLessThan(1);
    await toggle.click();
    await expect(skill.getByTestId("bot-skill-step")).toHaveCount(3);
    await expect.poll(offset, "再次展开步骤时保留阅读位置").toBeLessThan(1);
    if (viewport.width === 1440) {
      await page.setViewportSize(viewport);
      await expect.poll(offset, "放大窗口时保留上翻后的阅读位置").toBeLessThan(1);
    }
    await know.click();
    await expect.poll(offset, "收起资料时保留阅读位置").toBeLessThan(1);
  });
}

test("设置把已登录站点显示为静态的暂不可用说明", async ({ page }) => {
  await login(page);
  await openBot(page, "小销");
  const row = page.getByTestId("bot-panel").locator(".row-card").filter({ hasText: "已登录站点" });
  await expect(row).toContainText("暂不可用");
  await expect(row.locator("svg, button, a")).toHaveCount(0);
});

test("说明立即创建，并可从提示命名、设置职责和撤销", async ({ page }) => {
  await login(page);
  await page.getByTestId("team-nav").click();
  const create = page.getByTestId("new-bot");
  await expect(create).toHaveAccessibleDescription(/立即创建/);
  await create.click();
  const notice = page.getByTestId("bot-created-notice");
  const configure = notice.getByRole("button", { name: "命名和设置职责" });
  await configure.focus();
  await page.keyboard.press("Enter");
  const name = page.getByRole("textbox", { name: "名字" });
  await expect(name).toBeFocused();
  await name.fill("报价复核助手");
  await page.getByTestId("edit-bot-description").fill("复核报价和折扣");
  await page.getByTestId("edit-bot-save").click();
  await expect(page.getByTestId("chat-title")).toHaveText("报价复核助手");
  await expect(page.getByTestId("bot-header-description")).toHaveText("复核报价和折扣");
  await expect(configure).toBeFocused();
  await notice.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByTestId("team-bot")).toHaveCount(3);
});

test("复制前显示实际分享清单及整组限制", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await login(page);
  await openBot(page, "小服");
  await page.getByTestId("bot-share").click();
  const dialog = page.getByTestId("share-dialog");
  const scope = dialog.getByRole("region", { name: "分享清单" });
  await expect(scope.getByText("回客户先称呼对方名字")).toBeInViewport();
  await expect(scope).not.toContainText("Lisa 喜欢先看结论");
  await expect(scope.getByText(/插件.*整组/)).toBeInViewport();
  await expect(scope).toContainText("2 个");
  await dialog.getByTestId("share-more").click();
  await dialog.getByTestId("share-plugins").uncheck();
  await expect(scope.getByText(/插件.*整组/)).toBeAttached();
  await expect(scope.getByText("不带插件")).toBeAttached();
  await dialog.getByTestId("share-copy").click();
  const link = dialog.getByTestId("share-link");
  await expect(link).toHaveValue(/#/);
  const pack = JSON.parse(Buffer.from((await link.inputValue()).split("#")[1] ?? "", "base64url").toString("utf8"));
  expect(pack.plugins).toEqual([]);
  expect(pack.preferences).toContainEqual({ text: "回客户先称呼对方名字" });

  await dialog.getByTestId("share-close").click();
  await openBot(page, "小销");
  await page.getByTestId("bot-share").click();
  await expect(scope.getByText("Globex 报价", { exact: false })).toBeInViewport();
  await expect(scope.getByRole("checkbox", { name: /技能 3 个.*整组/ })).toBeChecked();
  await dialog.getByTestId("share-copy").click();
  await expect(link).toHaveValue(/#/);
  const salesPack = JSON.parse(
    Buffer.from((await link.inputValue()).split("#")[1] ?? "", "base64url").toString("utf8"),
  );
  expect(salesPack.skills.map(({ name }: { name: string }) => name)).toContain("Globex 报价");
});

test("品牌手册标清原稿和采用稿，只突出改动片段", async ({ page }) => {
  await login(page);
  const before = "把红色样衣寄给陈女士。";
  const after = "把蓝色样衣寄给王女士。";
  const stored = await page.request.put("/api/brand", {
    data: {
      facts: "",
      voice: "",
      taboo: "",
      assetsDir: null,
      version: 0,
      edits: [{ draftId: "draft_reply", before, after, at: new Date().toISOString() }],
    },
  });
  expect(stored.status()).toBe(200);
  await page.getByTestId("team-nav").click();
  await page.getByTestId("brand-open").click();
  const row = page.getByTestId("brand-edit");
  const original = row.getByTestId("brand-edit-before");
  const adopted = row.getByTestId("brand-edit-after");
  await expect(row).toContainText("原稿");
  await expect(row).toContainText("采用稿");
  await expect(original).toHaveText(before);
  await expect(adopted).toHaveText(after);
  await expect(original.locator("del")).toHaveText(["红", "陈"]);
  await expect(adopted.locator("ins")).toHaveText(["蓝", "王"]);
});
