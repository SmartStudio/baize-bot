import { describe, expect, it } from "vitest";
import { TopicTask, metricKeyOf, type MetricSource } from "@baize/shared";
import { parseGoalPatch, resolveGoalMetric, type GoalDraft } from "./TaskCard.js";

const makeTask = (metricSources: MetricSource[], goal: TopicTask["goal"] = null) =>
  TopicTask.parse({
    id: "tsk_1",
    groupId: "grp_1",
    number: "T-0001",
    title: "测试项目",
    summary: "",
    cadence: "",
    dueAt: null,
    checklist: [],
    currentBotId: null,
    handled: [],
    status: "active",
    goal,
    metricSources,
    metric: { kind: "unread" },
    metrics: metricSources.map((source) => ({ key: metricKeyOf(source), metric: { kind: "unread" }, account: null })),
  });

const draft = (overrides: Partial<GoalDraft> = {}): GoalDraft => ({
  target: "2000",
  unit: "粉",
  due: { kind: "kept", dueAt: null },
  metric: { kind: "kept" },
  ...overrides,
});

describe("GoalEditor metric draft resolution", () => {
  const oldSource: MetricSource = { kind: "reported", platform: "xiaohongshu", label: "旧指标" };
  const newSource: MetricSource = { kind: "reported", platform: "xiaohongshu", label: "新指标" };

  it("未改过下拉选择时跟随并发改名后的 task.goal.metric，且提交时省略 metric 保留服务端新键", () => {
    const renamedTask = makeTask([newSource], {
      target: 1000,
      unit: "粉",
      dueAt: null,
      metric: metricKeyOf(newSource),
    });
    expect(resolveGoalMetric(renamedTask, { kind: "kept" })).toBe("reported:新指标");

    const res = parseGoalPatch(renamedTask, draft());
    expect(res).toEqual({
      goal: { target: 2000, unit: "粉", dueAt: null },
    });
    if ("goal" in res) expect("metric" in res.goal).toBe(false);
  });

  it("用户显式选了手记的数时即使并发改名也提交 metric: null", () => {
    const renamedTask = makeTask([newSource], {
      target: 1000,
      unit: "粉",
      dueAt: null,
      metric: metricKeyOf(newSource),
    });
    expect(resolveGoalMetric(renamedTask, { kind: "edited", metric: null })).toBeNull();
    expect(parseGoalPatch(renamedTask, draft({ metric: { kind: "edited", metric: null } }))).toEqual({
      goal: { target: 2000, unit: "粉", dueAt: null, metric: null },
    });
  });

  it("还没有目标时默认选第一个来源并随目标一起提交", () => {
    const taskWithSource = makeTask([oldSource], null);
    expect(resolveGoalMetric(taskWithSource, { kind: "kept" })).toBe("reported:旧指标");
    expect(parseGoalPatch(taskWithSource, draft())).toEqual({
      goal: { target: 2000, unit: "粉", dueAt: null, metric: "reported:旧指标" },
    });

    const plainTask = makeTask([], null);
    expect(resolveGoalMetric(plainTask, { kind: "kept" })).toBeNull();
    expect(parseGoalPatch(plainTask, draft())).toEqual({
      goal: { target: 2000, unit: "粉", dueAt: null, metric: null },
    });
  });

  it("用户显式选中的来源被移除后回退到 null（手记的数）", () => {
    const removedTask = makeTask([newSource], {
      target: 1000,
      unit: "粉",
      dueAt: null,
      metric: metricKeyOf(newSource),
    });
    expect(resolveGoalMetric(removedTask, { kind: "edited", metric: "reported:已删除" })).toBeNull();
    expect(parseGoalPatch(removedTask, draft({ metric: { kind: "edited", metric: "reported:已删除" } }))).toEqual({
      goal: { target: 2000, unit: "粉", dueAt: null, metric: null },
    });
  });
});
