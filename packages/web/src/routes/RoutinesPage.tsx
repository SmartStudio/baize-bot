import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ChevronLeft, Clock, Copy, Globe, Pause, Pencil, Play, Plus, ShieldCheck, X } from "lucide-react";
import { BotId, OnFailure, TimeZone, type Bot, type Routine, type RoutineId, type TriggerInput } from "@baize/shared";
import { RequestFailed } from "../api/client.js";
import { BotAvatar } from "../components/BotAvatar.js";
import { useFailureToast } from "../components/Toasts.js";
import { useApp } from "../state/app.js";
import type { Conversation } from "../state/types.js";
import { MY_ROUTINES } from "../state/routines.js";
import { CRON_PRESETS, DEFAULT_TIME, cronExprOf, cronPresetOf, describeTriggers } from "../components/routines/cron.js";
import { timeZoneOptionsOf } from "../components/routines/timezone.js";
import { ROUTINE_STATE, RoutineStateChip } from "../components/routines/RoutineStateChip.js";
import { routineSectionsOf } from "../components/routines/sections.js";
import { NEW_PREFILL, assistantGroupOf, editPrefill, prefillState } from "../components/routines/prefill.js";
import { pathOf } from "./screen.js";

type RoutineRun = Routine["runs"][number];
type SwitchTo = "on" | "paused";

// 新建和改都回主助理的对话，这里只剩列表和某一条的详情（运行记录、删除、webhook 地址在这）。
type View = { kind: "list" } | { kind: "editing"; routineId: RoutineId };

type Form = {
  name: string;
  instruction: string;
  triggers: TriggerInput[];
  timezone: Routine["timezone"];
  onFailure: Routine["onFailure"];
};

const executorsOf = (routine: Routine, bots: Record<BotId, Bot>, conversations: readonly Conversation[]): Bot[] => {
  const project = conversations.find((c) => c.kind === "team" && c.groupId === routine.groupId);
  const ids = project?.kind === "team" ? project.botIds : Object.keys(bots);
  return ids.flatMap((id) => {
    const bot = bots[BotId.parse(id)];
    return bot !== undefined && (bot.role === "assistant" || bot.role === "member") ? [bot] : [];
  });
};

const formOf = (routine: Routine): Form => ({
  name: routine.name,
  instruction: routine.instruction,
  triggers: routine.triggers,
  timezone: routine.timezone,
  onFailure: routine.onFailure,
});

const pad = (value: number) => String(value).padStart(2, "0");

const stampOf = (iso: string, now: Date): string => {
  const at = new Date(iso);
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString()
    ? `今天 ${clock}`
    : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${clock}`;
};

const RUN_STATUS_TEXT: Record<RoutineRun["status"], string> = {
  running: "运行中",
  ok: "完成",
  failed: "失败",
  stopped: "停下等你",
};

const waitingForApproval = (run: RoutineRun): boolean =>
  (run.status === "stopped" || run.status === "running") &&
  (run.note.startsWith("1 条等你点头") || run.note.startsWith("等你点头，下次照常跑"));

const runText = (run: RoutineRun): string => {
  const status = RUN_STATUS_TEXT[run.status];
  if ((run.status === "stopped" || run.status === "failed" || waitingForApproval(run)) && run.note.length > 0)
    return run.note;
  return run.note.length === 0 ? status : `${status} · ${run.note}`;
};

const schedulePrefix = ({ state, triggers, runs }: Routine): string => {
  if (state !== "on" || triggers.length === 0 || runs[0]?.status === "running") return "";
  if (triggers.every((trigger) => trigger.kind === "webhook")) return "等待触发：";
  return runs.length === 0 ? "首次定时：" : "等待下次：";
};

const RunConversation = ({ to }: { to: string }) => (
  <Link className="link-button" to={to}>
    查看会话
  </Link>
);

type Trial =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "submitted"; startedAt: string | null }
  | { kind: "multiple"; runs: RoutineRun[] }
  | { kind: "failed"; message: string };

const trialText = (trial: Trial, run: RoutineRun | undefined): string => {
  if (trial.kind === "idle") return "";
  if (trial.kind === "submitting") return "正在发起试跑…";
  if (trial.kind === "failed") return trial.message;
  if (trial.kind === "multiple") return `试跑已提交，同时新增 ${trial.runs.length} 条运行记录`;
  if (run === undefined) return "试跑已提交，等待确认运行记录";
  if (waitingForApproval(run)) return `试跑等待处理 · ${run.note}`;
  if (run.status === "failed" && run.note.length > 0) return `试跑失败 · ${run.note}`;
  if (run.status === "stopped" && run.note.length > 0) return `试跑已停止 · ${run.note}`;
  return `试跑${runText(run)}`;
};

const TRIAL_FAILURE = "没开始试跑，再试一次";

const RoutineTrial = ({
  routine,
  detail,
  resultPath,
}: {
  routine: Routine;
  detail?: boolean;
  resultPath: string | null;
}) => {
  const { actions } = useApp();
  const failed = useFailureToast();
  const [trial, setTrial] = useState<Trial>({ kind: "idle" });
  const latest = routine.runs[0];
  const run =
    trial.kind === "submitted" ? routine.runs.find(({ startedAt }) => startedAt === trial.startedAt) : undefined;
  const concurrentRuns =
    trial.kind === "multiple"
      ? routine.runs.filter(({ startedAt }) => trial.runs.some((run) => run.startedAt === startedAt))
      : [];
  const busy = trial.kind === "submitting" || latest?.status === "running";
  const feedback =
    detail && trial.kind === "idle" && latest?.status === "running" ? runText(latest) : trialText(trial, run);

  const start = async () => {
    const previous = new Set(routine.runs.map(({ startedAt }) => startedAt));
    setTrial({ kind: "submitting" });
    try {
      const updated = await actions.runRoutine(routine.id);
      const added = updated?.runs.filter(({ startedAt }) => !previous.has(startedAt)) ?? [];
      setTrial(
        added.length > 1
          ? { kind: "multiple", runs: added }
          : { kind: "submitted", startedAt: added[0]?.startedAt ?? null },
      );
    } catch (cause) {
      const reason = cause instanceof RequestFailed ? cause.reason : null;
      setTrial({ kind: "failed", message: reason === null ? TRIAL_FAILURE : `没开始试跑：${reason}` });
      failed(TRIAL_FAILURE)(cause);
    }
  };

  return (
    <>
      <button
        type="button"
        className="ghost-button"
        data-testid={detail ? "routine-run-now" : "routine-run"}
        disabled={busy}
        onClick={() => void start()}
      >
        <Play size={14} aria-hidden="true" />
        {detail ? "试跑一次" : busy ? "试跑中…" : "试跑"}
      </button>
      <div className="routine-trial-feedback" hidden={feedback === ""}>
        <span role="status" aria-live={trial.kind === "failed" ? "off" : "polite"} data-testid="routine-trial-feedback">
          {feedback}
        </span>
        {trial.kind === "multiple" ? (
          <details>
            <summary className="link-button">查看新增记录</summary>
            <RunList
              runs={concurrentRuns.length === trial.runs.length ? concurrentRuns : trial.runs}
              resultPath={resultPath}
            />
          </details>
        ) : null}
        {detail && resultPath !== null && run !== undefined && waitingForApproval(run) ? (
          <RunConversation to={resultPath} />
        ) : null}
      </div>
    </>
  );
};

const hookUrlOf = (token: string) => `${window.location.origin}/api/hooks/${token}`;

const TriggerChip = ({
  trigger,
  onChange,
  onRemove,
}: {
  trigger: TriggerInput;
  onChange: (next: TriggerInput) => void;
  onRemove: () => void;
}) => {
  const failed = useFailureToast();
  const preset = trigger.kind === "cron" ? cronPresetOf(trigger.expr) : null;
  const label = CRON_PRESETS.find((item) => item.id === preset?.id)?.label;
  return (
    <span className="trigger-chip" data-testid="trigger-chip">
      {trigger.kind === "cron" ? <Clock size={14} aria-hidden="true" /> : <Globe size={14} aria-hidden="true" />}
      {trigger.kind === "cron" ? (
        label === undefined ? (
          <code>{trigger.expr}</code>
        ) : (
          <>
            <span>{label}</span>
            {preset?.time != null ? (
              <input
                type="time"
                className="trigger-time"
                data-testid="trigger-time"
                aria-label={`${label}几点跑`}
                // 时刻是按段敲出来的，每敲一段都发一条整包 PATCH 的话，先发的后到就把时刻盖回去了。
                // 失焦再发一次，key 让存回来的那条重新给上初值。
                key={trigger.expr}
                defaultValue={preset.time}
                onBlur={(e) =>
                  e.target.value !== "" &&
                  e.target.value !== preset.time &&
                  onChange({ kind: "cron", expr: cronExprOf(preset.id, e.target.value) })
                }
              />
            ) : null}
          </>
        )
      ) : trigger.token === undefined ? (
        <span>Webhook · 存下来才发地址</span>
      ) : (
        <>
          <code data-testid="webhook-url">{hookUrlOf(trigger.token)}</code>
          <button
            type="button"
            className="icon-button"
            aria-label="复制 webhook 地址"
            data-testid="webhook-copy"
            onClick={() =>
              void navigator.clipboard
                .writeText(hookUrlOf(trigger.token ?? ""))
                .catch(failed("没复制上，选中地址手动复制"))
            }
          >
            <Copy size={12} aria-hidden="true" />
          </button>
        </>
      )}
      <button
        type="button"
        className="icon-button"
        aria-label="删掉这个触发器"
        data-testid="trigger-remove"
        onClick={onRemove}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </span>
  );
};

const RoutineFields = ({ value, onPatch }: { value: Form; onPatch: (patch: Partial<Form>) => void }) => {
  const [name, setName] = useState(value.name);
  const [instruction, setInstruction] = useState(value.instruction);
  const [adding, setAdding] = useState(false);

  // 两个字段各看各的：名称改完一失焦就存，存回来的那条要是把两个 state 一起重置，正在写的「每次运行做什么」就没了。
  useEffect(() => setName(value.name), [value.name]);
  useEffect(() => setInstruction(value.instruction), [value.instruction]);

  const appended = (trigger: TriggerInput) => {
    setAdding(false);
    onPatch({ triggers: [...value.triggers, trigger] });
  };

  return (
    <>
      <label className="field">
        <span>名称</span>
        <input
          data-testid="routine-name-input"
          value={name}
          placeholder="每日工单早报"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name !== value.name && onPatch({ name })}
        />
      </label>
      <label className="field">
        <span>每次运行做什么</span>
        <textarea
          data-testid="routine-instruction-input"
          rows={5}
          value={instruction}
          placeholder="写清楚做什么、做到什么程度、什么情况要停下来等你"
          onChange={(e) => setInstruction(e.target.value)}
          onBlur={() => instruction !== value.instruction && onPatch({ instruction })}
        />
      </label>
      <div className="field">
        <span>何时运行</span>
        <div className="trigger-box">
          {value.triggers.map((trigger, at) => (
            <TriggerChip
              key={`${trigger.kind}-${at}`}
              trigger={trigger}
              onChange={(next) => onPatch({ triggers: value.triggers.map((t, i) => (i === at ? next : t)) })}
              onRemove={() => onPatch({ triggers: value.triggers.filter((_, i) => i !== at) })}
            />
          ))}
          <button type="button" className="trigger-add" data-testid="trigger-add" onClick={() => setAdding(!adding)}>
            <Plus size={14} aria-hidden="true" />
            添加触发器
          </button>
          {adding ? (
            <div className="trigger-menu" data-testid="trigger-menu">
              {CRON_PRESETS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`trigger-preset-${item.id}`}
                  onClick={() => appended({ kind: "cron", expr: cronExprOf(item.id, DEFAULT_TIME) })}
                >
                  <Clock size={16} aria-hidden="true" />
                  <span>{item.timed ? `${item.label} ${DEFAULT_TIME}` : item.label}</span>
                </button>
              ))}
              <button type="button" data-testid="trigger-preset-webhook" onClick={() => appended({ kind: "webhook" })}>
                <Globe size={16} aria-hidden="true" />
                <span>Webhook</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
      <div className="field">
        <span>时区</span>
        <div className="row-card">
          <small>定时触发按这个时区算</small>
          <select
            data-testid="routine-timezone"
            aria-label="时区"
            value={value.timezone}
            onChange={(e) => onPatch({ timezone: TimeZone.parse(e.target.value) })}
          >
            {timeZoneOptionsOf(value.timezone).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="field">
        <span>失败时</span>
        <div className="row-card">
          <small>比如工单系统登录过期</small>
          <select
            data-testid="routine-onfailure"
            aria-label="失败时"
            value={value.onFailure}
            onChange={(e) => onPatch({ onFailure: OnFailure.parse(e.target.value) })}
          >
            <option value="stop_and_tell">停下告诉我</option>
            <option value="retry_next_time">下次再试</option>
          </select>
        </div>
      </div>
    </>
  );
};

const Crumb = ({ count, current, onBack }: { count: number; current: string; onBack: () => void }) => (
  <div className="routine-crumb">
    <button
      type="button"
      className="icon-button"
      aria-label="返回例行任务列表"
      data-testid="routine-back"
      onClick={onBack}
    >
      <ChevronLeft size={16} aria-hidden="true" />
    </button>
    <button type="button" className="link-button" onClick={onBack}>
      全部例行任务 · {count}
    </button>
    <span>/</span>
    <b>{current}</b>
  </div>
);

const RunList = ({ runs, resultPath }: { runs: RoutineRun[]; resultPath: string | null }) => {
  const now = new Date();
  return (
    <div className="field">
      <span>运行记录</span>
      {runs.length === 0 ? (
        <p className="routines-empty">还没跑过</p>
      ) : (
        <ul className="run-list">
          {runs.map((run, at) => (
            <li key={`${run.startedAt}-${at}`} className="run-row" data-testid="run-row" data-status={run.status}>
              <i className="run-dot" aria-hidden="true" />
              <span>{stampOf(run.startedAt, now)}</span>
              <small>{runText(run)}</small>
              {resultPath !== null && waitingForApproval(run) ? <RunConversation to={resultPath} /> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const Lockbox = () => (
  <div className="lockbox">
    <ShieldCheck size={16} aria-hidden="true" />
    <p>
      <b>例行不另开权限。</b>它跑的时候和平时一样过闸，发东西照样先问你。电脑关着的那次不补跑，等下一次。
    </p>
  </div>
);

const RoutineRow = ({
  routine,
  bot,
  onOpen,
  onEdit,
  onSwitch,
  resultPath,
}: {
  routine: Routine;
  bot: Bot;
  onOpen: () => void;
  onEdit: () => void;
  onSwitch: (state: SwitchTo) => void;
  resultPath: string | null;
}) => {
  const last = routine.runs[0];
  return (
    <div
      className="routine-row"
      data-testid="routine-row"
      data-routine-name={routine.name}
      data-bot-name={bot.name}
      data-state={routine.state}
    >
      <span className="when-col">
        {schedulePrefix(routine)}
        <span data-testid="routine-row-note">{describeTriggers(routine.triggers)}</span>
        {routine.triggers.some((trigger) => trigger.kind === "cron") ? (
          <small className="routine-row-timezone" data-testid="routine-row-timezone">
            {routine.timezone}
          </small>
        ) : null}
      </span>
      <div className="routine-row-body">
        <span className="routine-row-title">
          <button type="button" className="routine-open" data-testid="routine-open" onClick={onOpen}>
            <b>{routine.name}</b>
          </button>
          <RoutineStateChip state={routine.state} />
        </span>
        <span className="routine-row-meta">
          <BotAvatar shape={bot.shape} hue={bot.hue} size="xs" />
          <span data-testid="routine-bot">{bot.name}</span>
        </span>
        <span className="routine-row-meta">
          {last === undefined ? null : (
            <span data-testid="routine-last">
              {stampOf(last.startedAt, new Date())} {runText(last)}
            </span>
          )}
          <span data-testid="routine-run-count">
            {routine.runs.length === 0 ? "还没跑过" : `跑过 ${routine.runs.length} 次`}
          </span>
          {last === undefined ||
          (last.status === "running" && !waitingForApproval(last)) ||
          resultPath === null ? null : (
            <Link to={resultPath} className="link-button" data-testid="routine-result">
              {waitingForApproval(last) ? "查看会话" : "看结果"}
            </Link>
          )}
        </span>
      </div>
      <div className="routine-row-actions">
        {routine.state === "on" ? (
          <>
            <RoutineTrial routine={routine} resultPath={resultPath} />
            <button
              type="button"
              className="ghost-button"
              data-testid="routine-toggle"
              onClick={() => onSwitch("paused")}
            >
              <Pause size={14} aria-hidden="true" />
              暂停
            </button>
          </>
        ) : (
          <button
            type="button"
            className={routine.state === "auto_paused" ? "primary-button" : "ghost-button"}
            data-testid="routine-toggle"
            onClick={() => onSwitch("on")}
          >
            <Play size={14} aria-hidden="true" />
            恢复
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          data-testid="routine-edit"
          aria-label={`改「${routine.name}」`}
          onClick={onEdit}
        >
          <Pencil size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

export const RoutinesPage = () => {
  const { state, actions } = useApp();
  const failed = useFailureToast();
  const navigate = useNavigate();
  const [view, setView] = useState<View>({ kind: "list" });
  const [deleteRoutineId, setDeleteRoutineId] = useState<RoutineId | null>(null);
  const [switchFailure, setSwitchFailure] = useState<string | null>(null);

  const ready = state.status === "ready" ? state : null;
  const loaded = ready?.routines.rows[MY_ROUTINES];
  const load = ready?.loads.routines ?? "idle";

  useEffect(() => {
    if (deleteRoutineId === null) return;
    const timeout = window.setTimeout(() => setDeleteRoutineId(null), 3_000);
    return () => window.clearTimeout(timeout);
  }, [deleteRoutineId]);

  if (ready === null) return null;

  // 例行跟着 Bot 走，Bot 删了例行也删；推送先后没对上的那一小会儿，找不到 Bot 的先不显示。
  const rows = (loaded ?? []).flatMap((routine) => {
    const bot = ready.bots[routine.botId];
    return bot === undefined ? [] : [{ routine, bot }];
  });
  const botOf = new Map(rows.map(({ routine, bot }) => [routine.id, bot]));
  const sections = routineSectionsOf(
    rows.map(({ routine }) => routine),
    ready.conversations,
  );
  const stopped = rows.filter(({ routine }) => routine.state === "auto_paused").map(({ routine }) => routine);
  const assistantGroupId = assistantGroupOf(ready.conversations, ready.bots);
  const talk = (text: string) => {
    if (assistantGroupId !== null)
      navigate(pathOf({ kind: "group", groupId: assistantGroupId }), { state: prefillState(text) });
  };
  // 例行跑出来的话在它发进的那个群里：挂了项目的是项目群，不挂的是这个 Bot 的单 Bot 群。
  const resultPathOf = (routine: Routine) => {
    const groupId =
      routine.groupId ??
      ready.conversations.find((c) => c.kind === "solo" && c.botId === routine.botId)?.groupId ??
      null;
    return groupId === null ? null : pathOf({ kind: "group", groupId });
  };
  const toList = () => {
    setDeleteRoutineId(null);
    setView({ kind: "list" });
  };
  // 没有本地先改，失败时三态本来就还是旧的，只差把原因说出来。
  const switchRoutine = (routine: Routine, to: SwitchTo) => {
    setSwitchFailure(null);
    void actions
      .updateRoutine(routine.id, { state: to })
      .catch((cause: unknown) =>
        setSwitchFailure(
          `「${routine.name}」没${to === "on" ? "恢复" : "暂停"}成：${cause instanceof Error ? cause.message : "请求失败"}。再点一次试试。`,
        ),
      );
  };
  const switchExecutor = (routine: Routine, executorBotId: BotId) => {
    setSwitchFailure(null);
    void actions
      .updateRoutine(routine.id, { executorBotId })
      .catch((cause: unknown) =>
        setSwitchFailure(
          `「${routine.name}」没换成执行的 Bot：${cause instanceof Error ? cause.message : "请求失败"}。`,
        ),
      );
  };
  const switchError =
    switchFailure === null ? null : (
      <p className="routines-empty" role="alert" data-testid="routine-state-error">
        {switchFailure}
      </p>
    );

  // 正编着的这条被别的窗口删了，推送一到就查不着。退回列表，比留一个空壳编辑器强。
  const editing = view.kind === "editing" ? (rows.find((row) => row.routine.id === view.routineId) ?? null) : null;

  if (editing !== null) {
    const { routine } = editing;
    const executors = executorsOf(routine, ready.bots, ready.conversations);
    const resultPath = resultPathOf(routine);
    const schedule = schedulePrefix(routine);
    return (
      <main className="page routines-page" data-testid="routines-page">
        <div className="routines" data-testid="routine-editor">
          <Crumb count={rows.length} current={routine.name} onBack={toList} />
          {switchError}
          <div className="routine-actions">
            <button
              type="button"
              role="switch"
              aria-checked={routine.state === "on"}
              aria-label="自动运行"
              className={`switch${routine.state === "on" ? " is-on" : ""}`}
              data-testid="routine-enabled-switch"
              onClick={() => switchRoutine(routine, routine.state === "on" ? "paused" : "on")}
            />
            <b>{ROUTINE_STATE[routine.state].label}</b>
            {schedule === "" ? null : (
              <span className="routine-row-meta">
                {schedule}
                {describeTriggers(routine.triggers)}
              </span>
            )}
            <span className="routine-row-meta">
              <BotAvatar shape={editing.bot.shape} hue={editing.bot.hue} size="xs" />
              {executors.length > 1 ? (
                <select
                  data-testid="routine-executor"
                  aria-label="执行的 Bot"
                  value={routine.botId}
                  onChange={(e) => switchExecutor(routine, BotId.parse(e.target.value))}
                >
                  {executors.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </select>
              ) : (
                editing.bot.name
              )}
            </span>
            <span className="routine-actions-gap" />
            {deleteRoutineId === routine.id ? (
              <>
                <button
                  type="button"
                  className="ghost-button routine-delete-confirm"
                  data-testid="routine-delete-confirm"
                  onClick={() => {
                    setDeleteRoutineId(null);
                    void actions.deleteRoutine(routine.id).then(toList).catch(failed("没删掉，再试一次"));
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  data-testid="routine-delete-cancel"
                  onClick={() => setDeleteRoutineId(null)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ghost-button"
                data-testid="routine-delete"
                onClick={() => setDeleteRoutineId(routine.id)}
              >
                删除
              </button>
            )}
            <RoutineTrial key={routine.id} routine={routine} detail resultPath={resultPath} />
          </div>
          <RoutineFields
            value={formOf(routine)}
            onPatch={(patch) => void actions.updateRoutine(routine.id, patch).catch(failed("改动没存上，再试一次"))}
          />
          <RunList runs={routine.runs} resultPath={resultPath} />
        </div>
      </main>
    );
  }

  return (
    <main className="page routines-page" data-testid="routines-page">
      <header className="page-head">
        <div>
          <h2>例行</h2>
          <p>到点自己跑的活。走通一次的活存下来，让它定时自己跑。</p>
        </div>
        <button
          type="button"
          className="ghost-button"
          data-testid="routine-new"
          disabled={assistantGroupId === null}
          onClick={() => talk(NEW_PREFILL)}
        >
          <Plus size={14} aria-hidden="true" />
          新建例行
        </button>
      </header>
      {switchError}
      {stopped.map((routine) => (
        <div className="routine-stopped" role="status" data-testid="routine-stopped" key={routine.id}>
          <p>
            <b>「{routine.name}」连续 3 次没人看，自己停了。</b>
            还要就点恢复。不恢复它也留在这里，不再跑。
          </p>
          <button
            type="button"
            className="primary-button"
            data-testid="routine-resume"
            onClick={() => switchRoutine(routine, "on")}
          >
            恢复
          </button>
        </div>
      ))}
      <div data-testid="routine-list">
        {loaded === undefined && load === "failed" ? (
          <p className="routines-empty" role="alert" data-testid="routines-failed">
            例行没拉下来。{" "}
            <button
              type="button"
              className="ghost-button"
              data-testid="routines-retry"
              onClick={() => void actions.loadRoutines()}
            >
              重试
            </button>
          </p>
        ) : null}
        {loaded === undefined && load !== "failed" ? <p className="routines-empty">在拉例行任务…</p> : null}
        {loaded !== undefined && rows.length === 0 ? (
          <p className="routines-empty">还没有例行任务。走通一次的活可以存下来，让它定时自己跑。</p>
        ) : null}
        {sections.map((section) => (
          <section className="blk" data-testid="routine-section" data-section-title={section.title} key={section.key}>
            <div className="blk-h">
              <h3>{section.title}</h3>
              <span>{section.note}</span>
            </div>
            {section.routines.map((routine) => {
              const bot = botOf.get(routine.id);
              return bot === undefined ? null : (
                <RoutineRow
                  key={routine.id}
                  routine={routine}
                  bot={bot}
                  onOpen={() => setView({ kind: "editing", routineId: routine.id })}
                  onEdit={() => talk(editPrefill(routine.name))}
                  onSwitch={(to) => switchRoutine(routine, to)}
                  resultPath={resultPathOf(routine)}
                />
              );
            })}
          </section>
        ))}
      </div>
      <Lockbox />
    </main>
  );
};
