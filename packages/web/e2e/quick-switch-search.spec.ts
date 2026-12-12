import { LiveFromViewer } from "@baize/shared";
import { z } from "zod";
import { expect, login, openSeededBot, test, type APIRequestContext, type Page } from "./fixtures";

const SWITCH = "ControlOrMeta+k";

const Created = z.object({ liveId: z.string() });
const Received = z.object({ received: z.array(z.object({ liveId: z.string(), message: LiveFromViewer })) });

const openSwitch = async (page: Page) => {
  await page.keyboard.press(SWITCH);
  await expect(page.getByTestId("quick-switch")).toBeVisible();
  await expect(page.getByTestId("quick-switch-input")).toBeFocused();
};

const takeover = async (request: APIRequestContext) => {
  const response = await request.post("/api/test/live/takeover", {
    data: { computerId: "cmp_remote", botId: "bot_service", groupId: "grp_service", reason: "请你登一下", hold: false },
  });
  expect(response.status()).toBe(200);
  return Created.parse(await response.json()).liveId;
};

const received = async (request: APIRequestContext, liveId: string) =>
  Received.parse(await (await request.get("/api/test/live/received")).json()).received.filter(
    (entry) => entry.liveId === liveId,
  );

const typedSent = async (request: APIRequestContext, liveId: string) =>
  (await received(request, liveId)).flatMap(({ message }) =>
    message.t === "input" &&
    message.input.kind === "key" &&
    message.input.phase === "down" &&
    message.input.text !== null
      ? [message.input.text]
      : [],
  );

test("⌘K 搜消息支持点击和键盘跳到目标群并高亮，且不返回只给 Bot 看的消息或工具卡片", async ({ page }) => {
  const unique = "跨群检索暗号_alpha";
  const hiddenText = "只给小服看的秘密底牌";
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: { groupId: "grp_order", text: `${unique} 请先报价`, botId: "bot_sales" },
      })
    ).status(),
  ).toBe(204);
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_service",
          text: hiddenText,
          botId: "bot_service",
          visibleTo: [{ kind: "bot", botId: "bot_service" }],
        },
      })
    ).status(),
  ).toBe(204);

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill(hiddenText);
  await expect(page.getByTestId("quick-switch-empty"), "仅 Bot 可见的消息不会被搜出来").toBeVisible();

  await page.getByTestId("quick-switch-input").fill("pnpm check");
  await expect(page.getByTestId("quick-switch-empty"), "工具调用参数不会被当成消息正文搜出来").toBeVisible();

  await page.getByTestId("quick-switch-input").fill(unique);
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toBeVisible();
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await expect(hit).toContainText(unique);

  await page.keyboard.press("Enter");
  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_order/);
  const target = page.locator('[data-testid="message"][data-highlighted="true"]');
  await expect(target).toBeVisible();
  await expect(target).toContainText(unique);
  await expect(target).toBeInViewport();
  await expect(page.getByTestId("composer-input"), "跳过去之后焦点落在目标聊天的输入框").toBeFocused();

  // 用鼠标点击命中也一样跳转并恢复焦点到聊天框
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("查库存和排产");
  const serviceHit = page.getByTestId("quick-switch-message").filter({ hasText: "排产" }).first();
  await expect(serviceHit).toBeVisible();
  await serviceHit.click();
  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_service/);
  const highlighted = page.locator('[data-testid="message"][data-highlighted="true"]');
  await expect(highlighted).toContainText("排产");
  await expect(highlighted).toBeInViewport();
  await expect(page.getByTestId("composer-input")).toBeFocused();
});

test("选中 50 条之前的老消息会跨页拉取历史、定位到视口并高亮，不回弹到底部", async ({ page }) => {
  const start = Date.now() - 100 * 60_000;
  const oldTarget = "第 005 条老历史暗号_OMEGA";
  for (let n = 1; n <= 80; n += 1) {
    const createdAt = new Date(start + n * 60_000).toISOString();
    const text = n === 5 ? oldTarget : `普通历史消息 #${n}`;
    expect(
      (
        await page.request.post("/api/test/messages", {
          data: {
            groupId: "grp_sales",
            text,
            createdAt,
            silent: true,
            ...(n % 2 === 0 ? { botId: "bot_sales" } : {}),
          },
        })
      ).status(),
    ).toBe(204);
  }

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("老历史暗号_OMEGA");
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toContainText(oldTarget);
  await hit.click();

  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_sales/);
  const target = page.getByTestId("message-list").locator('[data-testid="message"][data-highlighted="true"]');
  await expect(target, "自动翻页找到第 5 条老消息并高亮").toContainText(oldTarget);
  await expect(target, "目标消息停在可见区内").toBeInViewport();

  const distanceToBottom = await page
    .getByTestId("message-list")
    .evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);
  expect(distanceToBottom, "停在老消息位置，不被拽回底部").toBeGreaterThan(200);
});

test("乱序返回的历史搜索响应不会覆盖较新的查询结果", async ({ page }) => {
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: { groupId: "grp_sales", text: "慢响应旧词_SLOW_ONLY" },
      })
    ).status(),
  ).toBe(204);
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: { groupId: "grp_sales", text: "快响应新词_FAST_ONLY" },
      })
    ).status(),
  ).toBe(204);

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowSeen = false;

  await page.route("**/api/messages/search*", async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get("q") ?? "";
    if (q === "SLOW_ONLY") {
      slowSeen = true;
      await slowGate;
      try {
        await route.continue();
      } catch {
        // 已被新版查询的 AbortController 取消时忽略即可
      }
      return;
    }
    await route.continue();
  });

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("SLOW_ONLY");
  await expect.poll(() => slowSeen).toBe(true);

  await page.getByTestId("quick-switch-input").fill("FAST_ONLY");
  await expect(page.getByTestId("quick-switch-message")).toHaveCount(1);
  await expect(page.getByTestId("quick-switch-message")).toContainText("快响应新词_FAST_ONLY");

  releaseSlow();
  await page.waitForTimeout(250);
  await expect(page.getByTestId("quick-switch-message")).toHaveCount(1);
  await expect(page.getByTestId("quick-switch-message")).toContainText("快响应新词_FAST_ONLY");
});

test("搜索期间按 Esc 关掉快速切换不跳转且焦点回到原输入框", async ({ page }) => {
  await login(page);
  await openSeededBot(page, "小服");
  const composer = page.getByTestId("composer-input");
  await composer.click();

  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("报价");
  await expect(page.getByTestId("quick-switch-message").first()).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_service/);
  await expect(composer).toBeFocused();
});

test("画面接管开着时从 ⌘K 选中消息跳转：换到底层群并高亮，画面照旧摆着且焦点留在画面上", async ({ page, request }) => {
  const jumpWord = "接管下消息跳转暗号";
  expect(
    (
      await request.post("/api/test/messages", {
        data: { groupId: "grp_sales", text: jumpWord, botId: "bot_sales" },
      })
    ).status(),
  ).toBe(204);

  await login(page);
  await openSeededBot(page, "小服");
  const liveId = await takeover(request);
  await page.locator(`[data-testid=takeover-card][data-live-id="${liveId}"]`).getByTestId("takeover-open").click();
  await expect(page.getByTestId("live-panel")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("live-keys")).toBeFocused();

  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill(jumpWord);
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toContainText(jumpWord);
  await hit.click();

  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_sales/);
  await expect(page.locator('[data-testid="message"][data-highlighted="true"]')).toContainText(jumpWord);
  await expect(page.getByTestId("live-panel")).toHaveAttribute("data-live-id", liveId);
  await expect(page.getByTestId("live-panel")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("live-keys"), "焦点回到画面而不是抢进聊天框").toBeFocused();
  await page.keyboard.type("z");
  await expect.poll(() => typedSent(request, liveId)).toEqual(["z"]);
});
