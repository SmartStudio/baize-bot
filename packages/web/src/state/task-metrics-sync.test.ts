import { Group, GroupId, TaskId, TopicTask, type GroupListItem, type MetricSource } from "@baize/shared";
import { describe, expect, it } from "vitest";
import { RequestFailed, type Api } from "../api/client.js";
import { TaskRefreshFailed, confirmTaskReload, createTaskPushes, saveMetricSources, type Scope } from "./app.js";
import { reduceGroups, teamOf } from "./groups.js";
import { createClock, emptyShelf } from "./stamped.js";
import type { Action, ReadyState, SessionId } from "./types.js";

const GROUP_ID = GroupId.parse("grp_sync");
const TASK_ID = TaskId.parse("tsk_sync");

const source = (label: string): MetricSource => ({ kind: "reported", platform: "xiaohongshu", label });

const makeTask = (labels: string[], cadence = ""): TopicTask =>
  TopicTask.parse({
    id: TASK_ID,
    groupId: GROUP_ID,
    number: "T-0001",
    title: "指标同步",
    summary: "",
    cadence,
    dueAt: null,
    checklist: [],
    currentBotId: null,
    handled: [],
    status: "active",
    goal: null,
    metricSources: labels.map(source),
    metric: { kind: "unread" },
    metrics: [],
  });

const makeGroup = () =>
  Group.parse({
    id: GROUP_ID,
    kind: "team",
    ownerId: "usr_owner",
    botIds: ["bot_sales"],
    chiefBotId: null,
    taskId: TASK_ID,
    createdAt: "2026-10-09T00:00:00.000Z",
  });

const deferred = <T>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const setup = (initialTask = makeTask(["已有指标"])) => {
  const patches: ReturnType<typeof deferred<TopicTask>>[] = [];
  const reads: ReturnType<typeof deferred<{ items: GroupListItem[] }>>[] = [];
  const api = {
    updateTask: () => {
      const next = deferred<TopicTask>();
      patches.push(next);
      return next.promise;
    },
    groups: () => {
      const next = deferred<{ items: GroupListItem[] }>();
      reads.push(next);
      return next.promise;
    },
  } as unknown as Api;

  let state = {
    conversations: [
      teamOf({
        group: makeGroup(),
        task: initialTask,
        lastMessage: null,
        pendingApprovals: 0,
        pendingHandoffs: 0,
        poker: false,
      }),
    ],
    messages: emptyShelf(),
    messagesLoadedAt: {},
    messageEdges: {},
    messageGaps: {},
    deletedBotIds: [],
    unlistedCounts: {},
    metricsSync: {},
    tools: [],
  } as unknown as ReadyState;

  const taskPushes = createTaskPushes();
  const nextSeq = createClock();
  const actions: Action[] = [];
  const put = (action: Action) => {
    actions.push(action);
    state = reduceGroups(state, action);
  };
  const scope: Pick<Scope, "api" | "put" | "session"> = {
    api,
    put,
    session: { id: 1 as SessionId, api, signal: new AbortController().signal, flights: new Map(), stops: new Map() },
  };
  const pushTask = (task: TopicTask) => {
    if (taskPushes.receivePush(task.id)) put({ type: "task_updated", task });
  };
  const currentTask = () => {
    const conv = state.conversations.find((item) => item.groupId === GROUP_ID);
    if (conv?.kind !== "team") throw new Error("missing team conversation");
    return conv.task;
  };
  const listResponse = (task: TopicTask): { items: GroupListItem[] } => ({
    items: [
      {
        group: makeGroup(),
        task,
        lastMessage: null,
        pendingApprovals: 0,
        pendingHandoffs: 0,
        poker: false,
      },
    ],
  });
  return {
    patches,
    reads,
    stateOf: () => state,
    currentTask,
    taskPushes,
    nextSeq,
    scope,
    pushTask,
    listResponse,
    actions,
  };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("saveMetricSources 与 confirmTaskReload 全局锁与乱序保护", () => {
  it("PATCH 与确认补读在途期间全局保持 syncing，503 转 unsynced，重试在途仍保持 syncing，成功后解锁", async () => {
    const h = setup();
    const savePromise = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("已有指标"), source("新指标")],
    });
    expect(h.stateOf().metricsSync[TASK_ID]?.status).toBe("syncing");
    expect(h.patches).toHaveLength(1);

    h.pushTask(makeTask(["已有指标"], "每周一"));
    expect(h.stateOf().metricsSync[TASK_ID]?.status).toBe("syncing");
    expect(h.currentTask().cadence).toBe("每周一");

    const saved = makeTask(["已有指标", "新指标"], "每周一");
    h.patches[0]?.resolve(saved);
    await flush();

    expect(h.reads).toHaveLength(1);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "syncing", phase: "confirming" });

    h.reads[0]?.reject(new RequestFailed(503, "补读失败"));
    await expect(savePromise).rejects.toBeInstanceOf(TaskRefreshFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });

    const retry1 = confirmTaskReload(h.taskPushes, h.nextSeq, h.scope, TASK_ID);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({
      status: "syncing",
      phase: "confirming",
      retryReason: "saved",
    });
    h.reads[1]?.reject(new RequestFailed(503, "仍然失败"));
    await expect(retry1).rejects.toBeInstanceOf(TaskRefreshFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });

    const retry2 = confirmTaskReload(h.taskPushes, h.nextSeq, h.scope, TASK_ID);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({
      status: "syncing",
      phase: "confirming",
      retryReason: "saved",
    });
    h.reads[2]?.resolve(h.listResponse(saved));
    await retry2;

    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();
    expect(h.currentTask().metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
      "已有指标",
      "新指标",
    ]);
  });

  it("PATCH 开始前与 PATCH 途中发出的旧重读在 PATCH 结束后晚到，被 floor 拦截且不解锁或回退状态", async () => {
    const h = setup();
    const prePatchReload = h.taskPushes.reload(h.scope);
    expect(h.reads).toHaveLength(1);

    const savePromise = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("已有指标"), source("新指标")],
    });
    expect(h.patches).toHaveLength(1);

    h.pushTask(makeTask(["已有指标"], "每周二"));
    const midPatchReload = h.taskPushes.reload(h.scope);
    expect(h.reads).toHaveLength(2);

    const saved = makeTask(["已有指标", "新指标"], "每周二");
    h.patches[0]?.resolve(saved);
    await flush();

    expect(h.reads).toHaveLength(3);
    h.reads[2]?.reject(new RequestFailed(503, "确认补读失败"));
    await expect(savePromise).rejects.toBeInstanceOf(TaskRefreshFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });

    h.reads[0]?.resolve(h.listResponse(makeTask(["已有指标"])));
    h.reads[1]?.resolve(h.listResponse(makeTask(["已有指标"], "每周二")));
    await Promise.all([prePatchReload, midPatchReload]);

    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });
    expect(h.currentTask().cadence).toBe("每周二");
  });

  it("confirm 在途时收到迟到旧推送，不丢弃确认 GET 也不误解锁，跟进补读认回最终状态；unsynced 只由权威重读解锁，4xx 干净解锁", async () => {
    const h = setup();
    const savePromise = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("已有指标"), source("已保存指标")],
    });
    h.pushTask(makeTask(["已有指标"], "旧一"));

    const committed = makeTask(["已有指标", "已保存指标"], "旧二");
    h.patches[0]?.resolve(committed);
    await flush();
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "syncing", phase: "confirming" });
    expect(h.reads).toHaveLength(1);

    h.pushTask(makeTask(["已有指标"], "旧二"));
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "syncing", phase: "confirming" });
    expect(h.currentTask().cadence).toBe("旧一");

    h.reads[0]?.resolve(h.listResponse(committed));
    await flush();
    expect(h.reads, "期间有推送到达，触发跟进补读确认没有漏掉最新写入").toHaveLength(2);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "syncing", phase: "confirming" });
    expect(h.currentTask().metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
      "已有指标",
      "已保存指标",
    ]);

    const concurrent = makeTask(["已有指标", "已保存指标"], "并发最新");
    h.pushTask(concurrent);
    h.reads[1]?.resolve(h.listResponse(committed));
    await flush();
    expect(h.reads, "第二趟期间又来了推送，继续跟进第三趟").toHaveLength(3);

    h.reads[2]?.resolve(h.listResponse(concurrent));
    await savePromise;
    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();
    expect(h.currentTask().cadence).toBe("并发最新");

    const failSave = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("已有指标"), source("已保存指标"), source("第三个")],
    });
    h.pushTask(makeTask(["已有指标", "已保存指标"], "推送X"));
    h.patches[1]?.resolve(makeTask(["已有指标", "已保存指标", "第三个"], "推送X"));
    await flush();
    h.reads[3]?.reject(new RequestFailed(503, "补读失败"));
    await expect(failSave).rejects.toBeInstanceOf(TaskRefreshFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });

    h.pushTask(makeTask(["已有指标"], "迟到推送"));
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "saved" });

    const reconnectReload = h.taskPushes.reload(h.scope);
    h.reads[4]?.resolve(h.listResponse(makeTask(["已有指标", "已保存指标", "第三个"], "推送X")));
    await reconnectReload;
    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();
    expect(h.currentTask().metricSources.map((s) => (s.kind === "reported" ? s.label : s.kind))).toEqual([
      "已有指标",
      "已保存指标",
      "第三个",
    ]);

    const rejected = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("坏掉的")],
    });
    expect(h.stateOf().metricsSync[TASK_ID]?.status).toBe("syncing");
    h.patches[2]?.reject(new RequestFailed(400, "参数有误"));
    await expect(rejected).rejects.toBeInstanceOf(RequestFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();
  });

  it("PATCH 5xx 不确定失败将旧重读拒之门外并进入 uncertain，干净任务上的 reloadTask 不污染 metricsSync", async () => {
    const h = setup();
    const cleanReload = confirmTaskReload(h.taskPushes, h.nextSeq, h.scope, TASK_ID);
    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();
    h.reads[0]?.resolve(h.listResponse(makeTask(["已有指标"])));
    await cleanReload;
    expect(h.stateOf().metricsSync[TASK_ID]).toBeUndefined();

    const savePromise = saveMetricSources(h.taskPushes, h.nextSeq, h.scope, h.currentTask(), {
      metricSources: [source("已有指标"), source("待定指标")],
    });
    h.pushTask(makeTask(["已有指标"], "每周四"));
    const midReload = h.taskPushes.reload(h.scope);
    expect(h.reads).toHaveLength(2);

    h.patches[0]?.reject(new RequestFailed(500, "网关超时"));
    await expect(savePromise).rejects.toBeInstanceOf(RequestFailed);
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "uncertain" });

    h.reads[1]?.resolve(h.listResponse(makeTask(["已有指标"], "每周四")));
    await midReload;
    expect(h.stateOf().metricsSync[TASK_ID]).toMatchObject({ status: "unsynced", reason: "uncertain" });
  });
});
