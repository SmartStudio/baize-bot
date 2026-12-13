import { StopGroupResponse } from "@baize/shared";
import { expect, login, openBot, openTeamGroup, sendForApproval, teamItem, TEAM_TITLE, test } from "./fixtures.js";

test("单聊等待审批时点击停止：审批失效、工具失败、提示落消息并幂等收尾", async ({ page }) => {
  await login(page);
  const card = await sendForApproval(page, "小销");

  const stopButton = page.getByTestId("composer-stop");
  await expect(stopButton).toBeVisible();
  await expect(stopButton).toHaveText("停止");
  await expect(page.getByTestId("composer-send")).toBeVisible();

  const stopResponsePromise = page.waitForResponse(
    (res) => res.url().includes("/stop") && res.request().method() === "POST",
  );
  await stopButton.click();
  const stopResponse = await stopResponsePromise;
  expect(stopResponse.status()).toBe(200);
  expect(StopGroupResponse.parse(await stopResponse.json())).toEqual({
    stopped: true,
    cancelledRuns: 1,
    expiredApprovals: 1,
  });

  await expect(card).toHaveAttribute("data-status", "expired");
  await expect(page.getByTestId("tool-call-card").last()).toHaveAttribute("data-status", "failed");
  await expect(page.getByTestId("message-list")).toContainText("已手动停止当前回合");
  await expect(stopButton).toHaveCount(0);

  // 空闲时再调用一次 /stop 幂等返回 stopped: false，不重复追加系统消息。
  const secondStop = await page.request.post(new URL(stopResponse.url()).pathname);
  expect(secondStop.status()).toBe(200);
  expect(StopGroupResponse.parse(await secondStop.json())).toEqual({
    stopped: false,
    cancelledRuns: 0,
    expiredApprovals: 0,
  });
  await expect(page.getByTestId("message-list").getByText("已手动停止当前回合")).toHaveCount(1);
});

test("多 Bot 群有在途回合时点击停止：清掉活跃发言指示并落停止提示", async ({ page, request }) => {
  await login(page);
  await openTeamGroup(page, TEAM_TITLE);

  const turnRes = await request.post("/api/test/group/turn", {
    data: { groupId: "grp_order", epoch: 5, current: "bot_sales", next: ["bot_buy"] },
  });
  expect(turnRes.status()).toBe(204);

  await expect(page.getByTestId("group-turn")).toHaveText("轮到 小销，接着 小采");
  await expect(teamItem(page).getByTestId("group-handler")).toHaveText("小销正在说");
  const stopButton = page.getByTestId("composer-stop");
  await expect(stopButton).toBeVisible();

  await stopButton.click();

  await expect(page.getByTestId("group-turn")).toHaveCount(0);
  await expect(teamItem(page).getByTestId("group-handler")).not.toHaveText("小销正在说");
  await expect(stopButton).toHaveCount(0);
  await expect(page.getByTestId("message-list")).toContainText("已手动停止当前回合");
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test("停止请求在途时防重入与切页保态：按钮显示停止中且仅发一次请求", async ({ page }) => {
  await login(page);
  const card = await sendForApproval(page, "小销");

  const stopGate = deferred();
  const hitGate = deferred();
  let hitCount = 0;

  await page.route("**/api/groups/*/stop", async (route) => {
    hitCount += 1;
    hitGate.resolve();
    await stopGate.promise;
    await route.continue();
  });

  const stopButton = page.getByTestId("composer-stop");
  await stopButton.click();
  await hitGate.promise;

  await expect(stopButton).toBeDisabled();
  await expect(stopButton).toHaveText("停止中");
  expect(hitCount).toBe(1);

  // 切换到别的会话再切回，在途的停止锁仍保持，不会允许重复点击。
  await openBot(page, "小服");
  await expect(page.getByTestId("composer-stop")).toHaveCount(0);
  await openBot(page, "小销");

  await expect(stopButton).toBeVisible();
  await expect(stopButton).toBeDisabled();
  await expect(stopButton).toHaveText("停止中");
  expect(hitCount).toBe(1);

  stopGate.resolve();

  await expect(card).toHaveAttribute("data-status", "expired");
  await expect(page.getByTestId("message-list")).toContainText("已手动停止当前回合");
  await expect(stopButton).toHaveCount(0);
  expect(hitCount).toBe(1);
});

test("停止接口报错时弹出错误提示且不破坏审批卡与按钮状态，重点可成功", async ({ page }) => {
  await login(page);
  const card = await sendForApproval(page, "小销");

  const failRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "暂时不可用" }),
    });
  };
  await page.route("**/api/groups/*/stop", failRoute);

  const stopButton = page.getByTestId("composer-stop");
  await stopButton.click();

  await expect(page.getByTestId("toast")).toHaveText("暂时不可用");
  await expect(card).toHaveAttribute("data-status", "pending");
  await expect(stopButton).toBeVisible();
  await expect(stopButton).toBeEnabled();
  await expect(stopButton).toHaveText("停止");

  await page.unroute("**/api/groups/*/stop", failRoute);
  await stopButton.click();

  await expect(card).toHaveAttribute("data-status", "expired");
  await expect(page.getByTestId("message-list")).toContainText("已手动停止当前回合");
  await expect(stopButton).toHaveCount(0);
});
