import { expect, login, openSettings, openTools, test, toolCard } from "./fixtures";

for (const viewport of [
  { width: 1440, height: 738 },
  { width: 375, height: 812 },
]) {
  test(`设置正文滚动时一直能关闭，切换分区从首行显示（${viewport.width}px）`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await login(page);
    await openSettings(page);

    const close = page.getByRole("button", { name: "关闭设置" });
    const sections = [
      { id: "tools", title: "插件", first: page.getByText("插件归你", { exact: false }) },
      { id: "usage", title: "用量", first: page.getByRole("heading", { name: /^本月/ }) },
      { id: "privacy", title: "数据与隐私", first: page.getByText("导出全部数据", { exact: true }) },
    ];

    for (const { id, title, first } of sections) {
      await page.getByTestId("settings-nav-accounts").click();
      const terminal = page.getByTestId("computer-terminal");
      await terminal.scrollIntoViewIfNeeded();
      await expect(terminal).toBeInViewport();
      await expect(page.getByTestId("browser-shared-login-note")).not.toBeInViewport();
      await expect(close).toBeInViewport({ ratio: 1 });
      await close.click({ trial: true });

      await page.getByTestId(`settings-nav-${id}`).click();
      await expect(page.getByRole("heading", { name: title, exact: true })).toBeInViewport({ ratio: 1 });
      expect(await page.getByRole("region", { name: title, exact: true }).evaluate((region) => region.scrollTop)).toBe(
        0,
      );
      await expect(first).toBeInViewport({ ratio: 1 });
    }

    await close.click();
    await expect(page.getByTestId("settings-window")).toHaveCount(0);
  });
}

test("插件按操作用途展示并更新执行前确认状态", async ({ page }) => {
  await login(page);
  await openTools(page);

  const tickets = toolCard(page, "工单系统");
  await tickets.getByTestId("tool-edit-assignment").click();
  const creating = tickets.getByRole("group", { name: "创建工单" });
  const lookingUp = tickets.getByRole("group", { name: "查询工单" });
  const create = creating.getByRole("switch", { name: "创建工单：执行前确认" });
  const lookup = lookingUp.getByRole("switch", { name: "查询工单：执行前确认" });
  await expect(create).toBeChecked();
  await expect(lookup).not.toBeChecked();
  await expect(creating.getByText("执行前确认", { exact: true })).toBeVisible();
  await expect(lookingUp.getByText("直接执行", { exact: true })).toBeVisible();

  await lookup.press("Space");
  await expect(lookup).toBeChecked();
  await expect(tickets.getByText("执行前确认", { exact: true })).toHaveCount(2);
  await expect(tickets.getByText("直接执行", { exact: true })).toHaveCount(0);

  await page.reload();
  await openTools(page);
  await tickets.getByTestId("tool-edit-assignment").click();
  await expect(lookup).toBeChecked();
  await expect(tickets.getByText("执行前确认", { exact: true })).toHaveCount(2);
});

test("在线电脑上的过期账号在账号名旁显示状态与恢复入口，操作权限单独展开", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 738 });
  await login(page);
  await openSettings(page);
  await page.getByTestId("settings-nav-accounts").click();

  const local = page.getByTestId("account-group").filter({ hasText: "@baize_x3" });
  await expect(local.getByTestId("account-group-head")).toHaveText("本机在线");

  const x = local.getByTestId("account-row").filter({ hasText: "@baize_x3" });
  const accountName = x.getByText("X · @baize_x3", { exact: true });
  const expired = x.getByText("登录已过期", { exact: true });
  const reconnect = x.getByRole("link", { name: "重新连接" });
  await expect(expired).toBeVisible();
  await expect(reconnect).toHaveAttribute("href", "/api/oauth/x/start");

  const [nameBox, expiredBox, reconnectBox] = await Promise.all([
    accountName.boundingBox(),
    expired.boundingBox(),
    reconnect.boundingBox(),
  ]);
  if (nameBox === null || expiredBox === null || reconnectBox === null) throw new Error("账号恢复内容未渲染");
  expect(expiredBox.y).toBeLessThan(nameBox.y + nameBox.height);
  expect(reconnectBox.y).toBeLessThan(nameBox.y + nameBox.height);

  const permissions = x.getByRole("button", { name: /操作权限.*发布要确认/ });
  await expect(permissions).toHaveAttribute("aria-expanded", "false");
  await permissions.press("Space");
  await expect(permissions).toHaveAttribute("aria-expanded", "true");
  await expect(x.getByRole("radio", { name: /发布要确认/ })).toBeChecked();
  await expect(expired).toBeVisible();

  const xhs = local.getByTestId("account-row").filter({ hasText: "要务机械星球" });
  await expect(xhs.getByText("登录已过期", { exact: true })).toBeVisible();
  await expect(xhs.getByRole("button", { name: "打开登录窗口" })).toBeEnabled();
});
