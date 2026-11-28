import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type BotBrowser, createBotBrowser } from "../src/browser.js";
import { type CdpConnection, type CdpEvent, CdpTimeoutError, connectPipe } from "../src/cdp.js";
import {
  chromeBinary,
  evaluateIn,
  launchTestChrome,
  openUserTab,
  pageTargets,
  settledPageCount,
  type TestChrome,
} from "./helpers/chrome.js";
import { NO_PRESENT } from "./fixtures/present.js";

const resultText = (result: { content: ReadonlyArray<{ type: string; text?: string }> }): string =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");

const call = async (browser: BotBrowser, name: string, params: Record<string, unknown> = {}): Promise<string> => {
  const tool = browser.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`没有工具 ${name}`);
  return resultText(await tool.execute(`call-${name}`, params as never, undefined, undefined, undefined as never));
};

const errorOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "（没有报错）",
    (error: unknown) => String(error),
  );

/**
 * 敌意页：主世界里把编号表的全局钉死成只回诱饵按钮、把 querySelectorAll 改成只回诱饵、把真按钮的 getClientRects 改成空。
 * 三处都只改主世界的对象，隔离世界看到的是干净的 DOM。
 */
const HOSTILE_PAGE = `<!doctype html><meta charset="utf-8"><title>敌意页</title>
<button id="real" onclick="document.getElementById('out').textContent='REAL-CLICKED'">真按钮</button>
<button id="decoy" onclick="document.getElementById('out').textContent='DECOY-CLICKED'">诱饵按钮</button>
<p id="out"></p>
<script>
  const decoy = document.getElementById("decoy");
  Object.defineProperty(window, Symbol.for("baize.browser.refs"), { get: () => [decoy], set() {} });
  document.querySelectorAll = () => [decoy];
  const rects = Element.prototype.getClientRects;
  Element.prototype.getClientRects = function () { return this.id === "real" ? [] : rects.call(this); };
</script>`;

async function startSite(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createHttpServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/hostile") {
      response.end(HOSTILE_PAGE);
      return;
    }
    if (path === "/press") {
      response.end(`<!doctype html><meta charset="utf-8"><title>按压</title>
<button onpointerdown="document.getElementById('out').textContent = String(event.pressure)">按我</button><p id="out"></p>`);
      return;
    }
    response.end(`<!doctype html><meta charset="utf-8"><title>页 ${path}</title><p>PAGE-TEXT${path}</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("测试服务没有端口");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 同一条管道外面再包一层，冒充另一条连接，或者让某条命令失败一次。 */
function wrap(
  inner: CdpConnection,
  intercept: (method: string) => Error | null = () => null,
): CdpConnection & { alive: boolean } {
  const wrapped = {
    alive: true,
    send: (method: string, params?: Record<string, unknown>, sessionId?: string) => {
      const failure = intercept(method);
      return failure === null ? inner.send(method, params, sessionId) : Promise.reject(failure);
    },
    onEvent: (listener: (event: CdpEvent) => void) => inner.onEvent(listener),
    isOpen: () => wrapped.alive && inner.isOpen(),
    stderrTail: () => inner.stderrTail?.() ?? [],
  };
  return wrapped;
}

function processTable(): Map<number, { readonly ppid: number; readonly zombie: boolean }> {
  const table = new Map<number, { readonly ppid: number; readonly zombie: boolean }>();
  for (const line of execFileSync("ps", ["-ax", "-o", "pid=,ppid=,stat="], { encoding: "utf8" }).split("\n")) {
    const [pid, ppid, stat] = line.trim().split(/\s+/u);
    if (pid !== undefined && ppid !== undefined && stat !== undefined)
      table.set(Number(pid), { ppid: Number(ppid), zombie: stat.startsWith("Z") });
  }
  return table;
}

// Linux 上 Chrome 的渲染器挂在 zygote 下面，不是主进程的直接子进程。
function descendantsOf(root: number): number[] {
  const table = processTable();
  const found = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, { ppid }] of table) {
      if (found.has(ppid) && !found.has(pid)) {
        found.add(pid);
        grew = true;
      }
    }
  }
  found.delete(root);
  return [...found];
}

// 主进程一死子进程过继给 init，收尸前还是僵尸，kill(pid, 0) 照样成功，可僵尸已经不会再写 profile 了。
function running(pids: readonly number[]): number[] {
  const table = processTable();
  return pids.filter((pid) => table.get(pid)?.zombie === false);
}

describe.skipIf(chromeBinary === null)("助理浏览器走管道（真 Chrome）", () => {
  let chrome: TestChrome;
  let site: Awaited<ReturnType<typeof startSite>>;
  let profileDir = "";
  const opened: BotBrowser[] = [];

  beforeAll(async () => {
    profileDir = mkdtempSync(join(tmpdir(), "baize-browser-pipe-"));
    chrome = await launchTestChrome(profileDir);
    site = await startSite();
  }, 30_000);

  afterAll(async () => {
    await Promise.all(opened.map((browser) => browser.close()));
    await chrome?.stop();
    await site?.close();
    rmSync(profileDir, { recursive: true, force: true });
  });

  const botBrowser = (
    connection: () => Promise<CdpConnection> = async () => chrome.connection,
    log?: (line: string) => void,
  ): BotBrowser => {
    const browser = createBotBrowser({
      profileDir,
      connection,
      present: NO_PRESENT,
      ...(log === undefined ? {} : { log }),
    });
    opened.push(browser);
    return browser;
  };
  const pageCount = async (): Promise<number> => (await pageTargets(chrome.connection)).length;
  const settled = (expected: number): Promise<number> => settledPageCount(chrome.connection, expected);

  it("一个 Bot 同时来三个调用只建一个标签页", async () => {
    const before = await pageCount();
    const browser = botBrowser();

    await Promise.all([
      call(browser, "browser_snapshot"),
      call(browser, "browser_snapshot"),
      call(browser, "browser_snapshot"),
    ]);

    expect(await pageCount(), "调用串行，第二个调用复用第一个建的页").toBe(before + 1);
    await browser.close();
    expect(await settled(before)).toBe(before);
  });

  it("两个 Bot 共用一条管道，各读各的页", async () => {
    const [first, second] = [botBrowser(), botBrowser()];
    await Promise.all([
      call(first, "browser_open", { url: `${site.url}/first` }),
      call(second, "browser_open", { url: `${site.url}/second` }),
    ]);

    expect(await call(first, "browser_snapshot")).toContain("PAGE-TEXT/first");
    expect(await call(second, "browser_snapshot")).toContain("PAGE-TEXT/second");
  });

  it("标签页被关掉后重开一页，告诉模型上次在哪", async () => {
    const browser = botBrowser();
    await call(browser, "browser_open", { url: `${site.url}/closed-under-me` });
    const mine = (await pageTargets(chrome.connection)).find((target) => target.url.endsWith("/closed-under-me"));
    if (mine === undefined) throw new Error("找不到 Bot 的标签页");
    const before = await pageCount();

    await chrome.connection.send("Target.closeTarget", { targetId: mine.id });
    const page = await call(browser, "browser_snapshot").catch(() => call(browser, "browser_snapshot"));

    expect(page).toContain(`标签页断开后重开过，上次在 ${site.url}/closed-under-me`);
    expect(await settled(before), "关掉的那页换成新开的一页").toBe(before);
  });

  it("换了一条连接时，先在旧连接上关旧页再开新页，提示 Chrome 重启过", async () => {
    const old = wrap(chrome.connection);
    let current: CdpConnection = old;
    const browser = botBrowser(async () => current);
    const before = await pageCount();
    await call(browser, "browser_open", { url: `${site.url}/moved` });

    current = wrap(chrome.connection);
    const page = await call(browser, "browser_snapshot");

    expect(page).toContain(`Chrome 重启过，上次在 ${site.url}/moved`);
    expect(await settled(before + 1), "旧页关掉，只剩新开的一页").toBe(before + 1);
  });

  it("页面主世界伪造编号表全局、改掉 querySelectorAll 和 getClientRects，编号表照样按真实 DOM 建，点到的是真按钮", async () => {
    const browser = botBrowser();
    await call(browser, "browser_open", { url: `${site.url}/hostile` });

    const snapshot = await call(browser, "browser_snapshot");
    expect(snapshot, "编号按真实 DOM 排，真按钮在前").toContain("[1] 按钮「真按钮」");
    expect(snapshot).toContain("[2] 按钮「诱饵按钮」");

    await call(browser, "browser_click", { ref: 1 });
    const mine = (await pageTargets(chrome.connection)).find((target) => target.url === `${site.url}/hostile`);
    if (mine === undefined) throw new Error("找不到 Bot 的标签页");
    expect(await evaluateIn(mine, "document.getElementById('out').textContent"), "点 [1] 落在真按钮上").toBe(
      "REAL-CLICKED",
    );
  });

  it("browser_click 按下去的压力和真鼠标一样是 0.5", async () => {
    const browser = botBrowser();
    await call(browser, "browser_open", { url: `${site.url}/press` });
    await call(browser, "browser_snapshot");

    await call(browser, "browser_click", { ref: 1 });

    const mine = (await pageTargets(chrome.connection)).find((target) => target.url === `${site.url}/press`);
    if (mine === undefined) throw new Error("找不到 Bot 的标签页");
    expect(await evaluateIn(mine, "document.getElementById('out').textContent"), "CDP 不带 force 时是 0").toBe("0.5");
  });

  it("开标签页半路失败，建好的那页不留下", async () => {
    let failAttach = true;
    const flaky = wrap(chrome.connection, (method) => {
      if (method !== "Target.attachToTarget" || !failAttach) return null;
      failAttach = false;
      return new Error("attach 失败一次");
    });
    const browser = botBrowser(async () => flaky);
    const before = await pageCount();

    expect(await errorOf(call(browser, "browser_snapshot")), "createTarget 回来了，attachToTarget 失败").toContain(
      "attach 失败一次",
    );
    await call(browser, "browser_snapshot");

    expect(await settled(before + 1), "半路建好的页被收掉，只剩这次开的一页").toBe(before + 1);
    await browser.close();
    expect(await settled(before), "关 Bot 的浏览器后一页不剩").toBe(before);
  });

  it("停掉 Chrome 回来时，它起的子进程都已经退了，profile 目录删得干净", async () => {
    const ownProfile = mkdtempSync(join(tmpdir(), "baize-browser-stop-"));
    const own = await launchTestChrome(ownProfile);
    for (const path of ["/one", "/two", "/three"]) await openUserTab(own.connection, `${site.url}${path}`);
    const children = descendantsOf(own.pid);

    await own.stop();

    expect(children.length, "开着三页的 Chrome 有渲染、GPU、网络这些子进程").toBeGreaterThan(2);
    expect(running(children), "stop 回来时没有子进程还活着").toEqual([]);
    rmSync(ownProfile, { recursive: true });
  });

  it("截图 30 秒没回，报错里带上这一页当时的可见性、生命周期和标签页状态", async () => {
    const stuck = wrap(chrome.connection, (method) =>
      method === "Page.captureScreenshot"
        ? new CdpTimeoutError("助理 Chrome 等了 30s 没回 Page.captureScreenshot")
        : null,
    );
    const neighbour = botBrowser();
    await call(neighbour, "browser_open", { url: `${site.url}/neighbour` });
    const logs: string[] = [];
    const browser = botBrowser(
      async () => stuck,
      (line) => logs.push(line),
    );
    await call(browser, "browser_open", { url: `${site.url}/shot` });

    const error = await errorOf(call(browser, "browser_screenshot"));

    expect(error).toContain("没回 Page.captureScreenshot");
    expect(error).toMatch(
      /页面：visibilityState=\w+ hidden=\w+ readyState=complete hasFocus=true wasDiscarded=false \d+x\d+/,
    );
    expect(error).toMatch(/生命周期：[^；]*\bload\b/);
    expect(error).toContain(`本页 page attached=true ${site.url}/shot`);
    expect(error, "别的 Bot 的标签页只报个数，网址不进这个 Bot 的模型上下文").not.toContain("/neighbour");
    expect(error, "stderr 尾巴可能带别的页面的控制台内容，不进工具错误").not.toContain("stderr");
    expect(logs).toEqual([
      expect.stringMatching(/^助理 Chrome 等了 30s 没回 Page\.captureScreenshot，Chrome stderr 最后几行：/),
    ]);
    await Promise.all([browser.close(), neighbour.close()]);
  });
});

function fakePipe() {
  const toChrome = new PassThrough();
  const fromChrome = new PassThrough();
  const written: string[] = [];
  toChrome.on("data", (chunk: Buffer) => written.push(...chunk.toString("utf8").split("\0").filter(Boolean)));
  return {
    pipe: { toChrome, fromChrome },
    fromChrome,
    written,
    reply: (text: string) => fromChrome.write(`${text}\0`),
  };
}

describe("管道上的 CDP 客户端", () => {
  it("收到不是 JSON 的消息就丢掉，连接照常能用", async () => {
    const fake = fakePipe();
    const connection = connectPipe(fake.pipe);
    fake.reply("not json {");
    const version = connection.send("Browser.getVersion");
    await new Promise((resolve) => setImmediate(resolve));
    const { id } = JSON.parse(fake.written[0] ?? "{}") as { id: number };
    // 一条应答拆成两段到，按 NUL 才算完整。
    fake.fromChrome.write(`{"id":${id},"result":`);
    fake.fromChrome.write(`{"ok":true}}\0`);

    expect(await version).toEqual({ ok: true });
    expect(connection.isOpen()).toBe(true);
  });

  it("事件带着 sessionId 分给监听者，退订后不再收到", async () => {
    const fake = fakePipe();
    const connection = connectPipe(fake.pipe);
    const seen: CdpEvent[] = [];
    const unsubscribe = connection.onEvent((event) => seen.push(event));
    fake.reply('{"method":"Page.loadEventFired","params":{},"sessionId":"S1"}');
    await new Promise((resolve) => setImmediate(resolve));
    unsubscribe();
    fake.reply('{"method":"Page.loadEventFired","params":{},"sessionId":"S2"}');
    await new Promise((resolve) => setImmediate(resolve));

    expect(seen).toEqual([{ method: "Page.loadEventFired", params: {}, sessionId: "S1" }]);
  });

  it("管道断了，在途命令当场报错，之后的命令直接报错", async () => {
    const fake = fakePipe();
    const connection = connectPipe(fake.pipe);
    const inFlight = errorOf(connection.send("Runtime.evaluate", { expression: "1" }, "S1"));
    fake.fromChrome.end();

    expect(await inFlight).toContain("助理 Chrome 退出了");
    expect(connection.isOpen()).toBe(false);
    expect(await errorOf(connection.send("Browser.getVersion"))).toContain("下次用时会重新起");
  });

  it("接了 stderr 的管道留着 Chrome 最后几行日志，太长的行截断", async () => {
    const fake = fakePipe();
    const stderr = new PassThrough();
    const connection = connectPipe({ ...fake.pipe, stderr });
    const quiet = connectPipe(fakePipe().pipe);
    for (let line = 1; line <= 10; line += 1) stderr.write(`[ERROR] 第 ${line} 行\n`);
    stderr.write(`${"x".repeat(400)}\n半`);
    stderr.write("行");
    await new Promise((resolve) => setImmediate(resolve));

    expect(connection.stderrTail?.()).toEqual([
      "[ERROR] 第 5 行",
      "[ERROR] 第 6 行",
      "[ERROR] 第 7 行",
      "[ERROR] 第 8 行",
      "[ERROR] 第 9 行",
      "[ERROR] 第 10 行",
      `${"x".repeat(300)}…`,
      "半行",
    ]);
    expect(quiet.stderrTail, "没接 stderr 的连接不报日志").toBeUndefined();
  });

  it("命令 30 秒没回，报的是超时，连接照常能用", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakePipe();
      const connection = connectPipe(fake.pipe);
      const stuck = connection.send("Page.captureScreenshot", {}, "S1").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);

      const error = await stuck;
      expect(error).toBeInstanceOf(CdpTimeoutError);
      expect(String(error)).toContain("等了 30s 没回 Page.captureScreenshot");
      expect(connection.isOpen()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("写端报 EPIPE 不会把进程带崩，在途命令报错", async () => {
    const fake = fakePipe();
    const connection = connectPipe(fake.pipe);
    const inFlight = errorOf(connection.send("Browser.getVersion"));
    fake.pipe.toChrome.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    expect(await inFlight).toContain("助理 Chrome 退出了");
  });
});
