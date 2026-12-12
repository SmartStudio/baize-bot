import {
  MAX_METRIC_SOURCES,
  MetricSource,
  MetricSources,
  metricKeyOf,
  type Account,
  type AccountId,
  type OAuthPlatform,
  type Platform,
  type ProjectGoal,
  type TopicTask,
} from "@baize/shared";

export type MetricSourceKind = MetricSource["kind"];

export const METRIC_SOURCE_KINDS: readonly MetricSourceKind[] = ["github_stars", "x_followers", "reported"];

export const METRIC_SOURCE_KIND_LABEL: Record<MetricSourceKind, string> = {
  github_stars: "GitHub 星数",
  x_followers: "X 粉丝数",
  reported: "Bot 报的数",
};

export type MetricSourceDraft =
  | { readonly kind: "github_stars"; readonly accountId: AccountId | null; readonly repo: string }
  | { readonly kind: "x_followers"; readonly accountId: AccountId | null }
  | { readonly kind: "reported"; readonly platform: Platform; readonly label: string };

export type MetricSourcesPatch = {
  readonly metricSources: MetricSource[];
  readonly goal?: ProjectGoal | null;
};

export type MetricSourceResult =
  { readonly ok: true; readonly patch: MetricSourcesPatch } | { readonly ok: false; readonly error: string };

export const connectedMetricAccounts = (accounts: readonly Account[], platform: OAuthPlatform): Account[] =>
  accounts.filter((account) => account.platform === platform && account.via === "api" && account.login === "valid");

export const resolveMetricAccountId = (
  accounts: readonly Account[],
  platform: OAuthPlatform,
  current: AccountId | null,
): AccountId | null => {
  const connected = connectedMetricAccounts(accounts, platform);
  if (current !== null && connected.some((account) => account.id === current)) return current;
  return connected[0]?.id ?? null;
};

export const defaultMetricDraft = (kind: MetricSourceKind, accounts: readonly Account[]): MetricSourceDraft => {
  switch (kind) {
    case "github_stars":
      return { kind: "github_stars", accountId: resolveMetricAccountId(accounts, "github", null), repo: "" };
    case "x_followers":
      return { kind: "x_followers", accountId: resolveMetricAccountId(accounts, "x", null) };
    case "reported":
      return { kind: "reported", platform: "xiaohongshu", label: "" };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
};

export const draftFromMetricSource = (source: MetricSource, accounts: readonly Account[]): MetricSourceDraft => {
  switch (source.kind) {
    case "github_stars":
      return {
        kind: "github_stars",
        accountId: resolveMetricAccountId(accounts, "github", source.accountId),
        repo: source.repo,
      };
    case "x_followers":
      return {
        kind: "x_followers",
        accountId: resolveMetricAccountId(accounts, "x", source.accountId),
      };
    case "reported":
      return { kind: "reported", platform: source.platform, label: source.label };
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
};

const parseMetricSourceDraft = (
  draft: MetricSourceDraft,
): { readonly ok: true; readonly source: MetricSource } | { readonly ok: false; readonly error: string } => {
  switch (draft.kind) {
    case "github_stars": {
      if (draft.accountId === null) return { ok: false, error: "先连上一个 GitHub 账号" };
      const repo = draft.repo.trim();
      if (repo.split("/").some((part) => part === "." || part === "..")) {
        return { ok: false, error: "仓库写成 owner/repo，比如 baize/bot" };
      }
      const parsed = MetricSource.safeParse({ kind: "github_stars", accountId: draft.accountId, repo });
      if (!parsed.success) return { ok: false, error: "仓库写成 owner/repo，比如 baize/bot" };
      return { ok: true, source: parsed.data };
    }
    case "x_followers": {
      if (draft.accountId === null) return { ok: false, error: "先连上一个接口授权的 X 账号" };
      const parsed = MetricSource.safeParse({ kind: "x_followers", accountId: draft.accountId });
      if (!parsed.success) return { ok: false, error: "X 账号不对" };
      return { ok: true, source: parsed.data };
    }
    case "reported": {
      const label = draft.label.trim();
      if (label.length === 0) return { ok: false, error: "写个指标名，比如粉丝数、互动率" };
      if (label.length > 40) return { ok: false, error: "指标名最多 40 个字" };
      const parsed = MetricSource.safeParse({ kind: "reported", platform: draft.platform, label });
      if (!parsed.success) return { ok: false, error: "指标格式不对" };
      return { ok: true, source: parsed.data };
    }
    default: {
      const _exhaustive: never = draft;
      return _exhaustive;
    }
  }
};

export const addMetricSourcePatch = (task: TopicTask, draft: MetricSourceDraft): MetricSourceResult => {
  if (task.metricSources.length >= MAX_METRIC_SOURCES) {
    return { ok: false, error: `一个项目最多挂 ${MAX_METRIC_SOURCES} 个指标` };
  }
  const parsed = parseMetricSourceDraft(draft);
  if (!parsed.ok) return parsed;
  const key = metricKeyOf(parsed.source);
  if (task.metricSources.some((existing) => metricKeyOf(existing) === key)) {
    return { ok: false, error: "这个指标已经挂上了" };
  }
  const nextSources = [...task.metricSources, parsed.source];
  const checked = MetricSources.safeParse(nextSources);
  if (!checked.success) return { ok: false, error: checked.error.issues[0]?.message ?? "指标设置不对" };
  return { ok: true, patch: { metricSources: checked.data } };
};

export const editMetricSourcePatch = (task: TopicTask, index: number, draft: MetricSourceDraft): MetricSourceResult => {
  const previous = task.metricSources[index];
  if (previous === undefined) return { ok: false, error: "找不到要改的指标" };
  const parsed = parseMetricSourceDraft(draft);
  if (!parsed.ok) return parsed;
  const nextKey = metricKeyOf(parsed.source);
  if (task.metricSources.some((existing, at) => at !== index && metricKeyOf(existing) === nextKey)) {
    return { ok: false, error: "这个指标已经挂上了" };
  }
  const nextSources = task.metricSources.map((existing, at) => (at === index ? parsed.source : existing));
  const checked = MetricSources.safeParse(nextSources);
  if (!checked.success) return { ok: false, error: checked.error.issues[0]?.message ?? "指标设置不对" };
  const prevKey = metricKeyOf(previous);
  if (task.goal !== null && task.goal.metric === prevKey && nextKey !== prevKey) {
    return {
      ok: true,
      patch: { metricSources: checked.data, goal: { ...task.goal, metric: nextKey } },
    };
  }
  return { ok: true, patch: { metricSources: checked.data } };
};

export const removeMetricSourcePatch = (task: TopicTask, removeKey: string): MetricSourcesPatch => {
  const metricSources = task.metricSources.filter((source) => metricKeyOf(source) !== removeKey);
  if (task.goal !== null && task.goal.metric === removeKey) {
    return { metricSources, goal: { ...task.goal, metric: null } };
  }
  return { metricSources };
};
