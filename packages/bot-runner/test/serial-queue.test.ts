import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentToControl, BotId, ComputerId, GroupId, MessageId, RunId } from "@baize/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunner, type PromptMessage, type RunnerConfig } from "../src/index.js";
import { SerialQueue } from "../src/serial-queue.js";
import { startGateway } from "./fixtures/gateway.js";
import { scriptedUpstream } from "./fixtures/openai-sse.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

describe("SerialQueue", () => {
  it("正在运行的低优先级任务不被新入队的高优先级任务打断，跑完后才开始高优先级任务", async () => {
    const queue = new SerialQueue<string>();
    const started = deferred();
    const release = deferred();
    const events: string[] = [];

    const low = queue.enqueue("low-running", async () => {
      events.push("low:start");
      started.resolve();
      await release.promise;
      events.push("low:end");
    });

    await started.promise;

    const high = queue.enqueue(
      "high-next",
      async () => {
        events.push("high:start");
        events.push("high:end");
      },
      { priority: 1 },
    );

    await flushMicrotasks();
    expect(events).toEqual(["low:start"]);

    release.resolve();
    await Promise.all([low, high]);
    expect(events).toEqual(["low:start", "low:end", "high:start", "high:end"]);
  });

  it("排队中的高优先级任务比先入队的默认优先级和低优先级任务先执行", async () => {
    const queue = new SerialQueue<string>();
    const started = deferred();
    const release = deferred();
    const executed: string[] = [];

    const running = queue.enqueue("running", async () => {
      executed.push("running");
      started.resolve();
      await release.promise;
    });
    await started.promise;

    const tasks = [
      running,
      queue.enqueue("routine-1", async () => {
        executed.push("routine-1");
      }),
      queue.enqueue(
        "low-neg",
        async () => {
          executed.push("low-neg");
        },
        { priority: -1 },
      ),
      queue.enqueue(
        "bot-1",
        async () => {
          executed.push("bot-1");
        },
        { priority: 0 },
      ),
      queue.enqueue(
        "user-1",
        async () => {
          executed.push("user-1");
        },
        { priority: 1 },
      ),
      queue.enqueue(
        "urgent-2",
        async () => {
          executed.push("urgent-2");
        },
        { priority: 2 },
      ),
    ];

    release.resolve();
    await Promise.all(tasks);
    expect(executed).toEqual(["running", "urgent-2", "user-1", "routine-1", "bot-1", "low-neg"]);
  });

  it("同一优先级内严格按 FIFO 顺序执行", async () => {
    const queue = new SerialQueue<string>();
    const started = deferred();
    const release = deferred();
    const executed: string[] = [];

    const running = queue.enqueue("running", async () => {
      executed.push("running");
      started.resolve();
      await release.promise;
    });
    await started.promise;

    const tasks = [
      running,
      queue.enqueue(
        "low-1",
        async () => {
          executed.push("low-1");
        },
        { priority: 0 },
      ),
      queue.enqueue(
        "high-1",
        async () => {
          executed.push("high-1");
        },
        { priority: 1 },
      ),
      queue.enqueue(
        "low-2",
        async () => {
          executed.push("low-2");
        },
        { priority: 0 },
      ),
      queue.enqueue(
        "high-2",
        async () => {
          executed.push("high-2");
        },
        { priority: 1 },
      ),
      queue.enqueue(
        "high-3",
        async () => {
          executed.push("high-3");
        },
        { priority: 1 },
      ),
      queue.enqueue("low-3", async () => {
        executed.push("low-3");
      }),
    ];

    release.resolve();
    await Promise.all(tasks);
    expect(executed).toEqual(["running", "high-1", "high-2", "high-3", "low-1", "low-2", "low-3"]);
  });

  it("find 和 discard 跨优先级生效，不丢弃正在跑的任务也不破坏剩余任务执行", async () => {
    const queue = new SerialQueue<string>();
    const started = deferred();
    const release = deferred();
    const executed: string[] = [];
    const discardedOrder: string[] = [];

    const running = queue.enqueue("running", async () => {
      executed.push("running");
      started.resolve();
      await release.promise;
    });
    await started.promise;

    const lowDropOp = vi.fn(async () => {
      executed.push("low-drop");
    });
    const highDropOp = vi.fn(async () => {
      executed.push("high-drop");
    });

    const lowKeep = queue.enqueue(
      "low-keep",
      async () => {
        executed.push("low-keep");
      },
      { priority: 0 },
    );
    const lowDrop = queue.enqueue("low-drop", lowDropOp, { priority: 0 });
    const highDrop = queue.enqueue("high-drop", highDropOp, { priority: 1 });
    const highKeep = queue.enqueue(
      "high-keep",
      async () => {
        executed.push("high-keep");
      },
      { priority: 1 },
    );

    expect(queue.find((v) => v === "running")).toEqual({ phase: "running", value: "running" });
    expect(queue.find((v) => v === "low-keep")).toEqual({ phase: "queued", value: "low-keep" });
    expect(queue.find((v) => v === "high-keep")).toEqual({ phase: "queued", value: "high-keep" });
    expect(queue.find((v) => v === "missing")).toBeNull();

    const removed = queue.discard(
      (v) => v === "running" || v.endsWith("-drop"),
      (v) => discardedOrder.push(v),
    );
    expect(removed).toEqual(["low-drop", "high-drop"]);
    expect(queue.find((v) => v === "running")).toEqual({ phase: "running", value: "running" });
    expect(queue.find((v) => v === "low-drop")).toBeNull();
    expect(queue.find((v) => v === "high-drop")).toBeNull();
    expect(queue.find((v) => v === "low-keep")).toEqual({ phase: "queued", value: "low-keep" });
    expect(queue.find((v) => v === "high-keep")).toEqual({ phase: "queued", value: "high-keep" });
    expect(discardedOrder).toEqual([]);
    expect(queue.discard((v) => v.endsWith("-drop"))).toEqual([]);

    release.resolve();
    await Promise.all([running, lowKeep, lowDrop, highDrop, highKeep]);
    await queue.idle();

    expect(lowDropOp).not.toHaveBeenCalled();
    expect(highDropOp).not.toHaveBeenCalled();
    expect(discardedOrder).toEqual(["low-drop", "high-drop"]);
    expect(executed).toEqual(["running", "high-keep", "low-keep"]);
  });

  it("运行失败或 onDiscard 抛错只拒绝对应 Promise，不阻塞 idle 和后续跨优先级任务", async () => {
    const queue = new SerialQueue<string>();
    const started = deferred();
    const release = deferred();
    const executed: string[] = [];

    const failing = queue.enqueue("failing", async () => {
      started.resolve();
      await release.promise;
      throw new Error("boom");
    });
    await started.promise;

    const badDiscard = queue.enqueue("bad-discard", async () => {
      executed.push("bad-discard");
    });
    const afterLow = queue.enqueue(
      "after-low",
      async () => {
        executed.push("after-low");
      },
      { priority: 0 },
    );
    const afterHigh = queue.enqueue(
      "after-high",
      async () => {
        executed.push("after-high");
      },
      { priority: 1 },
    );

    queue.discard(
      (v) => v === "bad-discard",
      () => {
        throw new Error("discard failed");
      },
    );

    release.resolve();
    await expect(failing).rejects.toThrow("boom");
    await expect(badDiscard).rejects.toThrow("discard failed");
    await Promise.all([afterLow, afterHigh]);
    await expect(queue.idle()).resolves.toBeUndefined();
    expect(executed).toEqual(["after-high", "after-low"]);
  });

  it("idle() 在空队列立即可完成，非空时等所有优先级排队任务都完成后才完成", async () => {
    const queue = new SerialQueue<string>();
    await expect(queue.idle()).resolves.toBeUndefined();

    const runningStarted = deferred();
    const runningRelease = deferred();
    const highStarted = deferred();
    const highRelease = deferred();
    const lowStarted = deferred();
    const lowRelease = deferred();
    const executed: string[] = [];

    const running = queue.enqueue("running", async () => {
      executed.push("running:start");
      runningStarted.resolve();
      await runningRelease.promise;
      executed.push("running:end");
    });
    await runningStarted.promise;

    const low = queue.enqueue(
      "low",
      async () => {
        executed.push("low:start");
        lowStarted.resolve();
        await lowRelease.promise;
        executed.push("low:end");
      },
      { priority: 0 },
    );
    const high = queue.enqueue(
      "high",
      async () => {
        executed.push("high:start");
        highStarted.resolve();
        await highRelease.promise;
        executed.push("high:end");
      },
      { priority: 1 },
    );

    let idleDone = false;
    const idlePromise = queue.idle().then(() => {
      idleDone = true;
    });

    await flushMicrotasks();
    expect(idleDone).toBe(false);

    runningRelease.resolve();
    await highStarted.promise;
    await flushMicrotasks();
    expect(idleDone).toBe(false);

    highRelease.resolve();
    await lowStarted.promise;
    await flushMicrotasks();
    expect(idleDone).toBe(false);

    lowRelease.resolve();
    await Promise.all([running, low, high, idlePromise]);
    expect(idleDone).toBe(true);
    expect(executed).toEqual(["running:start", "running:end", "high:start", "high:end", "low:start", "low:end"]);
  });

  it("discard 的 predicate 在后项抛错时，已匹配的前项仍立即移出队列且不重复执行，后续未检查项保留", async () => {
    const queue = new SerialQueue<string>();
    const executed: string[] = [];
    const discarded: string[] = [];

    const opA = vi.fn(async () => {
      executed.push("A");
    });
    const opB = vi.fn(async () => {
      executed.push("B");
    });
    const opC = vi.fn(async () => {
      executed.push("C");
    });

    const pA = queue.enqueue("A", opA, { priority: 1 });
    const pB = queue.enqueue("B", opB);
    const pC = queue.enqueue("C", opC);

    expect(() =>
      queue.discard(
        (value) => {
          if (value === "A") return true;
          if (value === "B") throw new Error("predicate boom");
          return false;
        },
        (value) => discarded.push(value),
      ),
    ).toThrow("predicate boom");

    expect(queue.find((v) => v === "A")).toBeNull();
    expect(queue.find((v) => v === "B")).toEqual({ phase: "queued", value: "B" });
    expect(queue.find((v) => v === "C")).toEqual({ phase: "queued", value: "C" });

    await queue.idle();
    await Promise.all([pA, pB, pC]);

    expect(discarded).toEqual(["A"]);
    expect(opA).not.toHaveBeenCalled();
    expect(opB).toHaveBeenCalledTimes(1);
    expect(opC).toHaveBeenCalledTimes(1);
    expect(executed).toEqual(["B", "C"]);
  });
});

describe("runner 队列优先级", () => {
  const botId = BotId.parse("bot-priority");
  const groupId = GroupId.parse("group-priority");
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  const makePrompt = (runId: string, text: string, origin: PromptMessage["origin"]): PromptMessage => ({
    type: "prompt",
    computer: null,
    runId: RunId.parse(runId),
    botId,
    groupId,
    lane: { epoch: 1, heads: {} },
    messageId: MessageId.parse(`message-${runId}`),
    text,
    origin,
    reason: "solo",
    group: { id: groupId, title: "优先级", number: "", kind: "solo" },
    context: [],
    members: [{ id: botId, name: "助手", tags: [], description: "", seat: "member" }],
    task: null,
    routine: null,
    table: null,
    purpose: "plan",
  });

  it("同群排队时用户消息优先于先排入的例行与队友消息，同来源保持 FIFO", async () => {
    const markers = ["marker-routine-1", "marker-routine-2", "marker-bot-1", "marker-user-1", "marker-user-2"] as const;
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const startedOrder: string[] = [];
    const baseUpstream = scriptedUpstream(() => ({ textChunks: ["收到"], usage: { input: 10, output: 5 } }));

    const gateway = await startGateway({
      models: [{ id: "fake" }],
      upstream: async function* (request, key) {
        const lastUser = request.messages.findLast((message) => message.role === "user") ?? request.messages.at(-1);
        const body = JSON.stringify(lastUser ?? "");
        const matched = markers.find((marker) => body.includes(marker));
        if (matched !== undefined) startedOrder.push(matched);
        if (matched === "marker-routine-1") {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        yield* baseUpstream(request, key);
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "baize-queue-priority-"));
    cleanups.push(async () => {
      await gateway.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const runDoneIds: string[] = [];
    const config: RunnerConfig = {
      computerId: ComputerId.parse("computer-priority"),
      computerKind: "local",
      bots: [{ id: botId, name: "助手", role: "member", preset: null, tags: [], description: "" }],
      tools: [],
      accounts: [],
      grants: [],
      brand: null,
      preferences: [],
      modelGateway: { baseUrl: gateway.baseUrl, apiKey: "fake-key" },
      accountsProxy: { baseUrl: "http://127.0.0.1:9" },
      mcpProxy: { baseUrl: "http://127.0.0.1:9/mcp-proxy" },
      hub: { baseUrl: "http://127.0.0.1:9/hub/v1" },
      workAppend: async () => ({ kind: "ok" }),
      dataDir,
      send: (message) => {
        const parsed = AgentToControl.parse(message);
        if (parsed.type === "run_done") runDoneIds.push(parsed.runId);
      },
    };

    const runner = createRunner(config);
    cleanups.push(async () => {
      releaseFirst.resolve();
      await runner.stop();
    });

    const routine1 = runner.prompt(makePrompt("run-routine-1", "marker-routine-1", { kind: "routine" }));
    await firstStarted.promise;

    const routine2 = runner.prompt(makePrompt("run-routine-2", "marker-routine-2", { kind: "routine" }));
    const bot1 = runner.prompt(
      makePrompt("run-bot-1", "marker-bot-1", {
        kind: "bot",
        id: BotId.parse("bot-other"),
        name: "队友",
        tags: [],
      }),
    );
    const user1 = runner.prompt(makePrompt("run-user-1", "marker-user-1", { kind: "user" }));
    const user2 = runner.prompt(makePrompt("run-user-2", "marker-user-2", { kind: "user" }));

    releaseFirst.resolve();
    await Promise.all([routine1, routine2, bot1, user1, user2]);

    expect(startedOrder).toEqual([
      "marker-routine-1",
      "marker-user-1",
      "marker-user-2",
      "marker-routine-2",
      "marker-bot-1",
    ]);
    expect(runDoneIds).toEqual(["run-routine-1", "run-user-1", "run-user-2", "run-routine-2", "run-bot-1"]);
  });
});
