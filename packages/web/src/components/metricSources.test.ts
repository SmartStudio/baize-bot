import { describe, expect, it } from "vitest";
import { Account, AccountId, MAX_METRIC_SOURCES, TopicTask, metricKeyOf, type MetricSource } from "@baize/shared";
import {
  addMetricSourcePatch,
  connectedMetricAccounts,
  defaultMetricDraft,
  draftFromMetricSource,
  editMetricSourcePatch,
  removeMetricSourcePatch,
  resolveMetricAccountId,
} from "./metricSources.js";

const STAMP = "2026-01-01T00:00:00.000Z";

const makeAccount = (
  id: string,
  platform: Account["platform"],
  opts: { via?: Account["via"]; login?: Account["login"]; handle?: string | null } = {},
) =>
  Account.parse({
    id,
    ownerId: "usr_1",
    computerId: "cmp_1",
    platform,
    via: opts.via ?? "api",
    handle: opts.handle ?? `${platform}_${id}`,
    tier: "confirm_publish",
    login: opts.login ?? "valid",
    loginChangedAt: STAMP,
    lastLoginFailure: null,
    missingScope: null,
    createdAt: STAMP,
  });

const makeTask = (overrides: { metricSources?: MetricSource[]; goal?: TopicTask["goal"] } = {}) =>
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
    goal: overrides.goal ?? null,
    metricSources: overrides.metricSources ?? [],
    metric: { kind: "unread" },
    metrics: (overrides.metricSources ?? []).map((source) => ({
      key: metricKeyOf(source),
      metric: { kind: "unread" },
      account: null,
    })),
  });

describe("connectedMetricAccounts", () => {
  it("只返回对应平台且通过接口授权登录有效的账号", () => {
    const ghValid = makeAccount("acc_gh_valid", "github");
    const ghExpired = makeAccount("acc_gh_expired", "github", { login: "expired" });
    const ghNone = makeAccount("acc_gh_none", "github", { login: "none" });
    const xApiValid = makeAccount("acc_x_api", "x");
    const xBrowserValid = makeAccount("acc_x_browser", "x", { via: "computer" });
    const xhsValid = makeAccount("acc_xhs", "xiaohongshu", { via: "computer" });
    const all = [ghValid, ghExpired, ghNone, xApiValid, xBrowserValid, xhsValid];

    expect(connectedMetricAccounts(all, "github").map((a) => a.id)).toEqual([ghValid.id]);
    expect(connectedMetricAccounts(all, "x").map((a) => a.id)).toEqual([xApiValid.id]);
    expect(resolveMetricAccountId(all, "github", ghExpired.id)).toBe(ghValid.id);
    expect(resolveMetricAccountId(all, "github", ghValid.id)).toBe(ghValid.id);
    expect(resolveMetricAccountId([ghExpired, xBrowserValid], "x", null)).toBeNull();
  });
});

describe("addMetricSourcePatch", () => {
  const ghAccount = AccountId.parse("acc_gh_1");
  const ghAccount2 = AccountId.parse("acc_gh_2");
  const xAccount = AccountId.parse("acc_x_1");

  it("能添加三种来源并去掉首尾空白", () => {
    const empty = makeTask();

    const gh = addMetricSourcePatch(empty, { kind: "github_stars", accountId: ghAccount, repo: " baize/bot " });
    expect(gh).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "github_stars", accountId: ghAccount, repo: "baize/bot" }] },
    });

    const x = addMetricSourcePatch(empty, { kind: "x_followers", accountId: xAccount });
    expect(x).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "x_followers", accountId: xAccount }] },
    });

    const rep = addMetricSourcePatch(empty, { kind: "reported", platform: "xiaohongshu", label: "  粉丝数  " });
    expect(rep).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "reported", platform: "xiaohongshu", label: "粉丝数" }] },
    });
  });

  it("缺少已连接账号时拒绝", () => {
    const empty = makeTask();
    expect(addMetricSourcePatch(empty, { kind: "github_stars", accountId: null, repo: "baize/bot" }).ok).toBe(false);
    expect(addMetricSourcePatch(empty, { kind: "x_followers", accountId: null }).ok).toBe(false);
  });

  it("校验 GitHub 仓库格式与路径段", () => {
    const empty = makeTask();
    for (const repo of ["", "noslash", "a/b/c", "../repo", "./repo", "owner/.", "owner/.."]) {
      const res = addMetricSourcePatch(empty, { kind: "github_stars", accountId: ghAccount, repo });
      expect(res.ok, `应拒绝 ${repo}`).toBe(false);
    }
  });

  it("校验 Bot 报的数名字非空且不超过 40 字，首尾带空白的 40 字应原样保留", () => {
    const empty = makeTask();
    expect(addMetricSourcePatch(empty, { kind: "reported", platform: "xiaohongshu", label: "   " }).ok).toBe(false);
    expect(addMetricSourcePatch(empty, { kind: "reported", platform: "xiaohongshu", label: "长".repeat(41) })).toEqual({
      ok: false,
      error: "指标名最多 40 个字",
    });
    const forty = "长".repeat(40);
    expect(addMetricSourcePatch(empty, { kind: "reported", platform: "xiaohongshu", label: ` ${forty}` })).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "reported", platform: "xiaohongshu", label: forty }] },
    });
  });

  it("按 metricKeyOf 拒绝重复指标（含跨账号同仓库、跨平台同名）", () => {
    const existing: MetricSource[] = [
      { kind: "github_stars", accountId: ghAccount, repo: "baize/bot" },
      { kind: "x_followers", accountId: xAccount },
      { kind: "reported", platform: "xiaohongshu", label: "粉丝数" },
    ];
    const task = makeTask({ metricSources: existing });

    expect(addMetricSourcePatch(task, { kind: "github_stars", accountId: ghAccount2, repo: "baize/bot" })).toEqual({
      ok: false,
      error: "这个指标已经挂上了",
    });
    expect(addMetricSourcePatch(task, { kind: "x_followers", accountId: xAccount })).toEqual({
      ok: false,
      error: "这个指标已经挂上了",
    });
    expect(addMetricSourcePatch(task, { kind: "reported", platform: "x", label: " 粉丝数 " })).toEqual({
      ok: false,
      error: "这个指标已经挂上了",
    });
  });

  it("挂满 MAX_METRIC_SOURCES（8 个）后不再允许继续添加", () => {
    const sources: MetricSource[] = Array.from({ length: MAX_METRIC_SOURCES }, (_, i) => ({
      kind: "reported",
      platform: "xiaohongshu",
      label: `指标${i}`,
    }));
    const full = makeTask({ metricSources: sources });
    const res = addMetricSourcePatch(full, { kind: "reported", platform: "xiaohongshu", label: "指标8" });
    expect(res).toEqual({ ok: false, error: `一个项目最多挂 ${MAX_METRIC_SOURCES} 个指标` });
  });
});

describe("editMetricSourcePatch", () => {
  const ghAccount = AccountId.parse("acc_gh_1");

  it("编辑同一条 reported 只改平台时不误报重复", () => {
    const task = makeTask({
      metricSources: [{ kind: "reported", platform: "xiaohongshu", label: "粉丝" }],
    });
    const res = editMetricSourcePatch(task, 0, { kind: "reported", platform: "x", label: "粉丝" });
    expect(res).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "reported", platform: "x", label: "粉丝" }] },
    });
  });

  it("编辑成和另一条相同的键时拒绝", () => {
    const task = makeTask({
      metricSources: [
        { kind: "reported", platform: "xiaohongshu", label: "粉丝" },
        { kind: "reported", platform: "x", label: "互动率" },
      ],
    });
    const res = editMetricSourcePatch(task, 1, { kind: "reported", platform: "x", label: "粉丝" });
    expect(res).toEqual({ ok: false, error: "这个指标已经挂上了" });
  });

  it("键变更时带 goalMetricRebind，键不变时不带 goalMetricRebind，且不携带完整 goal", () => {
    const initial: MetricSource = { kind: "github_stars", accountId: ghAccount, repo: "baize/old" };
    const goal = { target: 100, unit: "星", dueAt: null, metric: metricKeyOf(initial) };
    const task = makeTask({ metricSources: [initial], goal });

    const renamed = editMetricSourcePatch(task, 0, {
      kind: "github_stars",
      accountId: ghAccount,
      repo: "baize/new",
    });
    expect(renamed).toEqual({
      ok: true,
      patch: {
        metricSources: [{ kind: "github_stars", accountId: ghAccount, repo: "baize/new" }],
        goalMetricRebind: { from: "github_stars:baize/old", to: "github_stars:baize/new" },
      },
    });

    const renamedWithoutGoal = editMetricSourcePatch(makeTask({ metricSources: [initial], goal: null }), 0, {
      kind: "github_stars",
      accountId: ghAccount,
      repo: "baize/new",
    });
    expect(renamedWithoutGoal).toEqual({
      ok: true,
      patch: {
        metricSources: [{ kind: "github_stars", accountId: ghAccount, repo: "baize/new" }],
        goalMetricRebind: { from: "github_stars:baize/old", to: "github_stars:baize/new" },
      },
    });

    const unchangedKeyTask = makeTask({
      metricSources: [{ kind: "reported", platform: "xiaohongshu", label: "粉丝" }],
      goal: { target: 100, unit: "粉", dueAt: null, metric: "reported:粉丝" },
    });
    const sameKey = editMetricSourcePatch(unchangedKeyTask, 0, {
      kind: "reported",
      platform: "x",
      label: "粉丝",
    });
    expect(sameKey).toEqual({
      ok: true,
      patch: { metricSources: [{ kind: "reported", platform: "x", label: "粉丝" }] },
    });
  });
});

describe("removeMetricSourcePatch & draft helpers", () => {
  const ghAccount = AccountId.parse("acc_gh_1");

  it("移除任意来源只带 goalMetricRebind({ from, to: null })，不携带完整 goal", () => {
    const stars: MetricSource = { kind: "github_stars", accountId: ghAccount, repo: "baize/bot" };
    const fans: MetricSource = { kind: "reported", platform: "xiaohongshu", label: "粉丝" };
    const task = makeTask({
      metricSources: [stars, fans],
      goal: { target: 1000, unit: "星", dueAt: null, metric: metricKeyOf(stars) },
    });

    expect(removeMetricSourcePatch(task, metricKeyOf(fans))).toEqual({
      metricSources: [stars],
      goalMetricRebind: { from: metricKeyOf(fans), to: null },
    });
    expect(removeMetricSourcePatch(task, metricKeyOf(stars))).toEqual({
      metricSources: [fans],
      goalMetricRebind: { from: metricKeyOf(stars), to: null },
    });
  });

  it("defaultMetricDraft 与 draftFromMetricSource 选用当前可用的接口账号", () => {
    const ghValid = makeAccount("acc_gh_valid", "github");
    expect(defaultMetricDraft("github_stars", [ghValid])).toEqual({
      kind: "github_stars",
      accountId: ghValid.id,
      repo: "",
    });
    expect(
      draftFromMetricSource({ kind: "github_stars", accountId: AccountId.parse("acc_missing"), repo: "baize/bot" }, [
        ghValid,
      ]),
    ).toEqual({
      kind: "github_stars",
      accountId: ghValid.id,
      repo: "baize/bot",
    });
  });
});
