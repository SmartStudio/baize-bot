import { LiveFromViewer, PokerTableResponse } from "@baize/shared";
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

test("深层历史消息（> 500 条）命中后可一次定位并高亮，并支持回到最新消息", async ({ page }) => {
  const deepTarget = "深层老历史暗号_DEEP_560";
  const baseTime = Date.now() - 600 * 60_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: deepTarget,
          createdAt: new Date(baseTime).toISOString(),
          silent: true,
        },
      })
    ).status(),
  ).toBe(204);

  for (let start = 1; start <= 560; start += 40) {
    const end = Math.min(560, start + 39);
    const batch = Array.from({ length: end - start + 1 }, (_, offset) => {
      const n = start + offset;
      return page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: `普通深层消息 #${n}`,
          createdAt: new Date(baseTime + n * 60_000).toISOString(),
          silent: true,
          ...(n % 2 === 0 ? { botId: "bot_sales" } : {}),
        },
      });
    });
    const replies = await Promise.all(batch);
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  let historyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().includes("/api/groups/grp_sales/messages")) {
      historyRequests += 1;
    }
  });

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("DEEP_560");
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toContainText(deepTarget);
  await hit.click();

  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(/\/g\/grp_sales/);
  const target = page.getByTestId("message-list").locator('[data-testid="message"][data-highlighted="true"]');
  await expect(target, "深层老消息被精准定位并高亮").toContainText(deepTarget);
  await expect(target, "深层老消息进入视口").toBeInViewport();
  expect(historyRequests, "使用 around 锚定只需一次定位请求而非逐页盲翻").toBeLessThanOrEqual(4);

  const distanceToBottom = await page
    .getByTestId("message-list")
    .evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);
  expect(distanceToBottom).toBeGreaterThan(200);

  await expect(page.getByTestId("jump-to-latest")).toBeVisible();
  await page.getByTestId("jump-to-latest-button").click();
  await expect(page.getByTestId("jump-to-latest")).toHaveCount(0);
  await expect(page.getByTestId("message-list").getByText("普通深层消息 #560", { exact: true })).toBeInViewport();
});

test("深层消息定位失败会显示明确提示与重试，目标不存在时给出不可见说明", async ({ page }) => {
  const targetText = "定位失败重试验收暗号_RETRY";
  const baseTime = Date.now() - 80 * 60_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: targetText,
          createdAt: new Date(baseTime).toISOString(),
          silent: true,
        },
      })
    ).status(),
  ).toBe(204);
  for (let start = 1; start <= 60; start += 30) {
    const end = Math.min(60, start + 29);
    const replies = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, offset) => {
        const n = start + offset;
        return page.request.post("/api/test/messages", {
          data: {
            groupId: "grp_sales",
            text: `前置填充 #${n}`,
            createdAt: new Date(baseTime + n * 60_000).toISOString(),
            silent: true,
          },
        });
      }),
    );
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  let mode: "fail_once" | "missing" | "pass" = "fail_once";
  await page.route("**/api/groups/grp_sales/messages*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("around")) {
      await route.continue();
      return;
    }
    if (mode === "fail_once") {
      mode = "pass";
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "模拟失败" }),
      });
      return;
    }
    if (mode === "missing") {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "没有这条消息" }),
      });
      return;
    }
    await route.continue();
  });

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("RETRY");
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toContainText(targetText);
  await hit.click();

  const notice = page.getByTestId("jump-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("没能定位到这条消息");
  await page.getByTestId("jump-retry").click();
  await expect(page.getByTestId("jump-notice")).toHaveCount(0);
  await expect(
    page.getByTestId("message-list").locator('[data-testid="message"][data-highlighted="true"]'),
  ).toContainText(targetText);

  // 目标不存在 / 不可见（404）给出明确提示，不再静默消失
  await page.getByTestId("jump-to-latest-button").click();
  mode = "missing";
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("RETRY");
  await expect(page.getByTestId("quick-switch-message").first()).toContainText(targetText);
  await page.getByTestId("quick-switch-message").first().click();

  await expect(page.getByTestId("jump-notice")).toBeVisible();
  await expect(page.getByTestId("jump-notice")).toContainText("这条消息已不存在或不可见");
});

test("牌桌公开消息可通过 ⌘K 搜出并跳进牌桌日志高亮定位，且不被实时消息拽回底部", async ({ page }) => {
  await login(page);
  expect((await page.request.post("/api/poker/test/delay", { data: { ms: null } })).status()).toBe(200);
  const createdRes = await page.request.post("/api/poker/tables", { data: { requestId: "e2e-poker-search" } });
  expect(createdRes.status()).toBe(201);
  const table = PokerTableResponse.parse(await createdRes.json()).table;
  expect((await page.request.post(`/api/poker/tables/${table.groupId}/hands`, { data: {} })).ok()).toBe(true);

  const baseTime = Date.now() + 1_000;
  for (let start = 1; start <= 60; start += 30) {
    const end = Math.min(60, start + 29);
    const replies = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, offset) => {
        const n = start + offset;
        return page.request.post("/api/test/messages", {
          data: {
            groupId: table.groupId,
            botId: table.host.botId,
            text: `牌桌后续实况 #${n}`,
            createdAt: new Date(baseTime + n * 1_000).toISOString(),
            silent: true,
          },
        });
      }),
    );
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  await page.reload();
  await expect(page.getByTestId("main-window")).toBeVisible();
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("新一手");
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toBeVisible();
  await expect(hit).toContainText("新一手");
  await expect(hit).toContainText("老白");
  await expect(hit).toContainText("周末德州");
  await hit.click();

  await expect(page.getByTestId("quick-switch")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/t/${table.groupId}`));
  await expect(page.getByTestId("table-log")).toBeVisible();

  const highlightedLine = page.locator('[data-testid="table-log-line"][data-highlighted="true"]');
  await expect(highlightedLine, "牌桌日志应定位并高亮命中的公开消息").toContainText("新一手");

  const scroller = page.getByTestId("table-log-lines");
  const insideLogBox = await highlightedLine.evaluate((el) => {
    const parent = el.closest('[data-testid="table-log-lines"]');
    if (parent === null) return false;
    const p = parent.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return r.top >= p.top - 1 && r.bottom <= p.bottom + 1;
  });
  expect(insideLogBox, "高亮的牌桌日志行应滚动进入 .table-log-lines 可视范围").toBe(true);

  const initialDistance = await scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(initialDistance, "定位到历史消息时不应留在底部").toBeGreaterThan(50);

  // 再推一条新公开消息，牌桌日志不得被自动滚回底部
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: table.groupId,
          botId: table.host.botId,
          text: "新推的一句实时牌局播报",
          createdAt: new Date(baseTime + 70_000).toISOString(),
        },
      })
    ).status(),
  ).toBe(204);
  await page.waitForTimeout(250);

  const afterPushDistance = await scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(afterPushDistance, "收到实时消息后仍停在被定位的历史消息，不被拉到底部").toBeGreaterThan(50);
  await expect(highlightedLine).toContainText("新一手");

  await page.getByTestId("table-log-latest").click();
  await expect(page.getByTestId("table-log-latest")).toHaveCount(0);
  await expect(scroller).toContainText("新推的一句实时牌局播报");
});

test("历史分页用 after 追到末尾后可无缝接上 WebSocket 新消息且保留连续历史", async ({ page }) => {
  const anchorText = "锚定续页暗号_TAIL_562";
  const baseTime = Date.now() - 600 * 60_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: anchorText,
          createdAt: new Date(baseTime).toISOString(),
          silent: true,
        },
      })
    ).status(),
  ).toBe(204);

  for (let start = 1; start <= 561; start += 40) {
    const end = Math.min(561, start + 39);
    const replies = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, offset) => {
        const n = start + offset;
        return page.request.post("/api/test/messages", {
          data: {
            groupId: "grp_sales",
            text: `普通续页消息 #${n}`,
            createdAt: new Date(baseTime + n * 60_000).toISOString(),
            silent: true,
            ...(n % 2 === 0 ? { botId: "bot_sales" } : {}),
          },
        });
      }),
    );
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  let afterRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().includes("/api/groups/grp_sales/messages")) {
      const url = new URL(request.url());
      if (url.searchParams.has("after")) afterRequests += 1;
    }
  });

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("TAIL_562");
  await expect(page.getByTestId("quick-switch-message").first()).toContainText(anchorText);
  await page.getByTestId("quick-switch-message").first().click();

  await expect(page).toHaveURL(/\/g\/grp_sales/);
  const list = page.getByTestId("message-list");
  await expect(list.locator('[data-testid="message"][data-highlighted="true"]')).toContainText(anchorText);
  await expect(page.getByTestId("jump-to-latest")).toBeVisible();

  for (let step = 0; step < 30; step += 1) {
    if ((await page.getByTestId("jump-to-latest").count()) === 0) break;
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(80);
  }

  await expect(page.getByTestId("jump-to-latest"), "after 追到末尾后退出未完成提示").toHaveCount(0);
  expect(afterRequests, "确实连续用 after 翻到底部").toBeGreaterThanOrEqual(10);
  await expect(list).toContainText("普通续页消息 #561");
  await expect(list).toContainText(anchorText);

  // 滚回顶部继续看老历史，此时收到第 562 条实时推送
  await list.evaluate((el) => {
    el.scrollTop = 0;
  });
  const distanceBeforePush = await list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(distanceBeforePush).toBeGreaterThan(200);

  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: "第 562 条实时到达消息",
          botId: "bot_sales",
          createdAt: new Date(baseTime + 562 * 60_000).toISOString(),
        },
      })
    ).status(),
  ).toBe(204);

  const pushedMsg = list.getByText("第 562 条实时到达消息", { exact: true });
  await expect(pushedMsg, "新到的实时消息接在已追平的历史窗口末尾").toHaveCount(1);
  const distanceAfterPush = await list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(distanceAfterPush, "在看老历史时收到新消息不被拽回底部").toBeGreaterThan(200);

  await page.getByTestId("scroll-to-bottom").click();
  await expect(pushedMsg, "滚到底即可看到第 562 条新消息").toBeInViewport();
  await expect(list, "前面连续翻出的老历史仍完整保留").toContainText(anchorText);
});

test("牌桌老白私密建议（visibleTo 仅用户）可搜出并在建议区定位高亮，不进公开记录", async ({ page }) => {
  await login(page);
  expect((await page.request.post("/api/poker/test/delay", { data: { ms: null } })).status()).toBe(200);
  const createdRes = await page.request.post("/api/poker/tables", { data: { requestId: "e2e-poker-hint-search" } });
  expect(createdRes.status()).toBe(201);
  const table = PokerTableResponse.parse(await createdRes.json()).table;
  expect((await page.request.post(`/api/poker/tables/${table.groupId}/hands`, { data: {} })).ok()).toBe(true);

  const oldHint = "老白历史私密建议_PRIVATE_99";
  const baseTime = Date.now() + 1_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: table.groupId,
          botId: table.host.botId,
          text: oldHint,
          createdAt: new Date(baseTime).toISOString(),
          silent: true,
          visibleTo: [{ kind: "user" }],
        },
      })
    ).status(),
  ).toBe(204);

  for (let start = 1; start <= 60; start += 30) {
    const end = Math.min(60, start + 29);
    const replies = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, offset) => {
        const n = start + offset;
        return page.request.post("/api/test/messages", {
          data: {
            groupId: table.groupId,
            botId: table.host.botId,
            text: `牌桌实况占位 #${n}`,
            createdAt: new Date(baseTime + n * 1_000).toISOString(),
            silent: true,
          },
        });
      }),
    );
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  // 让 3 号位走一拍到你出牌，再问一次老白产生活跃态建议卡
  expect((await page.request.post("/api/poker/test/tick", { data: { groupId: table.groupId } })).status()).toBe(200);
  await page.goto(`/t/${table.groupId}`);
  await expect(page.getByTestId("hint-ask")).toBeEnabled();
  await page.getByTestId("hint-ask").click();
  await expect(page.getByTestId("hint-waiting")).toBeVisible();
  expect((await page.request.post("/api/poker/test/tick", { data: { groupId: table.groupId } })).status()).toBe(200);
  await expect(page.getByTestId("hint-card")).toContainText("A♠ K♦ 是最好的起手牌之一");

  // 回到首页从 ⌘K 搜索较早的私密建议
  await page.goto("/");
  await expect(page.getByTestId("main-window")).toBeVisible();
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("PRIVATE_99");
  const deepHintHit = page.getByTestId("quick-switch-message").first();
  await expect(deepHintHit).toContainText(oldHint);
  await expect(deepHintHit).toContainText("老白");
  await expect(deepHintHit).toContainText("周末德州");
  await deepHintHit.click();

  await expect(page).toHaveURL(new RegExp(`/t/${table.groupId}`));
  await expect(page.getByTestId("jump-notice")).toHaveCount(0);
  await expect(page.getByTestId("table-log")).not.toContainText(oldHint);
  const jumpCard = page.locator('[data-testid="hint-jump-card"][data-highlighted="true"]');
  await expect(jumpCard).toContainText(oldHint);
  await expect(jumpCard.getByTestId("hint-private")).toHaveText("仅你可见");
  await expect(jumpCard).toBeInViewport();

  // 再从 ⌘K 搜当前活跃的私密建议卡，应直接在现有 hint-card 上高亮
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("最好的起手牌之一");
  const activeHintHit = page.getByTestId("quick-switch-message").first();
  await expect(activeHintHit).toContainText("最好的起手牌之一");
  await activeHintHit.click();

  await expect(page.getByTestId("jump-notice")).toHaveCount(0);
  await expect(page.getByTestId("hint-jump-card")).toHaveCount(0);
  const activeCard = page.locator('[data-testid="hint-card"][data-highlighted="true"]');
  await expect(activeCard).toContainText("A♠ K♦ 是最好的起手牌之一");
  await expect(activeCard).toBeInViewport();
});

test("after 追到末尾期间若断线并跨页重连，不跨超过 50 条缺口拼接实时消息，且滚动 after 可补齐全部连续历史", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const anchorText = "锚定断线补洞暗号_RECONNECT_GAP";
  const baseTime = Date.now() - 700 * 60_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: anchorText,
          createdAt: new Date(baseTime).toISOString(),
          silent: true,
        },
      })
    ).status(),
  ).toBe(204);

  const seedRange = async (from: number, to: number) => {
    for (let start = from; start <= to; start += 40) {
      const end = Math.min(to, start + 39);
      const replies = await Promise.all(
        Array.from({ length: end - start + 1 }, (_, offset) => {
          const n = start + offset;
          return page.request.post("/api/test/messages", {
            data: {
              groupId: "grp_sales",
              text: `普通断线消息 #${n}`,
              createdAt: new Date(baseTime + n * 60_000).toISOString(),
              silent: true,
              ...(n % 2 === 0 ? { botId: "bot_sales" } : {}),
            },
          });
        }),
      );
      for (const reply of replies) expect(reply.status()).toBe(204);
    }
  };

  await seedRange(1, 561);

  let afterRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().includes("/api/groups/grp_sales/messages")) {
      const url = new URL(request.url());
      if (url.searchParams.has("after")) afterRequests += 1;
    }
  });

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("RECONNECT_GAP");
  await expect(page.getByTestId("quick-switch-message").first()).toContainText(anchorText);
  await page.getByTestId("quick-switch-message").first().click();

  await expect(page).toHaveURL(/\/g\/grp_sales/);
  const list = page.getByTestId("message-list");
  await expect(list.locator('[data-testid="message"][data-highlighted="true"]')).toContainText(anchorText);

  for (let step = 0; step < 30; step += 1) {
    if ((await page.getByTestId("jump-to-latest").count()) === 0) break;
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(80);
  }
  await expect(page.getByTestId("jump-to-latest")).toHaveCount(0);
  await expect(list).toContainText("普通断线消息 #561");

  expect((await page.request.post("/api/test/sockets/refuse", { data: { refused: true } })).status()).toBe(204);
  expect((await page.request.post("/api/test/sockets/drop")).status()).toBe(204);
  await expect(page.getByTestId("push-banner")).toBeVisible({ timeout: 15_000 });

  // 断线期间写入超过 50 条（60 条）消息，导致重连快照与本地切片完全脱节
  await seedRange(562, 621);

  const reloadDone = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      res.url().includes("/api/groups/grp_sales/messages") &&
      !res.url().includes("around=") &&
      !res.url().includes("after=") &&
      !res.url().includes("before=") &&
      res.ok(),
  );
  afterRequests = 0;
  expect((await page.request.post("/api/test/sockets/refuse", { data: { refused: false } })).status()).toBe(204);
  await expect(page.getByTestId("push-banner")).toHaveCount(0, { timeout: 15_000 });
  await reloadDone;

  await expect(page.getByTestId("jump-to-latest"), "跨超过 50 条重连后重开未追平提示").toBeVisible();
  await expect(list.getByText("普通断线消息 #562", { exact: true })).toHaveCount(0);
  await expect(list.getByText("普通断线消息 #621", { exact: true })).toHaveCount(0);

  // 重连后再实时推送 #622：绝不能把 #622 越过 #562..#621 的缺口直接拼在 #561 后面
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          text: "断线恢复后第 622 条实时到达",
          botId: "bot_sales",
          createdAt: new Date(baseTime + 622 * 60_000).toISOString(),
        },
      })
    ).status(),
  ).toBe(204);
  await page.waitForTimeout(200);
  await expect(list.getByText("断线恢复后第 622 条实时到达", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("jump-to-latest")).toBeVisible();

  // 滚到底通过 after 把缺的 #562..#621 与实时的 #622 一起连续接回来
  for (let step = 0; step < 15; step += 1) {
    if ((await page.getByTestId("jump-to-latest").count()) === 0) break;
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(80);
  }
  await expect(page.getByTestId("jump-to-latest")).toHaveCount(0);
  expect(afterRequests).toBeGreaterThan(0);
  await expect(list).toContainText(anchorText);
  await expect(list).toContainText("普通断线消息 #561");
  await expect(list).toContainText("普通断线消息 #562");
  await expect(list).toContainText("普通断线消息 #621");
  await expect(list).toContainText("断线恢复后第 622 条实时到达");
});

test("after 追平末尾并收到实时 #562 后，切片内较早消息的高版本 message_upserted 更新不会把 #562 顶出界面", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const anchorId = "msg_anchor_rev";
  const anchorTextV0 = "锚定修订暗号_REV_0";
  const anchorTextV1 = "锚定修订暗号_REV_1";
  const baseTime = Date.now() - 600 * 60_000;
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          id: anchorId,
          botId: "bot_sales",
          text: anchorTextV0,
          createdAt: new Date(baseTime).toISOString(),
          revision: 0,
          silent: true,
        },
      })
    ).status(),
  ).toBe(204);

  for (let start = 1; start <= 561; start += 40) {
    const end = Math.min(561, start + 39);
    const replies = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, offset) => {
        const n = start + offset;
        return page.request.post("/api/test/messages", {
          data: {
            groupId: "grp_sales",
            text: `普通修订前序 #${n}`,
            createdAt: new Date(baseTime + n * 60_000).toISOString(),
            silent: true,
            ...(n % 2 === 0 ? { botId: "bot_sales" } : {}),
          },
        });
      }),
    );
    for (const reply of replies) expect(reply.status()).toBe(204);
  }

  await login(page);
  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("REV_0");
  await expect(page.getByTestId("quick-switch-message").first()).toContainText(anchorTextV0);
  await page.getByTestId("quick-switch-message").first().click();

  await expect(page).toHaveURL(/\/g\/grp_sales/);
  const list = page.getByTestId("message-list");
  await expect(list.locator('[data-testid="message"][data-highlighted="true"]')).toContainText(anchorTextV0);

  for (let step = 0; step < 30; step += 1) {
    if ((await page.getByTestId("jump-to-latest").count()) === 0) break;
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(80);
  }
  await expect(page.getByTestId("jump-to-latest")).toHaveCount(0);

  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          botId: "bot_sales",
          text: "第 562 条实时到达_REV",
          createdAt: new Date(baseTime + 562 * 60_000).toISOString(),
        },
      })
    ).status(),
  ).toBe(204);
  const live562 = list.getByText("第 562 条实时到达_REV", { exact: true });
  await expect(live562).toHaveCount(1);

  // 对切片内较早的 msg_anchor_rev 推送更高 revision 更新
  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          id: anchorId,
          botId: "bot_sales",
          text: anchorTextV1,
          createdAt: new Date(baseTime).toISOString(),
          revision: 1,
        },
      })
    ).status(),
  ).toBe(204);

  await expect(list.getByText(anchorTextV1, { exact: true })).toHaveCount(1);
  await expect(list.getByText(anchorTextV0, { exact: true })).toHaveCount(0);
  await expect(live562, "旧消息更新不得让已显示的 #562 消失").toHaveCount(1);

  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_sales",
          botId: "bot_sales",
          text: "第 563 条实时到达_REV",
          createdAt: new Date(baseTime + 563 * 60_000).toISOString(),
        },
      })
    ).status(),
  ).toBe(204);

  await expect(list.getByText("第 563 条实时到达_REV", { exact: true })).toHaveCount(1);
  await expect(live562).toHaveCount(1);
  await expect(list.getByText(anchorTextV1, { exact: true })).toHaveCount(1);
});

test("访问过的小群（hasMore: false）重连后产生新消息，⌘K 跳回时不闪 missing 报错且正常定位高亮", async ({ page }) => {
  await login(page);
  await page.getByTestId("team-nav").click();
  await page.locator('[data-testid="team-bot"][data-bot-name="小采"]').getByTestId("team-bot-chat").click();
  await expect(page).toHaveURL(/\/g\/grp_buy/);
  await expect(page.getByTestId("history-start"), "确认小群 hasMore 为 false").toBeVisible();

  await page.getByTestId("today-nav").click();
  await expect(page).toHaveURL("/");

  await page.evaluate(() => {
    const win = window as unknown as { __jumpNoticeSeen?: boolean };
    win.__jumpNoticeSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="jump-notice"]') !== null) win.__jumpNoticeSeen = true;
    }).observe(document.body, { childList: true, subtree: true });
  });

  expect((await page.request.post("/api/test/sockets/refuse", { data: { refused: true } })).status()).toBe(204);
  expect((await page.request.post("/api/test/sockets/drop")).status()).toBe(204);
  await expect(page.getByTestId("push-banner")).toBeVisible({ timeout: 15_000 });

  expect(
    (
      await page.request.post("/api/test/messages", {
        data: {
          groupId: "grp_buy",
          botId: "bot_buy",
          text: "小群断线新消息_SMALL_RECONNECT",
        },
      })
    ).status(),
  ).toBe(204);

  expect((await page.request.post("/api/test/sockets/refuse", { data: { refused: false } })).status()).toBe(204);
  await expect(page.getByTestId("push-banner")).toHaveCount(0, { timeout: 15_000 });

  await openSwitch(page);
  await page.getByTestId("quick-switch-input").fill("SMALL_RECONNECT");
  const hit = page.getByTestId("quick-switch-message").first();
  await expect(hit).toContainText("小群断线新消息_SMALL_RECONNECT");
  await hit.click();

  await expect(page).toHaveURL(/\/g\/grp_buy/);
  const target = page.getByTestId("message-list").locator('[data-testid="message"][data-highlighted="true"]');
  await expect(target).toContainText("小群断线新消息_SMALL_RECONNECT");
  await expect(target).toBeInViewport();
  await expect(page.getByTestId("jump-notice")).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __jumpNoticeSeen?: boolean }).__jumpNoticeSeen),
    "整个跳转过程从未闪烁过 missing 报错条",
  ).toBe(false);
});
