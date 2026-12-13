import { z } from "zod";
import {
  Account,
  ApprovePlanRequest,
  CALENDAR_MAX_ITEMS,
  CalendarDraftsResponse,
  ComputerListResponse,
  ContentPlan,
  DecideDraftRequest,
  Draft,
  isSchedulableDraftStatus,
  type AccountTier,
  LoginFailure,
  type CalendarDraftsQuery,
  type CreateAccountRequest,
  type NonSchedulableDraftStatus,
  type OAuthPlatform,
  type Platform,
  type DraftContent,
  type Message,
  type Publication,
} from "@baize/shared";
import {
  accounts,
  at,
  computerStatus,
  drafts,
  loginAttempts,
  nextSuffix,
  plans,
  publications,
  removedComputers,
  user,
} from "./store.js";
import { publicationOf } from "./today.js";
import { recordApprovedEdit } from "./brand.js";

type PlanDecision =
  { decision: "approve"; edits: z.infer<typeof ApprovePlanRequest>["edits"] } | { decision: "return" };

export type Outcome<T> = { ok: true; value: T } | { ok: false; status: 404 | 409 | 400; error: string };

const now = (): string => new Date().toISOString();

const PLATFORM_NAME: Record<Platform, string> = { github: "GitHub", x: "X", xiaohongshu: "小红书" };

export const computersOf = () =>
  ComputerListResponse.parse({
    computers: [
      {
        id: "cmp_local",
        ownerId: user.id,
        kind: "local",
        status: computerStatus.get("cmp_local") ?? "online",
        host: null,
        idleSince: null,
        lastSeenAt: at(1),
        dispatchable: (computerStatus.get("cmp_local") ?? "online") === "online",
      },
      {
        id: "cmp_remote",
        ownerId: user.id,
        kind: "remote",
        status: computerStatus.get("cmp_remote") ?? "online",
        host: "remote.baize.dev",
        idleSince: null,
        lastSeenAt: at(1),
        dispatchable: (computerStatus.get("cmp_remote") ?? "online") === "online",
      },
    ].filter((computer) => !removedComputers.has(computer.id)),
  });

// 照控制面：批准时带了新正文，先把这一对记进 edits，再换正文。
const approveDraft = (draft: Draft, content: DraftContent | undefined, decidedAt: string): Draft =>
  Draft.parse({
    ...draft,
    content: content ?? draft.content,
    edits:
      content === undefined || content.text === draft.content.text
        ? draft.edits
        : [...draft.edits, { before: draft.content.text, after: content.text, at: decidedAt }],
    status: "approved",
    decidedAt,
  });

const write = (draft: Draft): Draft => {
  drafts.set(draft.id, draft);
  return draft;
};

// 和控制面一样，批准时记下的那笔改动同时追加进品牌手册的「改过的地方」。
const approve = (draft: Draft, content: DraftContent | undefined, decidedAt: string): Draft => {
  const approved = write(approveDraft(draft, content, decidedAt));
  const edit = approved.edits.length > draft.edits.length ? approved.edits.at(-1) : undefined;
  if (edit !== undefined) recordApprovedEdit({ draftId: approved.id, ...edit });
  return approved;
};

const RESCHEDULE_REFUSAL: Record<NonSchedulableDraftStatus, string> = {
  publishing: "这条草稿正在发布，不能改期",
  submitting: "这条草稿正在发布，不能改期",
  unconfirmed: "这条草稿发布结果待核实，不能改期",
  published: "这条草稿已经发出，不能改期",
  returned: "这条草稿已退回，不能改期",
  failed: "这条草稿发布失败，不能改期",
};

const sameTimestamp = (stored: string | null, expected: string | null): boolean => {
  if (stored === null && expected === null) return true;
  if (stored === null || expected === null) return false;
  return Date.parse(stored) === Date.parse(expected);
};

export const rescheduleDraft = (
  id: string,
  scheduledAt: string | null,
  expectedScheduledAt?: string | null,
): Outcome<Draft> => {
  const draft = drafts.get(id);
  if (draft === undefined) return { ok: false, status: 404, error: "没有这条草稿" };
  if (!isSchedulableDraftStatus(draft.status)) {
    return { ok: false, status: 409, error: RESCHEDULE_REFUSAL[draft.status] };
  }
  if (draft.status === "approved" && scheduledAt === null) {
    return {
      ok: false,
      status: 409,
      error: "已批准草稿不能取消定时，仅可改期到新时间，若需撤回请先退回草稿",
    };
  }
  if (expectedScheduledAt !== undefined && !sameTimestamp(draft.scheduledAt, expectedScheduledAt)) {
    return { ok: false, status: 409, error: "草稿排期已被更新，请确认最新排期后再改期" };
  }
  return { ok: true, value: write(Draft.parse({ ...draft, scheduledAt })) };
};

export const listCalendarDrafts = (query: CalendarDraftsQuery): CalendarDraftsResponse => {
  const fromMs = Date.parse(query.from);
  const toMs = Date.parse(query.to);
  const matched = [...drafts.values()]
    .filter((draft) => {
      if (draft.status === "returned" || draft.scheduledAt === null) return false;
      if (query.groupId !== undefined && draft.groupId !== query.groupId) return false;
      const ms = Date.parse(draft.scheduledAt);
      return ms >= fromMs && ms <= toMs;
    })
    .toSorted(
      (left, right) =>
        Date.parse(left.scheduledAt ?? "") - Date.parse(right.scheduledAt ?? "") || left.id.localeCompare(right.id),
    );
  return CalendarDraftsResponse.parse({
    drafts: matched.slice(0, CALENDAR_MAX_ITEMS),
    truncated: matched.length > CALENDAR_MAX_ITEMS,
  });
};

export const decideDraft = (id: string, decision: z.infer<typeof DecideDraftRequest>): Outcome<Draft> => {
  const draft = drafts.get(id);
  if (draft === undefined) return { ok: false, status: 404, error: "没有这条草稿" };
  if (draft.status !== "pending") return { ok: false, status: 409, error: "这条草稿已经有结论了" };
  if (decision.decision === "return") {
    return { ok: true, value: write(Draft.parse({ ...draft, status: "returned", decidedAt: now() })) };
  }
  if (decision.content !== undefined && decision.content.kind !== draft.content.kind) {
    return { ok: false, status: 400, error: "不能把帖子改成回复" };
  }
  return { ok: true, value: approve(draft, decision.content, now()) };
};

export const settlePlan = (id: string, decision: PlanDecision): Outcome<{ plan: ContentPlan; drafts: Draft[] }> => {
  const plan = plans.get(id);
  if (plan === undefined) return { ok: false, status: 404, error: "没有这份计划" };
  if (plan.status !== "pending") return { ok: false, status: 409, error: "这份计划已经有结论了" };
  const edits = decision.decision === "approve" ? decision.edits : [];
  if (edits.some((edit) => !plan.draftIds.includes(edit.draftId))) {
    return { ok: false, status: 400, error: "改的草稿不在这份计划里" };
  }
  const decidedAt = now();
  const changed = plan.draftIds.flatMap((draftId) => {
    const draft = drafts.get(draftId);
    if (draft === undefined || draft.status !== "pending") return [];
    if (decision.decision === "return") return [write(Draft.parse({ ...draft, status: "returned", decidedAt }))];
    const edit = edits.find((item) => item.draftId === draftId);
    return [approve(draft, edit?.content, decidedAt)];
  });
  const next = ContentPlan.parse({
    ...plan,
    status: decision.decision === "approve" ? "approved" : "returned",
    decidedAt,
  });
  plans.set(next.id, next);
  return { ok: true, value: { plan: next, drafts: changed } };
};

export const setAccountTier = (id: string, tier: AccountTier): Outcome<Account> => {
  const account = accounts.get(id);
  if (account === undefined) return { ok: false, status: 404, error: "没有这个账号" };
  if (account.via === "computer" && tier === "direct_publish") {
    return { ok: false, status: 400, error: "电脑浏览器登录的账号不能设成可直接发布" };
  }
  const next = Account.parse({ ...account, tier });
  accounts.set(next.id, next);
  return { ok: true, value: next };
};

// 照控制面：建的是电脑浏览器登录的号。一个人每个平台最多一个未登录占位，重复加回已有那行，挂到这次选的电脑上。
export const createAccount = (request: CreateAccountRequest): Outcome<{ account: Account; created: boolean }> => {
  const computer = computersOf().computers.find((c) => c.id === request.computerId);
  if (computer === undefined) return { ok: false, status: 404, error: "没有这台电脑" };
  const existing = [...accounts.values()].find(
    (a) => a.platform === request.platform && a.via === "computer" && a.login === "none",
  );
  if (existing !== undefined) {
    const moved = Account.parse({ ...existing, computerId: request.computerId });
    accounts.set(moved.id, moved);
    return { ok: true, value: { account: moved, created: false } };
  }
  const stamp = now();
  const next = Account.parse({
    id: `acc_${nextSuffix()}`,
    ownerId: user.id,
    computerId: request.computerId,
    platform: request.platform,
    via: "computer",
    handle: null,
    tier: "confirm_publish",
    login: "none",
    loginChangedAt: stamp,
    lastLoginFailure: null,
    missingScope: null,
    createdAt: stamp,
  });
  accounts.set(next.id, next);
  return { ok: true, value: { account: next, created: true } };
};

// 照控制面授权回调：不去平台，当平台认出的是固定的 mock_<平台> 这个号。同一平台同一 handle 已有的接口授权行挪到
// 远程电脑、登录记回 valid、缺的授权范围补上；没有就在远程电脑新建（有远程挂远程）。
export const connectOAuthAccount = (platform: OAuthPlatform): Account => {
  const handle = `mock_${platform}`;
  const remote = computersOf().computers.find((c) => c.kind === "remote") ?? computersOf().computers[0];
  if (remote === undefined) throw new Error("mock 里至少有一台电脑");
  const existing = [...accounts.values()].find(
    (a) => a.platform === platform && a.via === "api" && a.handle === handle,
  );
  const stamp = now();
  const next = Account.parse(
    existing === undefined
      ? {
          id: `acc_${nextSuffix()}`,
          ownerId: user.id,
          computerId: remote.id,
          platform,
          via: "api",
          handle,
          tier: "confirm_publish",
          login: "valid",
          loginChangedAt: stamp,
          lastLoginFailure: null,
          missingScope: null,
          createdAt: stamp,
        }
      : {
          ...existing,
          computerId: remote.id,
          login: "valid",
          loginChangedAt: existing.login === "valid" ? existing.loginChangedAt : stamp,
          missingScope: null,
        },
  );
  accounts.set(next.id, next);
  return next;
};

// 照控制面：只是把登录窗口打开，账号原样回 202，带回页面取的尝试号；登上没有要等电脑报 login_state，
// 测试里由 /api/test/accounts/:id/login-state 代替。
export const loginAccount = (id: string, attempt: string): Outcome<{ account: Account; attempt: string }> => {
  const account = accounts.get(id);
  if (account === undefined) return { ok: false, status: 404, error: "没有这个账号" };
  if (account.via !== "computer") return { ok: false, status: 400, error: "这个账号不是在电脑浏览器里登录的" };
  if ((computerStatus.get(account.computerId) ?? "online") !== "online") {
    return { ok: false, status: 409, error: "账号所在的电脑不在线，打开电脑上的白泽后再点登录" };
  }
  loginAttempts.set(id, attempt);
  return { ok: true, value: { account, attempt } };
};

// 照控制面 agent/events.ts 的 onLoginState：登上记 valid、换 handle、清掉上次没成的痕迹，过期记 expired，
// 没成 login 不动、账号上记下这一次，推 account_updated 再推 login_failed 和一条通知。失败不带尝试号就算最近一次点击的。
export const LoginState = z.discriminatedUnion("login", [
  z.object({ login: z.literal("valid"), handle: z.string().min(1).max(100) }).strict(),
  z.object({ login: z.literal("expired") }).strict(),
  z.object({ login: z.literal("failed"), reason: LoginFailure, attempt: z.string().min(1).optional() }).strict(),
]);
export type LoginState = z.infer<typeof LoginState>;

const LOGIN_FAILURE_NOTICE: Record<LoginFailure, (platform: string) => string> = {
  window_failed: (platform) => `${platform}的登录窗口出错或被关掉了，账号状态没变，可以再点一次登录`,
  timed_out: (platform) => `${platform}的登录窗口开了很久还没登上，已经收起，账号状态没变，可以再点一次登录`,
};

export const reportLoginState = (
  id: string,
  state: LoginState,
): Outcome<{
  account: Account | null;
  notice: string | null;
  failed: { attempt: string; reason: LoginFailure } | null;
}> => {
  const account = accounts.get(id);
  if (account === undefined) return { ok: false, status: 404, error: "没有这个账号" };
  if (state.login === "failed") {
    const attempt = state.attempt ?? loginAttempts.get(id) ?? "try_none";
    const traced = Account.parse({ ...account, lastLoginFailure: { reason: state.reason, at: now() } });
    accounts.set(traced.id, traced);
    return {
      ok: true,
      value: {
        account: traced,
        notice: LOGIN_FAILURE_NOTICE[state.reason](PLATFORM_NAME[account.platform]),
        failed: { attempt, reason: state.reason },
      },
    };
  }
  if (state.login === "expired" && account.login === "expired")
    return { ok: true, value: { account: null, notice: null, failed: null } };
  const next = Account.parse({
    ...account,
    handle: state.login === "valid" ? state.handle : account.handle,
    login: state.login,
    loginChangedAt: now(),
    lastLoginFailure: state.login === "valid" ? null : account.lastLoginFailure,
  });
  accounts.set(next.id, next);
  const notice =
    state.login === "expired"
      ? `${PLATFORM_NAME[next.platform]}账号「${next.handle ?? ""}」登录过期了，这个账号的稿子先不发，到账号页重新登录`
      : null;
  return { ok: true, value: { account: next, notice, failed: null } };
};

// 测试入口：代替控制面的发布循环把一条已批草稿发出去。
export const publishDraft = (id: string): Outcome<{ draft: Draft; publication: Publication }> => {
  const draft = drafts.get(id);
  if (draft === undefined) return { ok: false, status: 404, error: "没有这条草稿" };
  if (draft.status !== "approved") return { ok: false, status: 409, error: "只有已批的草稿能发" };
  if (accounts.get(draft.accountId)?.tier === "draft") return { ok: false, status: 409, error: "可起草档批了也不发" };
  const publication = publicationOf({
    id: `pub_${nextSuffix()}`,
    draftId: draft.id,
    groupId: draft.groupId,
    accountId: draft.accountId,
    platform: draft.platform,
    publishedAt: now(),
  });
  publications.set(publication.id, publication);
  return { ok: true, value: { draft: write(Draft.parse({ ...draft, status: "published" })), publication } };
};

// 测试入口：代替 Bot 的 draft_edit 改正文。照控制面，已批的换了正文就回到待批，发出中和已发的不改。
export const reviseDraft = (id: string, text: string): Outcome<Draft> => {
  const draft = drafts.get(id);
  if (draft === undefined) return { ok: false, status: 404, error: "没有这条草稿" };
  if (draft.status === "unconfirmed") return { ok: false, status: 409, error: "发布结果待核实，请先去平台查看" };
  if (draft.status === "publishing" || draft.status === "submitting" || draft.status === "published") {
    return { ok: false, status: 409, error: "已经在发或发出的草稿不能改" };
  }
  const reopened = draft.status === "approved" && text !== draft.content.text;
  return {
    ok: true,
    value: write(
      Draft.parse({
        ...draft,
        content: { ...draft.content, text },
        status: reopened ? "pending" : draft.status,
        decidedAt: reopened ? null : draft.decidedAt,
      }),
    ),
  };
};

export const contentIn = (page: Message[]): { drafts: Draft[]; plans: ContentPlan[]; publications: Publication[] } => {
  const pagePlans = page.flatMap(({ body }) => {
    const plan = body.kind === "plan" ? plans.get(body.planId) : undefined;
    return plan === undefined ? [] : [plan];
  });
  const draftIds = [
    ...page.flatMap(({ body }) => (body.kind === "draft" ? [body.draftId] : [])),
    ...pagePlans.flatMap((plan) => plan.draftIds),
  ];
  return {
    drafts: draftIds.flatMap((draftId) => {
      const draft = drafts.get(draftId);
      return draft === undefined ? [] : [draft];
    }),
    plans: pagePlans,
    publications: [...publications.values()]
      .filter((publication) => publication.draftId !== null && draftIds.includes(publication.draftId))
      .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.id.localeCompare(b.id)),
  };
};
