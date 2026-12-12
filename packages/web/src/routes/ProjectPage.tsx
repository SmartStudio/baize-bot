import { useRef, useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronDown,
  ExternalLink,
  History,
  NotebookText,
  MessagesSquare,
  SendHorizontal,
  UserPlus,
  Users,
} from "lucide-react";
import {
  UNREAD_METRIC,
  isSchedulableDraftStatus,
  type Bot,
  type BotId,
  type CalendarDraftsQuery,
  type CalendarDraftsResponse,
  type Draft,
  type DraftId,
  type GroupId,
  type Message,
  type ProjectResponse,
  type ProjectTurn,
  type RescheduleDraftRequest,
} from "@baize/shared";
import { ArchiveGroup } from "../components/ArchiveGroup.js";
import { BotAvatar } from "../components/BotAvatar.js";
import { ContentCalendar } from "../components/calendar/ContentCalendar.js";
import { PLATFORM, draftText, timeText } from "../components/messages/content.js";
import { Markdown } from "../components/messages/markdown.js";
import { RoutineStateChip } from "../components/routines/RoutineStateChip.js";
import { previewOf } from "../components/messages/preview.js";
import type { BotLookup } from "../components/messages/MessageView.js";
import type { Conversation } from "../state/types.js";
import { byCreatedAt } from "../state/order.js";
import { getDraftVersion, setDraft, useComposerDraft } from "../state/composer-drafts.js";
import { ComposerTextarea } from "../components/ComposerTextarea.js";
import { dueTextOf } from "../components/TaskCard.js";
import {
  goalBarValue,
  goalProgressOf,
  goalText,
  UNREAD_TEXT,
  metricNameOf,
  numberText,
  weekDeltaOf,
  weekDeltaText,
  type Project,
} from "../state/project.js";
import { TodayPending, type Cards, type PendingProps } from "./TodayPage.js";

type Team = Extract<Conversation, { kind: "team" }>;

const ADJUST_TEAM_DRAFT = "想调整队伍：";

// 进度条后面跟的本周变化，原型里是一句「本周 +N」。勾掉的项和发出的条数各一句，是零就不说。
export const weekChangesOf = (week: Pick<ProjectResponse, "weekChecked" | "weekPublished">): string[] => [
  ...(week.weekChecked > 0 ? [`本周勾掉 ${week.weekChecked} 项`] : []),
  ...(week.weekPublished > 0 ? [`本周发出 ${week.weekPublished} 条`] : []),
];

// 一轮是你说的一句话，连同它之后、你下一句之前群里的其他消息，cost 不算。最近一轮以服务端给的为准，它不受群历史窗口限制。
// 本地群历史跟着推送走，比服务端那份新：同 id 的换成本地这份（流式正文在长），服务端没有的新消息接在后面，
// 拉取之后你又说了话，最近一轮就从本地这句起，更早的轮数跟着加。服务端没见过的消息只收时间严格晚于那句的，
// 同一毫秒的先后本地判不了，留给下一次重拉按落库顺序定。
export const latestTurnOf = (
  server: ProjectTurn | null,
  olderTurns: number,
  local: readonly Message[],
): { turn: Message[]; older: number } => {
  const at = (message: Message) => Date.parse(message.createdAt);
  const fresh = new Map(local.map((message) => [message.id, message]));
  const known =
    server === null ? [] : [server.said, ...server.replies].map((message) => fresh.get(message.id) ?? message);
  const knownIds = new Set(known.map((message) => message.id));
  const extra = local.filter((message) => !knownIds.has(message.id) && message.body.kind !== "cost");
  const since = server === null ? -Infinity : at(server.said);
  const newer = extra.filter((message) => message.body.kind === "user" && at(message) > since).toSorted(byCreatedAt);
  const said = newer.at(-1) ?? known[0];
  if (said === undefined) return { turn: [], older: olderTurns };
  const from = at(said);
  const replies = [...known.slice(1), ...extra]
    .filter(
      (message) =>
        message.body.kind !== "user" && (knownIds.has(message.id) ? at(message) >= from : at(message) > from),
    )
    .toSorted(byCreatedAt);
  return {
    turn: [said, ...replies],
    older: newer.length === 0 ? olderTurns : olderTurns + (server === null ? 0 : 1) + newer.length - 1,
  };
};

// 一块一条消息的流式形态下，同一个 Bot 连着说的几条只在第一条上露头像和名字。中间隔了别人或别的消息就重新露。
const continuesBot = (message: Message, before: Message | undefined): boolean =>
  message.body.kind === "bot" && before?.body.kind === "bot" && before.body.botId === message.body.botId;

const TurnMessage = ({
  message,
  before,
  lookup,
}: {
  message: Message;
  before: Message | undefined;
  lookup: BotLookup;
}) => {
  const body = message.body;
  if (body.kind === "user") return <p className="bubble bubble-user project-turn-me">{body.text}</p>;
  if (body.kind === "bot") {
    const bot = lookup(body.botId);
    return (
      <div className="project-turn-bot">
        {continuesBot(message, before) ? null : (
          <span className="project-turn-who" data-testid="project-turn-who">
            <BotAvatar shape={bot.shape} hue={bot.hue} size="xs" />
            {bot.name}
          </span>
        )}
        <Markdown text={body.text} />
      </div>
    );
  }
  return <small className="project-turn-note">{previewOf(body)}</small>;
};

const Block = ({
  title,
  id,
  aside,
  children,
}: {
  title: string;
  id: "pending" | "plan" | "next" | "achievements";
  aside?: React.ReactNode;
  children: React.ReactNode;
}) => (
  <section className={`project-block project-block-${id}`} data-testid={`project-${id}`}>
    <header className="project-block-head">
      <h3>{title}</h3>
      {aside}
    </header>
    {children}
  </section>
);

function collectProjectDrafts(data: ProjectResponse, groupId: GroupId, liveDrafts: Record<DraftId, Draft>): Draft[] {
  const seen = new Set<DraftId>();
  const collected: Draft[] = [];
  const push = (draft: Draft) => {
    if (seen.has(draft.id)) return;
    seen.add(draft.id);
    collected.push(liveDrafts[draft.id] ?? draft);
  };
  for (const draft of data.plan?.drafts ?? []) push(draft);
  for (const item of data.pending) {
    if (item.kind === "plan") {
      for (const draft of item.drafts) push(draft);
    } else if (item.kind === "draft") {
      push(item.draft);
    }
  }
  if (data.next?.kind === "draft") push(data.next.draft);
  for (const draft of Object.values(liveDrafts)) {
    if (draft.groupId === groupId && isSchedulableDraftStatus(draft.status) && draft.scheduledAt !== null) {
      push(draft);
    }
  }
  return collected;
}

type Props = {
  project: Project;
  conversation: Team;
  bots: Record<BotId, Bot>;
  messages: readonly Message[];
  lookup: BotLookup;
  cards: Cards;
  onSend: (groupId: GroupId, text: string) => Promise<void>;
  onDecide: PendingProps["onDecide"];
  onRescheduleDraft: (draftId: DraftId, request: RescheduleDraftRequest) => Promise<void>;
  onLoadCalendarDrafts: (
    query: CalendarDraftsQuery,
    signal: AbortSignal,
  ) => Promise<CalendarDraftsResponse | undefined>;
  calendarRefreshKey: number;
  onOpenGroup: (groupId: GroupId) => void;
  onArchive: (groupId: GroupId) => Promise<unknown>;
  onOpenAccounts: () => void;
};

export const ProjectPage = ({
  project,
  conversation,
  bots,
  messages,
  lookup,
  cards,
  onSend,
  onDecide,
  onRescheduleDraft,
  onLoadCalendarDrafts,
  calendarRefreshKey,
  onOpenGroup,
  onArchive,
  onOpenAccounts,
}: Props) => {
  const { status, data, error, refresh } = project;
  const [scheduleView, setScheduleView] = useState<"list" | "calendar">("list");
  const task = conversation.task;
  const groupId = conversation.groupId;
  const draft = useComposerDraft(groupId);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const members = conversation.botIds.flatMap((botId) => {
    const bot = bots[botId];
    return bot === undefined ? [] : [bot];
  });

  if (status === "loading") {
    return (
      <main className="today-page today-loading" data-testid="project-page">
        正在整理这个项目
      </main>
    );
  }
  if (status === "failed" || data === null) {
    return (
      <main className="today-page today-loading" data-testid="project-page">
        <p>{error}</p>
        <button type="button" className="ghost-button" onClick={() => void refresh()}>
          重试
        </button>
      </main>
    );
  }

  const done = task.checklist.filter((item) => item.done).length;
  const now = new Date();
  const goal = goalProgressOf(task.goal, task.metric, now);
  const goalWeek = goal?.kind === "read" ? weekDeltaText(goal.weekDelta) : null;
  const { turn, older } = latestTurnOf(data.latestTurn, data.olderTurns, messages);
  const working = data.working[0];
  const starting =
    turn.length === 0 && working === undefined && data.pending.length === 0 && data.achievements.length === 0;
  const firstStep = starting ? task.checklist.find((item) => !item.done)?.text : undefined;
  const prepareDraft = (text: string) => {
    if (draft.trim() === "") setDraft(groupId, text);
    input.current?.focus();
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (sending || text.length === 0) return;
    const sentVersion = getDraftVersion(groupId);
    setSending(true);
    setSendError(null);
    void onSend(groupId, text)
      .then(() => {
        if (getDraftVersion(groupId) === sentVersion) setDraft(groupId, "");
      })
      .catch(() => setSendError("没发出去，请重试"))
      .finally(() => setSending(false));
  };

  return (
    <main className="today-page" data-testid="project-page">
      <div className={`today-content${starting ? " project-quiet" : ""}`}>
        <header className="project-head">
          <div className="project-head-main">
            <h1>{task.title}</h1>
            {task.summary === "" ? null : <p className="project-goal">{task.summary}</p>}
            {task.cadence === "" ? null : (
              <p className="project-cadence" data-testid="project-cadence">
                节奏：{task.cadence}
              </p>
            )}
            <div className="project-progress" data-testid="project-progress">
              {goal === null ? (
                <span>
                  <b>{done}</b> / {task.checklist.length} 项
                </span>
              ) : (
                <>
                  {goal.kind === "unread" ? (
                    <span>
                      <b>{UNREAD_TEXT}</b> · 目标 {numberText(goal.target)} {goal.unit}
                    </span>
                  ) : (
                    <span>
                      <b>{numberText(goal.current)}</b> / {numberText(goal.target)} {goal.unit}
                    </span>
                  )}
                  {goalWeek === null ? null : (
                    <span className="project-up" data-testid="project-goal-week">
                      {goalWeek}
                    </span>
                  )}
                  {task.goal === null || task.goal.dueAt === null ? null : (
                    <span>截止 {dueTextOf(task.goal.dueAt)}</span>
                  )}
                </>
              )}
              {weekChangesOf(data).map((text) => (
                <span key={text} className="project-up" data-testid="project-week">
                  {text}
                </span>
              ))}
              {goal?.kind === "read" ? (
                <span className="project-goal-bar today-progress">
                  <progress value={goalBarValue(goal)} max={goal.target} aria-label={goalText(goal)} />
                </span>
              ) : null}
            </div>
            {task.metricSources.length === 0 ? null : (
              <ul className="project-metrics" data-testid="project-metrics">
                {task.metricSources.map((source, index) => {
                  const reading = task.metrics[index];
                  const metric = reading?.metric ?? UNREAD_METRIC;
                  const week = metric.kind === "read" ? weekDeltaText(weekDeltaOf(metric, now)) : null;
                  return (
                    <li key={reading?.key ?? index} data-testid="project-metric">
                      <span className="project-metric-name">
                        {metricNameOf(source)}
                        {reading !== undefined && reading.key === task.goal?.metric ? (
                          <span className="project-metric-goal">目标</span>
                        ) : null}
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
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="project-actions">
            <button
              type="button"
              className="primary-button project-open-group"
              data-testid="project-open-group"
              onClick={() => onOpenGroup(groupId)}
            >
              <MessagesSquare size={16} aria-hidden="true" />
              进项目群
            </button>
            <ArchiveGroup groupId={groupId} handInPlay={false} onArchive={onArchive} more />
          </div>
        </header>
        {error === null ? null : (
          <p className="today-refresh-error" role="status">
            {error}
          </p>
        )}
        {starting && members.length > 0 ? (
          <div className="project-team-preview" data-testid="project-team-preview">
            <b>项目队员</b>
            {members.map((bot) => (
              <span key={bot.id}>
                <BotAvatar shape={bot.shape} hue={bot.hue} size="xs" />
                {bot.name}
              </span>
            ))}
          </div>
        ) : null}
        {firstStep === undefined ? null : (
          <div className="project-first-step" data-testid="project-first-step">
            <div>
              <strong>第一步</strong>
              <p>{firstStep}</p>
            </div>
            <button type="button" className="ghost-button" onClick={() => prepareDraft(firstStep)}>
              用这条指令
            </button>
          </div>
        )}
        <form className="today-composer project-composer" onSubmit={submit}>
          <ComposerTextarea
            inputRef={input}
            data-testid="project-composer-input"
            value={draft}
            aria-label="对这个项目说一句"
            placeholder="对这个项目说一句，比如「这周多发两条小红书」"
            onChange={(event) => setDraft(groupId, event.target.value)}
          />
          <button
            type="submit"
            className="send-button"
            data-testid="project-composer-send"
            aria-label="发到项目群"
            disabled={sending || draft.trim().length === 0}
          >
            <SendHorizontal size={16} aria-hidden="true" />
          </button>
        </form>
        {sendError === null ? null : (
          <p className="today-form-error" role="alert">
            {sendError}
          </p>
        )}
        {starting ? null : (
          <div className="project-thread" data-testid="project-thread">
            <div className="project-latest" data-testid="project-latest-turn">
              {turn.length === 0 ? (
                <p className="today-empty">你还没在这个项目里说过话，在上面说一句就是第一轮</p>
              ) : (
                turn.map((message, at) => (
                  <TurnMessage message={message} before={turn[at - 1]} lookup={lookup} key={message.id} />
                ))
              )}
            </div>
            <button
              type="button"
              className="project-older"
              data-testid="project-older"
              onClick={() => onOpenGroup(groupId)}
            >
              <History size={14} aria-hidden="true" />
              {older > 0 ? `更早 ${older} 轮 · 完整对话在项目群里` : "完整对话在项目群里"}
            </button>
          </div>
        )}
        <Block
          title="等你"
          id="pending"
          aside={
            working === undefined ? null : (
              <span className="project-working" data-testid="project-working">
                {working.botId === null ? "" : `${lookup(working.botId).name}在做：`}
                {working.title}
                {data.working.length > 1 ? ` 等 ${data.working.length} 件` : ""}
                ，写好会变成草稿卡放在这里
              </span>
            )
          }
        >
          <TodayPending
            data={data.pending}
            cards={cards}
            onOpenGroup={onOpenGroup}
            onDecide={async (id, decision) => {
              await onDecide(id, decision);
              await refresh();
            }}
          />
          {starting ? <p className="project-empty-activity">还没有待处理事项或成果</p> : null}
        </Block>
        {(() => {
          const projectDrafts = collectProjectDrafts(data, groupId, cards.content.drafts);
          const viewToggle = (
            <div className="schedule-view-toggle" role="group" aria-label="排期视图">
              <button
                type="button"
                className="calendar-seg-btn"
                data-testid="schedule-view-list"
                aria-pressed={scheduleView === "list"}
                onClick={() => setScheduleView("list")}
              >
                列表
              </button>
              <button
                type="button"
                className="calendar-seg-btn"
                data-testid="schedule-view-calendar"
                aria-pressed={scheduleView === "calendar"}
                onClick={() => setScheduleView("calendar")}
              >
                日历
              </button>
            </div>
          );
          if (data.plan !== null) {
            return (
              <Block
                title="本周计划"
                id="plan"
                aside={
                  <div className="project-block-actions">
                    <span className="project-block-count">
                      {data.plan.drafts.filter((item) => item.status === "published").length} /{" "}
                      {data.plan.drafts.length} 条已发布
                    </span>
                    {viewToggle}
                  </div>
                }
              >
                {scheduleView === "calendar" ? (
                  <ContentCalendar
                    drafts={projectDrafts}
                    liveDrafts={cards.content.drafts}
                    rescheduling={cards.content.rescheduling}
                    onReschedule={onRescheduleDraft}
                    onLoadRange={onLoadCalendarDrafts}
                    groupId={groupId}
                    refreshKey={calendarRefreshKey}
                    onOpenGroup={onOpenGroup}
                  />
                ) : (
                  <div className="today-list">
                    {data.plan.drafts.map((item) => (
                      <article className="today-row today-scheduled" key={item.id}>
                        <CalendarClock size={18} aria-hidden="true" />
                        <span className="today-row-main">
                          <span className="today-kicker">
                            {PLATFORM[item.platform]}
                            {item.scheduledAt === null ? "" : ` · ${timeText(item.scheduledAt)}`}
                          </span>
                          <strong>{draftText(item)}</strong>
                        </span>
                        {item.status === "published" ? <Check size={16} aria-hidden="true" /> : null}
                      </article>
                    ))}
                  </div>
                )}
              </Block>
            );
          }
          if (data.next !== null || projectDrafts.some((item) => item.scheduledAt !== null)) {
            return (
              <Block title="下一步" id="next" aside={viewToggle}>
                {scheduleView === "calendar" ? (
                  <ContentCalendar
                    drafts={projectDrafts}
                    liveDrafts={cards.content.drafts}
                    rescheduling={cards.content.rescheduling}
                    onReschedule={onRescheduleDraft}
                    onLoadRange={onLoadCalendarDrafts}
                    groupId={groupId}
                    refreshKey={calendarRefreshKey}
                    onOpenGroup={onOpenGroup}
                  />
                ) : data.next === null ? (
                  <p className="today-empty" data-testid="today-empty">
                    还没有排期
                  </p>
                ) : (
                  <div className="today-list">
                    <article className="today-row today-scheduled">
                      <CalendarClock size={18} aria-hidden="true" />
                      <span className="today-row-main">
                        <span className="today-kicker">
                          {data.next.kind === "draft" ? PLATFORM[data.next.draft.platform] : "例行"}
                        </span>
                        <strong>{data.next.kind === "draft" ? draftText(data.next.draft) : data.next.title}</strong>
                        <small>{timeText(data.next.at)}</small>
                      </span>
                    </article>
                  </div>
                )}
              </Block>
            );
          }
          return null;
        })()}
        <Block title="成果" id="achievements">
          {data.achievements.length === 0 ? (
            <p className="today-empty">还没有发出去的成果</p>
          ) : (
            <div className="today-list">
              {data.achievements.map((item) =>
                item.kind === "review" ? (
                  <details className="project-review" data-testid="project-review" key={item.id}>
                    <summary className="today-row today-result">
                      <NotebookText size={18} aria-hidden="true" />
                      <span className="today-row-main">
                        <span className="today-kicker">周复盘</span>
                        <strong>{item.title}</strong>
                        <small>{timeText(item.at)}</small>
                      </span>
                      <ChevronDown size={16} aria-hidden="true" />
                    </summary>
                    <div className="project-review-body" data-testid="project-review-body">
                      <Markdown text={item.body} />
                    </div>
                  </details>
                ) : (
                  <a
                    className="today-row today-result"
                    data-testid="project-achievement"
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    key={item.id}
                  >
                    <Check size={18} aria-hidden="true" />
                    <span className="today-row-main">
                      <span className="today-kicker">{PLATFORM[item.platform]} · 已发布</span>
                      <strong>{item.title}</strong>
                      <small>{timeText(item.at)}</small>
                    </span>
                    <ExternalLink size={16} aria-hidden="true" />
                  </a>
                ),
              )}
            </div>
          )}
        </Block>
        <details className="project-fold" data-testid="project-fold">
          <summary>
            <Users size={16} aria-hidden="true" />
            队伍 {members.length} · 例行 {data.routines.length}
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="today-list">
            {members.map((bot) => (
              <article className="today-row" key={bot.id}>
                <BotAvatar shape={bot.shape} hue={bot.hue} size="sm" />
                <span className="today-row-main">
                  <strong>{bot.name}</strong>
                  <small>{bot.tags.length === 0 ? "队员" : bot.tags.join("、")}</small>
                </span>
              </article>
            ))}
            {data.routines.map((routine) => (
              <article className="today-row" key={routine.routineId}>
                <History size={18} aria-hidden="true" />
                <span className="today-row-main">
                  <span className="today-kicker">例行 · {lookup(routine.botId).name}</span>
                  <strong>{routine.name}</strong>
                  <small>
                    <RoutineStateChip state={routine.state} />
                    {routine.state !== "on"
                      ? null
                      : routine.nextAt === null
                        ? " 没有排下次"
                        : ` 下次 ${timeText(routine.nextAt)}`}
                  </small>
                </span>
              </article>
            ))}
          </div>
          <button
            type="button"
            className="ghost-button project-adjust-team"
            data-testid="project-adjust-team"
            onClick={() => prepareDraft(ADJUST_TEAM_DRAFT)}
          >
            <UserPlus size={14} aria-hidden="true" />
            调整队伍
          </button>
        </details>
      </div>
    </main>
  );
};
