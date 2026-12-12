import { useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import {
  AccountId,
  MAX_METRIC_SOURCES,
  Platform,
  UNREAD_METRIC,
  metricKeyOf,
  type Account,
  type MetricSource,
  type TopicTask,
} from "@baize/shared";
import { RequestFailed } from "../api/client.js";
import { TaskRefreshFailed } from "../state/app.js";
import type { MetricSyncState } from "../state/types.js";
import { UNREAD_TEXT, metricNameOf, numberText, weekDeltaOf, weekDeltaText } from "../state/project.js";
import { PLATFORM } from "./messages/content.js";
import { dueTextOf } from "./TaskCard.js";
import {
  METRIC_SOURCE_KINDS,
  METRIC_SOURCE_KIND_LABEL,
  addMetricSourcePatch,
  connectedMetricAccounts,
  defaultMetricDraft,
  draftFromMetricSource,
  editMetricSourcePatch,
  removeMetricSourcePatch,
  resolveMetricAccountId,
  type MetricSourceDraft,
  type MetricSourceKind,
  type MetricSourcesPatch,
} from "./metricSources.js";

type FormMode =
  | { readonly kind: "closed" }
  | { readonly kind: "add"; readonly draft: MetricSourceDraft }
  | { readonly kind: "edit"; readonly index: number; readonly targetKey: string; readonly draft: MetricSourceDraft };

type Props = {
  task: TopicTask;
  accounts: readonly Account[];
  sync: MetricSyncState | null;
  now: Date;
  onSave: (patch: MetricSourcesPatch) => Promise<void>;
  onReload: () => Promise<void>;
  onLoadAccounts: () => Promise<void>;
  onOpenAccounts: () => void;
};

export const ProjectMetrics = ({
  task,
  accounts,
  sync,
  now,
  onSave,
  onReload,
  onLoadAccounts,
  onOpenAccounts,
}: Props) => {
  const [mode, setMode] = useState<FormMode>({ kind: "closed" });
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const syncing = sync?.status === "syncing";
  const unsynced = sync?.status === "unsynced" ? sync.reason : null;
  const locked = sync !== null;
  if (unsynced !== null && mode.kind !== "closed") {
    setMode({ kind: "closed" });
    setError(null);
  }

  const atCap = task.metricSources.length >= MAX_METRIC_SOURCES;
  const [wasAtCap, setWasAtCap] = useState(atCap);
  if (atCap !== wasAtCap) {
    setWasAtCap(atCap);
    if (atCap && mode.kind === "add") {
      setMode({ kind: "closed" });
      setError(null);
    }
  }
  const editingTarget = mode.kind === "edit" ? task.metricSources[mode.index] : undefined;
  if (
    !locked &&
    mode.kind === "edit" &&
    (editingTarget === undefined || metricKeyOf(editingTarget) !== mode.targetKey)
  ) {
    setMode({ kind: "closed" });
    setError(null);
  }

  const openAdd = () => {
    if (locked) return;
    setError(null);
    setMode({ kind: "add", draft: defaultMetricDraft("github_stars", accounts) });
    void onLoadAccounts().catch(() => undefined);
  };

  const openEdit = (index: number, source: MetricSource) => {
    if (locked) return;
    setError(null);
    setMode({ kind: "edit", index, targetKey: metricKeyOf(source), draft: draftFromMetricSource(source, accounts) });
    void onLoadAccounts().catch(() => undefined);
  };

  const closeForm = () => {
    setError(null);
    setMode({ kind: "closed" });
  };

  const runSave = async (patch: MetricSourcesPatch) => {
    if (locked || busyRef.current) return;
    busyRef.current = true;
    setError(null);
    try {
      await onSave(patch);
      setMode({ kind: "closed" });
    } catch (cause) {
      if (cause instanceof TaskRefreshFailed || !(cause instanceof RequestFailed) || cause.status >= 500) {
        setMode({ kind: "closed" });
        return;
      }
      setError(cause.reason ?? "没存上，再试一次");
    } finally {
      busyRef.current = false;
    }
  };

  const reread = async () => {
    if (syncing || busyRef.current) return;
    busyRef.current = true;
    try {
      await onReload();
    } catch {
      // 没读回最新快照时保持失步锁定，由横幅留给用户再试。
    } finally {
      busyRef.current = false;
    }
  };

  const githubAccounts = connectedMetricAccounts(accounts, "github");
  const xAccounts = connectedMetricAccounts(accounts, "x");

  const resolvedDraft = (draft: MetricSourceDraft): MetricSourceDraft => {
    if (draft.kind === "github_stars") {
      return { ...draft, accountId: resolveMetricAccountId(accounts, "github", draft.accountId) };
    }
    if (draft.kind === "x_followers") {
      return { ...draft, accountId: resolveMetricAccountId(accounts, "x", draft.accountId) };
    }
    return draft;
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (mode.kind === "closed" || locked) return;
    const draft = resolvedDraft(mode.draft);
    const result =
      mode.kind === "add" ? addMetricSourcePatch(task, draft) : editMetricSourcePatch(task, mode.index, draft);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    void runSave(result.patch);
  };

  const formDraft = mode.kind === "closed" ? null : resolvedDraft(mode.draft);
  const missingAccount =
    formDraft !== null &&
    ((formDraft.kind === "github_stars" && formDraft.accountId === null) ||
      (formDraft.kind === "x_followers" && formDraft.accountId === null));

  const switchKind = (kind: MetricSourceKind) => {
    if (mode.kind === "closed") return;
    setError(null);
    setMode({ ...mode, draft: defaultMetricDraft(kind, accounts) });
  };

  const updateDraft = (draft: MetricSourceDraft) => {
    if (mode.kind === "closed") return;
    setError(null);
    setMode({ ...mode, draft });
  };

  return (
    <div className="project-metrics-wrap">
      {task.metricSources.length === 0 ? null : (
        <ul className="project-metrics" data-testid="project-metrics">
          {task.metricSources.map((source, index) => {
            const reading = task.metrics[index];
            const key = reading?.key ?? metricKeyOf(source);
            const metric = reading?.metric ?? UNREAD_METRIC;
            const week = metric.kind === "read" ? weekDeltaText(weekDeltaOf(metric, now)) : null;
            return (
              <li key={key} data-testid="project-metric">
                <span className="project-metric-name">
                  {metricNameOf(source)}
                  {key === task.goal?.metric ? <span className="project-metric-goal">目标</span> : null}
                </span>
                {metric.kind === "unread" ? (
                  <span>{UNREAD_TEXT}</span>
                ) : (
                  <>
                    <b>{numberText(metric.current)}</b>
                    {week === null ? null : <span className="project-up">{week}</span>}
                    <span>读于 {dueTextOf(metric.sampledAt)}</span>
                  </>
                )}
                {reading?.account === "disconnected" ? (
                  <button
                    type="button"
                    className="link-button"
                    data-testid="project-metric-connect"
                    onClick={onOpenAccounts}
                  >
                    账号没连上，去连接
                  </button>
                ) : null}
                <span className="project-metric-actions">
                  <button
                    type="button"
                    className="link-button project-metric-action"
                    data-testid="project-metric-edit"
                    disabled={locked}
                    onClick={() => openEdit(index, source)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="link-button project-metric-action project-metric-remove"
                    data-testid="project-metric-remove"
                    disabled={locked}
                    onClick={() => void runSave(removeMetricSourcePatch(task, key))}
                  >
                    移除
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <div className="project-metrics-controls">
        {atCap ? (
          <span className="project-metric-cap" data-testid="project-metric-cap">
            已挂满 {MAX_METRIC_SOURCES} 个指标
          </span>
        ) : mode.kind === "closed" ? (
          <button
            type="button"
            className="link-button project-metric-add"
            data-testid="project-metric-add"
            disabled={locked}
            onClick={openAdd}
          >
            <Plus size={14} aria-hidden="true" />
            添加指标
          </button>
        ) : null}
        {mode.kind === "closed" && error !== null ? (
          <p className="project-metric-error" data-testid="metric-source-error" role="alert">
            {error}
          </p>
        ) : null}
        {formDraft === null ? null : (
          <form className="project-metric-form" data-testid="project-metric-form" onSubmit={submit} noValidate>
            <label className="field">
              <span>指标类型</span>
              <select
                data-testid="metric-source-kind"
                disabled={locked}
                value={formDraft.kind}
                onChange={(event) => {
                  const next = METRIC_SOURCE_KINDS.find((kind) => kind === event.target.value);
                  if (next !== undefined) switchKind(next);
                }}
              >
                {METRIC_SOURCE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {METRIC_SOURCE_KIND_LABEL[kind]}
                  </option>
                ))}
              </select>
            </label>
            {formDraft.kind === "github_stars" ? (
              <>
                {githubAccounts.length === 0 ? (
                  <div className="project-metric-no-account" data-testid="metric-source-no-account">
                    还没有已连接的 GitHub 账号{" "}
                    <button
                      type="button"
                      className="link-button"
                      data-testid="metric-source-open-accounts"
                      onClick={onOpenAccounts}
                    >
                      去账号设置连接
                    </button>
                  </div>
                ) : (
                  <label className="field">
                    <span>GitHub 账号</span>
                    <select
                      data-testid="metric-source-account"
                      disabled={locked}
                      value={formDraft.accountId ?? ""}
                      onChange={(event) =>
                        updateDraft({ ...formDraft, accountId: AccountId.parse(event.target.value) })
                      }
                    >
                      {githubAccounts.map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.handle ?? account.id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="field">
                  <span>仓库</span>
                  <input
                    data-testid="metric-source-repo"
                    disabled={locked}
                    placeholder="owner/repo"
                    value={formDraft.repo}
                    onChange={(event) => updateDraft({ ...formDraft, repo: event.target.value })}
                  />
                  <small>格式：owner/repo，如 baize/bot</small>
                </label>
              </>
            ) : formDraft.kind === "x_followers" ? (
              xAccounts.length === 0 ? (
                <div className="project-metric-no-account" data-testid="metric-source-no-account">
                  还没有通过接口授权的 X 账号{" "}
                  <button
                    type="button"
                    className="link-button"
                    data-testid="metric-source-open-accounts"
                    onClick={onOpenAccounts}
                  >
                    去账号设置连接
                  </button>
                </div>
              ) : (
                <label className="field">
                  <span>X 账号</span>
                  <select
                    data-testid="metric-source-account"
                    disabled={locked}
                    value={formDraft.accountId ?? ""}
                    onChange={(event) => updateDraft({ ...formDraft, accountId: AccountId.parse(event.target.value) })}
                  >
                    {xAccounts.map((account) => (
                      <option key={account.id} value={account.id}>
                        {account.handle ?? account.id}
                      </option>
                    ))}
                  </select>
                </label>
              )
            ) : (
              <>
                <label className="field">
                  <span>平台</span>
                  <select
                    data-testid="metric-source-platform"
                    disabled={locked}
                    value={formDraft.platform}
                    onChange={(event) => updateDraft({ ...formDraft, platform: Platform.parse(event.target.value) })}
                  >
                    {Platform.options.map((platform) => (
                      <option key={platform} value={platform}>
                        {PLATFORM[platform]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>指标名</span>
                  <input
                    data-testid="metric-source-label"
                    disabled={locked}
                    placeholder="如：粉丝数、互动率"
                    value={formDraft.label}
                    onChange={(event) => updateDraft({ ...formDraft, label: event.target.value })}
                  />
                  <small>最多 40 个字</small>
                </label>
              </>
            )}
            <span className="project-metric-form-actions">
              <button
                type="submit"
                className="primary-button"
                data-testid="metric-source-save"
                disabled={locked || missingAccount}
              >
                {mode.kind === "add" ? "添加" : "保存"}
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="metric-source-cancel"
                disabled={locked}
                onClick={closeForm}
              >
                取消
              </button>
            </span>
            {error === null ? null : (
              <p className="project-metric-error" data-testid="metric-source-error" role="alert">
                {error}
              </p>
            )}
          </form>
        )}
        {syncing ? (
          <p className="project-metric-syncing" role="status" data-testid="project-metrics-syncing">
            正在同步指标…
          </p>
        ) : null}
        {unsynced === null ? null : (
          <p className="project-metric-error" role="alert" data-testid="project-metrics-refresh-failed">
            {unsynced === "saved"
              ? "指标已存上，刷新没成功，重新读取后再修改。"
              : "没确认是否存上，请先重新读取最新指标。"}{" "}
            <button type="button" className="ghost-button" onClick={() => void reread()}>
              重新读取
            </button>
          </p>
        )}
      </div>
    </div>
  );
};
