import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ArrowRight,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  SendHorizontal,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import type {
  AccountId,
  ApprovalId,
  CalendarDraftsQuery,
  DecideApprovalRequest,
  Draft,
  DraftId,
  GroupId,
  MessageBody,
  MessageId,
  RescheduleDraftRequest,
  TodayAssistantLine,
  TodayResponse,
} from "@baize/shared";
import { ContentCalendar } from "../components/calendar/ContentCalendar.js";
import { PLATFORM, accountText, draftText, timeText } from "../components/messages/content.js";
import { DraftCard, PlanCard, type ContentActions } from "../components/messages/DraftCards.js";
import type { BotLookup } from "../components/messages/MessageView.js";
import { GroupsStale, TeamOfferCard, useOfferProject } from "../components/messages/TeamOfferCard.js";
import { ToolViewContent } from "../components/messages/ToolViewContent.js";
import type { CalendarRangeResult, ContentBook } from "../state/types.js";
import { entryKey, rememberLoginCards, withLoginCards } from "../state/accounts.js";
import { goalBarValue, goalProgressOf, goalText } from "../state/project.js";
import type { Today } from "../state/today.js";
import { LoginCard } from "../components/LoginCard.js";
import { SCOPE_TEXT, targetText } from "../components/grantText.js";
import { RoutineOfferCard } from "../components/messages/RoutineOfferCard.js";
import { noticeSectionOf } from "../state/notify.js";

const ASSISTANT_GREETING = "想让我帮你做成什么事？说一句就行";

const greeting = (name: string): string => {
  const hour = new Date().getHours();
  const time = hour < 6 ? "夜深了" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";
  return `${name}，${time}`;
};

// 首页主窗口的计划行和草稿行就地展开成群里那同一张卡。菜单栏太窄，不给这一份，行就只是一行字。
export type Cards = { content: ContentBook; actions: ContentActions; lookup: BotLookup };

type PendingApproval = Extract<TodayResponse["pending"][number], { kind: "approval" }>;
type ApprovalReceipt = { item: PendingApproval; before: ReadonlySet<string> };

export type PendingProps = {
  data: TodayResponse["pending"];
  compact?: boolean;
  reviewPlans?: boolean;
  receipt?: ApprovalReceipt | null;
  cards?: Cards;
  onDecide: (approvalId: ApprovalId, request: DecideApprovalRequest) => Promise<void>;
  onOpenGroup?: (groupId: GroupId) => void;
  onOpenAccounts?: () => void;
};

const ApprovalRow = ({
  item,
  onDecide,
  onOpenGroup,
  accounts,
  approved,
}: {
  item: PendingApproval;
  onDecide: PendingProps["onDecide"];
  onOpenGroup: PendingProps["onOpenGroup"];
  accounts: ContentBook["accounts"] | undefined;
  approved: boolean;
}) => {
  const { view, target, action, deadlineAt, groupId } = item.approval;
  const mcp = view.kind === "mcp" ? view : null;
  const subject = mcp?.params.find(({ key }) => key === "subject" || key === "主题")?.value;
  const title =
    typeof subject === "string" && subject.trim() !== ""
      ? action === "message_person"
        ? `发送 ${subject}`
        : subject
      : null;
  const parameters = mcp?.params.flatMap(({ key, value }) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value).map(([label, entry]) => ({ id: `${key}.${label}`, label, value: entry }))
      : [{ id: key, label: key, value }],
  );
  const account = target?.kind === "account" ? accounts?.[target.accountId] : undefined;
  const targetLabel =
    target === null
      ? null
      : account === undefined
        ? targetText(target)
        : `${PLATFORM[account.platform]} · ${accountText(account)}`;
  const [deciding, setDeciding] = useState<DecideApprovalRequest["decision"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = async (request: DecideApprovalRequest) => {
    if (deciding !== null) return;
    setDeciding(request.decision);
    setError(null);
    try {
      await onDecide(item.approval.id, request);
    } catch {
      setError("没能提交结论，请重试");
    } finally {
      setDeciding(null);
    }
  };

  return (
    <article className="today-row today-confirm today-approval" data-testid="today-row" data-kind={item.kind}>
      <div className="today-row-main">
        <span className="today-kicker" role={approved ? "status" : undefined}>
          {approved ? "已批准 · 执行结果待核对" : "需要你点头"}
        </span>
        <strong>{title ?? <ToolViewContent view={view} approval />}</strong>
        {deadlineAt === null || approved ? null : <small>截止 {timeText(deadlineAt)}</small>}
        {mcp !== null || targetLabel !== null ? (
          <details className="today-approval-details" key={approved ? "receipt" : "pending"}>
            <summary>查看审批内容</summary>
            <dl>
              {targetLabel === null ? null : (
                <div>
                  <dt>授权目标</dt>
                  <dd>{targetLabel}</dd>
                </div>
              )}
              {mcp === null ? null : (
                <div>
                  <dt>操作</dt>
                  <dd>{mcp.server ? `${mcp.server} · ${mcp.tool}` : mcp.tool}</dd>
                </div>
              )}
              {parameters?.map(({ id, label, value }) => (
                <div key={id}>
                  <dt>{label}</dt>
                  <dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                </div>
              ))}
              <div>
                <dt>授权范围</dt>
                <dd>{SCOPE_TEXT.once}</dd>
              </div>
            </dl>
          </details>
        ) : null}
        {onOpenGroup === undefined ? null : (
          <button type="button" className="today-open-group" onClick={() => onOpenGroup(groupId)}>
            {approved ? "查看执行进度" : "查看原任务"} <ArrowRight size={14} aria-hidden="true" />
          </button>
        )}
        {error === null ? null : (
          <small className="today-inline-error" role="alert">
            {error}
          </small>
        )}
      </div>
      {approved ? null : (
        <span className="today-row-actions">
          <button
            type="button"
            className="ghost-button today-row-action"
            disabled={deciding !== null}
            onClick={() => void decide({ decision: "rejected" })}
          >
            {deciding === "rejected" ? "拒绝中" : "拒绝"}
          </button>
          <button
            type="button"
            className="primary-button today-row-action"
            data-testid="approval-scope-once"
            disabled={deciding !== null}
            onClick={() => void decide({ decision: "approved", scope: "once" })}
          >
            {deciding === "approved" ? "批准中" : "批准"}
            <small>{SCOPE_TEXT.once}</small>
          </button>
        </span>
      )}
    </article>
  );
};

// 有卡片就就地展开；没有卡片时，主窗口里点了进群，菜单栏里只是一行字。
const PendingRow = ({
  kind,
  summary,
  groupId,
  cards,
  onOpenGroup,
  children,
}: {
  kind: "plan" | "draft" | "team_offer";
  summary: React.ReactNode;
  groupId: GroupId;
  cards: Cards | undefined;
  onOpenGroup: ((groupId: GroupId) => void) | undefined;
  children: React.ReactNode;
}) => {
  const [open, setOpen] = useState(false);
  if (cards !== undefined) {
    return (
      <article
        className={`today-row today-confirm today-expandable${open ? " is-open" : ""}`}
        data-testid="today-row"
        data-kind={kind}
      >
        <button
          type="button"
          className="today-expand"
          data-testid="today-expand"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {summary}
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
        </button>
        {open ? (
          <div className="today-expanded">
            {children}
            {onOpenGroup === undefined ? null : (
              <button
                type="button"
                className="today-open-group"
                data-testid="today-open-group"
                onClick={() => onOpenGroup(groupId)}
              >
                去群里看 <ArrowRight size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        ) : null}
      </article>
    );
  }
  return onOpenGroup === undefined ? (
    <article className="today-row today-confirm" data-testid="today-row" data-kind={kind}>
      {summary}
    </article>
  ) : (
    <button
      type="button"
      className="today-row today-confirm"
      data-testid="today-row"
      data-kind={kind}
      onClick={() => onOpenGroup(groupId)}
    >
      {summary}
      <ArrowRight size={16} aria-hidden="true" />
    </button>
  );
};

const TeamOfferRow = ({
  body,
  messageId,
  cards,
  onOpenGroup,
}: {
  body: Extract<MessageBody, { kind: "team_offer" }>;
  messageId: MessageId;
  cards: Cards | undefined;
  onOpenGroup: PendingProps["onOpenGroup"];
}) => {
  const project = useOfferProject(body.groupId);
  const summary = (
    <span className="today-row-main">
      <span className="today-kicker">拉人建队</span>
      <strong>{project}</strong>
      <small>
        {body.status === "deferred" ? "先放着的 · " : ""}
        {body.members.length} 个人选等你确认
      </small>
    </span>
  );
  return (
    <PendingRow kind="team_offer" summary={summary} groupId={body.groupId} cards={cards} onOpenGroup={onOpenGroup}>
      {cards === undefined ? null : <TeamOfferCard body={body} messageId={messageId} />}
    </PendingRow>
  );
};

export const TodayPending = ({
  data,
  compact = false,
  reviewPlans = false,
  receipt = null,
  cards,
  onDecide,
  onOpenGroup,
  onOpenAccounts,
}: PendingProps) => {
  // 上过屏的登录卡记下来，连同它前面排着哪些条目。登上后服务端那行没了，下一次渲染靠它把回执留在原位。
  // 提交后再记，渲染本身不改它。
  const [watched] = useState(() => new Map<AccountId, ReadonlySet<string>>());
  let pending = data;
  if (receipt !== null && !data.some((item) => entryKey(item) === entryKey(receipt.item))) {
    const position = data.findLastIndex((item) => receipt.before.has(entryKey(item))) + 1;
    pending = data.toSpliced(position, 0, receipt.item);
  }
  const entries = cards === undefined ? pending : withLoginCards(pending, cards.content, watched);
  useEffect(() => rememberLoginCards(entries, watched));
  // 确认了建队卡、卡从这里走了，名单却没补上：提示放在卡原来的位置。菜单栏不展开卡，不提示。
  const stale = cards === undefined ? null : <GroupsStale />;
  if (entries.length === 0) {
    return (
      <>
        {stale}
        <p className="today-empty" data-testid="today-empty">
          没有要你处理的事
        </p>
      </>
    );
  }
  return (
    <div className={`today-list${compact ? " is-compact" : ""}`}>
      {stale}
      {entries.map((item) => {
        switch (item.kind) {
          case "login":
            return cards === undefined ? null : (
              <LoginCard
                key={`login-${item.account.id}`}
                account={item.account}
                computer={cards.content.computers[item.account.computerId]}
                flow={cards.content.logins[item.account.id]}
                onLogin={cards.actions.loginAccount}
              />
            );
          case "approval":
            return (
              <ApprovalRow
                item={item}
                onDecide={onDecide}
                onOpenGroup={onOpenGroup}
                accounts={cards?.content.accounts}
                approved={item.approval.id === receipt?.item.approval.id}
                key={item.approval.id}
              />
            );
          case "plan": {
            const summary = (
              <span className="today-row-main">
                <span className="today-kicker">内容计划</span>
                <strong>{item.plan.title}</strong>
                <small>{item.drafts.length} 条草稿等你确认</small>
              </span>
            );
            return (
              <PendingRow
                kind={item.kind}
                summary={summary}
                groupId={item.plan.groupId}
                cards={cards}
                onOpenGroup={onOpenGroup}
                key={item.plan.id}
              >
                {cards === undefined ? null : (
                  <PlanCard
                    planId={item.plan.id}
                    review={reviewPlans}
                    botName={item.plan.botId === null ? null : cards.lookup(item.plan.botId).name}
                    content={cards.content}
                    actions={cards.actions}
                  />
                )}
              </PendingRow>
            );
          }
          case "draft": {
            const summary = (
              <span className="today-row-main">
                <span className="today-kicker">
                  {PLATFORM[item.draft.platform]} {item.draft.content.kind === "reply" ? "回复" : "草稿"}
                </span>
                <strong>{draftText(item.draft)}</strong>
                <small>
                  {item.draft.content.kind === "reply" ? item.draft.content.replyTo.quote : item.draft.content.text}
                </small>
              </span>
            );
            return (
              <PendingRow
                kind={item.kind}
                summary={summary}
                groupId={item.draft.groupId}
                cards={cards}
                onOpenGroup={onOpenGroup}
                key={item.draft.id}
              >
                {cards === undefined ? null : (
                  <DraftCard
                    draftId={item.draft.id}
                    botName={item.draft.botId === null ? null : cards.lookup(item.draft.botId).name}
                    content={cards.content}
                    actions={cards.actions}
                  />
                )}
              </PendingRow>
            );
          }
          case "account": {
            const content = (
              <>
                <TriangleAlert size={18} aria-hidden="true" />
                <span className="today-row-main">
                  <span className="today-kicker">{item.account.login === "none" ? "还没登录" : "登录过期"}</span>
                  <strong>
                    {PLATFORM[item.account.platform]} · {item.account.handle ?? "账号未命名"}
                  </strong>
                  <small>{item.account.login === "none" ? "在账号所在电脑登录" : "在账号所在电脑重新登录"}</small>
                </span>
                {onOpenAccounts === undefined ? null : <ArrowRight size={16} aria-hidden="true" />}
              </>
            );
            return onOpenAccounts === undefined ? (
              <article
                className="today-row today-alert"
                data-testid="today-row"
                data-kind={item.kind}
                key={item.account.id}
              >
                {content}
              </article>
            ) : (
              <button
                type="button"
                className="today-row today-alert"
                data-testid="today-row"
                data-kind={item.kind}
                key={item.account.id}
                onClick={onOpenAccounts}
              >
                {content}
              </button>
            );
          }
          case "team_offer": {
            const body = item.message.body;
            return body.kind === "team_offer" ? (
              <TeamOfferRow
                body={body}
                messageId={item.message.id}
                cards={cards}
                onOpenGroup={onOpenGroup}
                key={item.message.id}
              />
            ) : null;
          }
          case "routine_offer":
            return (
              <article
                className="today-row today-confirm"
                data-testid="today-row"
                data-kind={item.kind}
                key={item.message.id}
              >
                <RoutineOfferCard message={item.message} />
              </article>
            );
          default: {
            const unreachable: never = item;
            return unreachable;
          }
        }
      })}
    </div>
  );
};

const TodaySection = ({
  title,
  id,
  count,
  view,
  aside,
  children,
}: {
  title: string;
  id: "pending" | "done" | "running" | "next";
  count: number;
  view?: "list" | "calendar";
  aside?: React.ReactNode;
  children: React.ReactNode;
}) => (
  <section className="today-section" id={`today-${id}`} data-testid={`today-${id}`} data-view={view}>
    <header className="today-section-head">
      <h2>{title}</h2>
      {count > 0 ? (
        <span className={id === "pending" ? "is-pending" : undefined} data-testid="today-section-count">
          {count}
        </span>
      ) : null}
      {aside}
    </header>
    {children}
  </section>
);

const AssistantLatest = ({ line, onOpen }: { line: TodayAssistantLine; onOpen: (() => void) | null }) => (
  <div className="today-assistant" data-testid="today-assistant-latest">
    <span className="today-kicker">主助理</span>
    <span className="today-assistant-text" data-testid="today-assistant-text">
      {line.text}
    </span>
    <time dateTime={line.at}>{timeText(line.at)}</time>
    {onOpen === null ? null : (
      <button type="button" className="today-open-group" aria-label="查看主助理的上一条消息" onClick={onOpen}>
        查看对话 <ArrowRight size={14} aria-hidden="true" />
      </button>
    )}
  </div>
);

function collectTodayDrafts(data: TodayResponse, liveDrafts: Record<DraftId, Draft>): Draft[] {
  const seen = new Set<DraftId>();
  const collected: Draft[] = [];
  const push = (draft: Draft) => {
    if (seen.has(draft.id)) return;
    seen.add(draft.id);
    collected.push(liveDrafts[draft.id] ?? draft);
  };
  for (const item of data.next) {
    if (item.kind === "draft") push(item.draft);
  }
  for (const item of data.pending) {
    if (item.kind === "plan") {
      for (const draft of item.drafts) push(draft);
    } else if (item.kind === "draft") {
      push(item.draft);
    }
  }
  return collected;
}

type Props = {
  today: Today;
  userName: string;
  cards: Cards;
  onSend: (groupId: GroupId, text: string) => Promise<void>;
  onDecide: PendingProps["onDecide"];
  onRescheduleDraft: (draftId: DraftId, request: RescheduleDraftRequest) => Promise<void>;
  onLoadCalendarDrafts: (query: CalendarDraftsQuery, signal: AbortSignal) => Promise<CalendarRangeResult | undefined>;
  calendarRefreshKey: number;
  onOpenGroup: (groupId: GroupId) => void;
  onOpenAccounts: () => void;
  onCreateTable: (requestId: string) => Promise<void>;
};

export const TodayPage = ({
  today,
  userName,
  cards,
  onSend,
  onDecide,
  onRescheduleDraft,
  onLoadCalendarDrafts,
  calendarRefreshKey,
  onOpenGroup,
  onOpenAccounts,
  onCreateTable,
}: Props) => {
  const { status, data, error, refresh } = today;
  const [nextView, setNextView] = useState<"list" | "calendar">("list");
  const [draft, setDraft] = useState("");
  const [receipt, setReceipt] = useState<ApprovalReceipt | null>(null);
  const draftVersion = useRef(0);
  const updateDraft = (text: string) => {
    draftVersion.current += 1;
    setDraft(text);
  };
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // 和新建项目弹窗一样，一次进页内 requestId 不变，建桌失败再点不会建出第二张。
  const tableRequestId = useRef(crypto.randomUUID());

  const location = useLocation();
  const navigate = useNavigate();
  const noticeSection = noticeSectionOf(location.state);
  const loaded = status === "ready";
  useEffect(() => {
    if (noticeSection === null || !loaded) return;
    document.getElementById(`today-${noticeSection}`)?.scrollIntoView({ block: "start" });
    navigate(location.pathname, { replace: true, state: null });
  }, [noticeSection, loaded, location.pathname, navigate]);

  if (status === "loading") {
    return (
      <main className="today-page today-loading" data-testid="today-page">
        正在整理今天的事
      </main>
    );
  }
  if (status === "failed" || data === null) {
    return (
      <main className="today-page today-loading" data-testid="today-page">
        <p>今天的清单没取到。</p>
        <button type="button" className="ghost-button" data-testid="today-retry" onClick={() => void refresh()}>
          重试
        </button>
      </main>
    );
  }

  const pendingCount = data.pending.length;
  const assistantGroupId = data.assistantGroupId;
  const disabled = assistantGroupId === null;
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (sending || text.length === 0 || assistantGroupId === null) return;
    const sentVersion = draftVersion.current;
    setSending(true);
    setSendError(null);
    void onSend(assistantGroupId, text)
      .then(() => {
        if (draftVersion.current === sentVersion) updateDraft("");
      })
      .catch(() => setSendError("没发出去，请重试"))
      .finally(() => setSending(false));
  };

  return (
    <main className="today-page" data-testid="today-page">
      <div className="today-content">
        <header className="today-greeting">
          <h1>{greeting(userName)}</h1>
          <p>
            {pendingCount > 0 ? `${pendingCount} 件事等你，其余在按计划跑。` : "没有要你处理的事，其余在按计划跑。"}
          </p>
        </header>
        {error === null ? null : (
          <p className="today-refresh-error" role="status">
            {error}
          </p>
        )}
        <form className="today-composer" onSubmit={submit}>
          <Sparkles size={18} aria-hidden="true" />
          <input
            data-testid="today-composer-input"
            value={draft}
            disabled={disabled}
            aria-label="对主助理说一句"
            placeholder={disabled ? "主助理还没准备好" : "对主助理说一句，比如「下周多发点小红书」"}
            onChange={(event) => updateDraft(event.target.value)}
          />
          <button
            type="submit"
            className="send-button"
            data-testid="today-composer-send"
            aria-label="发送给主助理"
            disabled={disabled || sending || draft.trim().length === 0}
          >
            <SendHorizontal size={16} aria-hidden="true" />
          </button>
        </form>
        {sendError === null ? null : (
          <p className="today-form-error" role="alert">
            {sendError}
          </p>
        )}
        <div className="today-templates" aria-label="常用模板" data-testid="today-templates">
          {[
            ["推广一个产品", "这周推广一下我们的新版本，X 和小红书都发"],
            ["运营一个号", "把小红书账号做起来，年底做到 1000 粉"],
          ].map(([label, text]) => (
            <button
              type="button"
              className="today-template"
              key={label}
              disabled={disabled}
              onClick={() => updateDraft(text ?? "")}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="today-template"
            disabled={sending}
            onClick={() => {
              setSending(true);
              setSendError(null);
              onCreateTable(tableRequestId.current).catch((cause: unknown) => {
                setSending(false);
                setSendError(cause instanceof Error ? cause.message : "建桌没成功，再试一次");
              });
            }}
          >
            和 AI 打一局
          </button>
        </div>
        {data.assistantLatest === null || data.assistantLatest.text === ASSISTANT_GREETING ? null : (
          <AssistantLatest
            line={data.assistantLatest}
            onOpen={assistantGroupId === null ? null : () => onOpenGroup(assistantGroupId)}
          />
        )}
        <div className="today-columns">
          <TodaySection title="等你确认" id="pending" count={pendingCount}>
            <TodayPending
              data={data.pending}
              cards={cards}
              reviewPlans
              receipt={receipt}
              onOpenGroup={onOpenGroup}
              onOpenAccounts={onOpenAccounts}
              onDecide={async (id, decision) => {
                await onDecide(id, decision);
                if (decision.decision === "approved") {
                  const index = data.pending.findIndex((item) => item.kind === "approval" && item.approval.id === id);
                  const item = data.pending[index];
                  if (item?.kind === "approval") {
                    setReceipt({ item, before: new Set(data.pending.slice(0, index).map(entryKey)) });
                  }
                }
                await refresh();
              }}
            />
          </TodaySection>
          <div className="today-column">
            <TodaySection title="在进行" id="running" count={data.running.length}>
              {data.running.length === 0 ? (
                <p className="today-empty" data-testid="today-empty">
                  现在没有进行中的计划
                </p>
              ) : (
                <div className="today-list">
                  {data.running.map((item) => {
                    const goal = goalProgressOf(item.goal, item.metric, new Date());
                    return (
                      <button
                        type="button"
                        className="today-row today-progress"
                        data-testid="today-row"
                        key={item.groupId}
                        onClick={() => onOpenGroup(item.groupId)}
                      >
                        <span className="today-row-main">
                          <span className="today-kicker">项目</span>
                          <strong>{item.title}</strong>
                          {goal === null ? (
                            <>
                              <progress value={item.published} max={Math.max(item.planned, 1)} />
                              <small>
                                {item.published} / {item.planned} 条已发布
                              </small>
                            </>
                          ) : (
                            <>
                              {goal.kind === "read" ? <progress value={goalBarValue(goal)} max={goal.target} /> : null}
                              <small>{goalText(goal)}</small>
                            </>
                          )}
                        </span>
                        <ArrowRight size={16} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              )}
            </TodaySection>
            <TodaySection
              title="接下来"
              id="next"
              count={data.next.length}
              view={nextView}
              aside={
                <div className="schedule-view-toggle" role="group" aria-label="排期视图">
                  <button
                    type="button"
                    className="calendar-seg-btn"
                    data-testid="schedule-view-list"
                    aria-pressed={nextView === "list"}
                    onClick={() => setNextView("list")}
                  >
                    列表
                  </button>
                  <button
                    type="button"
                    className="calendar-seg-btn"
                    data-testid="schedule-view-calendar"
                    aria-pressed={nextView === "calendar"}
                    onClick={() => setNextView("calendar")}
                  >
                    日历
                  </button>
                </div>
              }
            >
              {nextView === "calendar" ? (
                <ContentCalendar
                  drafts={collectTodayDrafts(data, cards.content.drafts)}
                  liveDrafts={cards.content.drafts}
                  liveStamps={cards.content.stamps}
                  rescheduling={cards.content.rescheduling}
                  onReschedule={onRescheduleDraft}
                  onLoadRange={onLoadCalendarDrafts}
                  refreshKey={calendarRefreshKey}
                  onOpenGroup={onOpenGroup}
                />
              ) : data.next.length === 0 ? (
                <p className="today-empty" data-testid="today-empty">
                  还没有排期
                </p>
              ) : (
                <div className="today-list">
                  {data.next.map((item) => {
                    const groupId = item.kind === "draft" ? item.draft.groupId : item.groupId;
                    const content = (
                      <>
                        <CalendarClock size={18} aria-hidden="true" />
                        <span className="today-row-main">
                          <span className="today-kicker">
                            {item.kind === "draft" ? PLATFORM[item.draft.platform] : "例行"}
                          </span>
                          <strong>{item.kind === "draft" ? draftText(item.draft) : item.title}</strong>
                          <small>{timeText(item.at)}</small>
                        </span>
                        {groupId === null ? null : <ArrowRight size={16} aria-hidden="true" />}
                      </>
                    );
                    const key = item.kind === "draft" ? item.draft.id : item.routineId;
                    return groupId === null ? (
                      <article className="today-row today-scheduled" data-testid="today-row" key={key}>
                        {content}
                      </article>
                    ) : (
                      <button
                        type="button"
                        className="today-row today-scheduled"
                        data-testid="today-row"
                        key={key}
                        onClick={() => onOpenGroup(groupId)}
                      >
                        {content}
                      </button>
                    );
                  })}
                </div>
              )}
            </TodaySection>
            <TodaySection title="刚做完" id="done" count={data.done.length}>
              {data.done.length === 0 ? (
                <p className="today-empty" data-testid="today-empty">
                  还没有新成果
                </p>
              ) : (
                <div className="today-list">
                  {data.done.map((item) => {
                    const content = (
                      <>
                        <Check size={18} aria-hidden="true" />
                        <span className="today-row-main">
                          <span className="today-kicker">
                            {item.kind === "publication"
                              ? `${PLATFORM[item.platform]} · 已发布`
                              : item.kind === "plan_approved"
                                ? "计划已批准"
                                : "例行已完成"}
                          </span>
                          <strong>{item.title}</strong>
                          <small>
                            {item.kind === "plan_approved"
                              ? `${item.draftCount} 条草稿 · ${timeText(item.at)}`
                              : item.kind === "routine"
                                ? `${item.note} · ${timeText(item.at)}`
                                : timeText(item.at)}
                          </small>
                        </span>
                        {item.kind === "publication" ? (
                          <ExternalLink size={16} aria-hidden="true" />
                        ) : item.groupId === null ? null : (
                          <ArrowRight size={16} aria-hidden="true" />
                        )}
                      </>
                    );
                    if (item.kind === "publication") {
                      return (
                        <a
                          className="today-row today-result"
                          data-testid="today-row"
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          key={`${item.kind}-${item.at}-${item.title}`}
                        >
                          {content}
                        </a>
                      );
                    }
                    return item.groupId === null ? (
                      <article
                        className="today-row today-result"
                        data-testid="today-row"
                        key={`${item.kind}-${item.at}-${item.title}`}
                      >
                        {content}
                      </article>
                    ) : (
                      <button
                        type="button"
                        className="today-row today-result"
                        data-testid="today-row"
                        key={`${item.kind}-${item.at}-${item.title}`}
                        onClick={() => {
                          if (item.groupId !== null) onOpenGroup(item.groupId);
                        }}
                      >
                        {content}
                      </button>
                    );
                  })}
                </div>
              )}
            </TodaySection>
          </div>
        </div>
      </div>
    </main>
  );
};
