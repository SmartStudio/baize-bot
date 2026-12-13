import {
  ServerPush,
  type Account,
  type AccountId,
  type Approval,
  type ApprovalId,
  type Bot,
  type BotId,
  type BrandBook,
  type CalendarDraftsResponse,
  type Computer,
  type ComputerChoices,
  type ComputerId,
  type ComputerKind,
  type ContentPlan,
  type ContentPlanId,
  type Draft,
  type DraftId,
  type Group,
  type GroupId,
  type Grant,
  type GrantId,
  type Handoff,
  type HandoffId,
  type LiveId,
  type LiveSession,
  type LoginAttemptId,
  type LoginFailure,
  type Message,
  type MessageId,
  type PokerTableView,
  type Preference,
  type PreferenceId,
  type Publication,
  type Routine,
  type RoutineId,
  type Settings,
  type Skill,
  type SkillId,
  type TaskId,
  type ToolConnection,
  type ToolConnectionId,
  type TopicTask,
  type User,
  type UsageResponse,
} from "@baize/shared";
import type { BotListItem, GroupListItem } from "@baize/shared";
import type { MY_ROUTINES } from "./routines.js";
import type { Seq, Shelf, Stamps } from "./stamped.js";

// 一次登录就绪算一个会话，每次就绪换一个号。会话里发起的异步动作都带着发起时的号，号对不上就丢，见 reducer.ts。
export type SessionId = number & { readonly __session: unique symbol };
export type CalendarRangeResult = CalendarDraftsResponse & { readonly seq: Seq };

// 群历史、例行、会做的活三种按桶拉的列表各自的拉取状态。没有记录就是 idle。
export type LoadStatus = "idle" | "loading" | "failed";
export type LoadKey =
  | `messages:${GroupId}`
  | `older:${GroupId}`
  | `message:${MessageId}`
  | "routines"
  | "groups"
  | "counts"
  | `skills:${BotId}`
  | `preferences:${BotId}`
  | `computer-choices:${GroupId}`;

// 某条消息的流式 delta 漏了版本：手上这份到 revision 为止都不可信，要单独把这一条拉回来，见 groups.ts 的 message_delta。
// seq 是最近一次发现漏档时取的号，比它早发出的那趟拉取不算数。attempts 是单拉连着失败了几次，
// 到 MESSAGE_GAP_ATTEMPTS 就不再自己拉，等重连或这个群重拉历史再给一轮机会。
export type MessageGap = { groupId: GroupId; revision: number; seq: Seq; attempts: number };

// 群历史往上翻到了哪：oldest 是已经拉回来、和最近一页连成一片的最早那条，下一页拿它当 before。
export type MessageEdge = { oldest: MessageId | null; hasMore: boolean };

// 重连后 history 尚未落定之前收到的实时推送，暂存下来等 messages_set 解析后再决定接续还是重置。
export type PendingLivePush = {
  readonly id: MessageId;
  readonly seq: Seq;
  readonly createdAt: number;
  readonly revision: number;
};

// 与当前历史头部连续衔接的实时窗口，避免被 loadList 留在 trailing 的旧缓存或老消息高版本修订干扰。
export type LiveMessageWindow = {
  readonly ids: readonly MessageId[];
  readonly oldestAt: number | null;
  readonly pendingPushes: readonly PendingLivePush[];
};
export const MESSAGE_GAP_ATTEMPTS = 3;

// 一个群里一个 Bot 选的电脑。货架按行 id 记号，同一个 Bot 在不同群里各是一行，所以 id 拼上群。
export type ChoiceEntry = ComputerChoices[number] & { readonly id: string };

export type MetricsUnsyncedReason = "saved" | "uncertain";

export type MetricSyncState =
  | {
      status: "syncing";
      epoch: Seq;
      phase: "patching" | "confirming";
      retryReason?: MetricsUnsyncedReason;
    }
  | {
      status: "unsynced";
      epoch: Seq;
      reason: MetricsUnsyncedReason;
    };

export type LoginPhase = { kind: "idle" } | { kind: "submitting" } | { kind: "failed"; message: string };

export type PendingCounts = { pendingApprovals: number; pendingHandoffs: number };

export type Conversation =
  | {
      kind: "solo";
      groupId: GroupId;
      botId: BotId;
      lastMessage: Message | null;
      pendingApprovals: number;
      pendingHandoffs: number;
    }
  | {
      kind: "team";
      groupId: GroupId;
      botIds: BotId[];
      chiefBotId: BotId | null;
      task: TopicTask;
      lastMessage: Message | null;
      pendingApprovals: number;
      pendingHandoffs: number;
      poker: boolean;
    };

export const memberIdsOf = (conversation: Conversation): BotId[] =>
  conversation.kind === "solo" ? [conversation.botId] : conversation.botIds;

// 点了「打开登录窗口」之后这个号的登录走到哪一步。没有记录就是没点过；点过的号登上了，卡片才说「已登录」而不是消失。
// opening 记着这次点击取的号和为它取的尝试号：结算只落在同一次点击上，别的点击、别的尝试的结果碰不到它。
// offline 是控制面回 409 或电脑中途离线，refused 是别的错；failed 是电脑报回来的登录没成，账号本身的 login 不变；
// lapsed 是等到超时或重连都没等到结果。signed_in 是等到了 login 为 valid 的账号，之后再过期，卡片从头要你登录。
// closed 是这次尝试的画面在网页上出现过、又没了，结果还没到：按钮放开，尝试号留着，晚到的结果照样落上来。
export type LoginFlow =
  | { status: "opening"; startedAt: Seq; attempt: LoginAttemptId }
  | { status: "closed"; startedAt: Seq; attempt: LoginAttemptId }
  | { status: "signed_in" }
  | { status: "offline" }
  | { status: "refused"; message: string }
  | { status: "failed"; reason: LoginFailure }
  | { status: "lapsed" };

// 草稿卡、计划卡和账号页共用的几张表。群历史、首页快照、接口响应和推送都往这里写，卡片只从这里读，
// 首页展开的卡和群里的同一张卡因此不会各说各的。草稿、计划和账号的先后按 stamps 排，见 stamped.ts。
export type ContentBook = {
  drafts: Record<DraftId, Draft>;
  plans: Record<ContentPlanId, ContentPlan>;
  accounts: Record<AccountId, Account>;
  computers: Record<ComputerId, Computer>;
  publications: Record<DraftId, Publication>;
  logins: Partial<Record<AccountId, LoginFlow>>;
  // 电脑上正开着的画面。会话本体在电脑内存里，这里是它的镜像：GET /api/live 加 live_session、live_closed 两种推送。
  live: Record<LiveId, LiveEntry>;
  // 用户点开的那个接手画面。和 logins 一样是这一页的状态，不是电脑上的事实；openedAt 和 startedAt 同一个钟，
  // 两种画面都在时比它们决定摆哪块。会话没了跟着清，晚到的同号会话不会自己弹出来。
  takeover: { liveId: LiveId; openedAt: Seq } | null;
  // 用户在电脑页上点开的终端。点下去时会话还没报上来，先记号等 live_session；会话出现过又没了才清，openedAt 同上一个钟。
  // 从没报上来就收到 live_closed 是电脑拒开了，记成 refused 留给那台电脑的行说一句，再点一次就换掉。
  terminal: TerminalRecord | null;
  rescheduling: Partial<Record<DraftId, true>>;
  stamps: Stamps;
};

export type TerminalRecord =
  | { status: "open"; liveId: LiveId; computerId: ComputerId; openedAt: Seq }
  | { status: "refused"; liveId: LiveId; computerId: ComputerId };

// 表按 id 比号，会话的 id 就是 liveId。
export type LiveEntry = LiveSession & { readonly id: LiveId };

export type GroupTurn = Extract<ServerPush, { type: "group_turn" }>;

export type TeamOfferOutcome = "confirmed" | "dismissed";

export type PushLink = "down" | "open";

export type AppState =
  | { status: "loading" }
  | { status: "anonymous"; login: LoginPhase; register: LoginPhase }
  | {
      status: "ready";
      session: SessionId;
      user: User;
      bots: Record<BotId, Bot>;
      conversations: Conversation[];
      groupTurns: Record<GroupId, GroupTurn>;
      turnEpochs: Record<GroupId, number>;
      // 团队名单最后一次写入的号。操作回包带请求发出时的号，比它晚到的队伍推送写过的名单不会被旧回包盖回去。
      groupStamps: Stamps;
      // 名单可能落后于服务端时加一：群写入被序号挡掉、推送重连。每加一次补拉一趟 /api/groups。
      groupsVersion: number;
      // 待办角标只认 groups_loaded 和 pending_counts_loaded 两份绝对快照，按群记最后写入的那趟请求发出时的号。
      // 更早发出的请求回包不写；推送不改数，只换来一趟补拉。
      countStamps: Stamps;
      // 群还没入列时就写进来的计数。名单和建群推送各走各的路，计数可能先到；群入列时用这里的数，不用入列那份里更早的。
      // 不入列的记录由更晚的完整计数回收：里面没有这个群就删，并盖号挡住更早发出的计数晚到。会话重建时整表清空。
      unlistedCounts: Record<GroupId, PendingCounts>;
      // 建队卡点完拿到的终态。首页、项目页读的清单正文可能是旧快照，三个入口的卡都先认这里。
      offerOutcomes: Record<MessageId, TeamOfferOutcome>;
      // 建队卡点下去还没回包的。卡折叠重开、换页都是新实例，读这里才知道该锁着。
      offersInFlight: Record<MessageId, true>;
      // 一键停止在途的群，切页或重画期间锁住停止按钮，不重复提交。
      stoppingGroups: Record<GroupId, true>;
      messages: Shelf<GroupId, Message>;
      approvals: Record<ApprovalId, Approval>;
      handoffs: Record<HandoffId, Handoff>;
      routines: Shelf<typeof MY_ROUTINES, Routine>;
      skills: Shelf<BotId, Skill>;
      preferences: Shelf<BotId, Preference>;
      // 本地已确认删掉的偏好 id。id 不复用，所以删除是终态：之后到的该 id 的更新一律丢，不看序号。
      deletedPreferences: Record<PreferenceId, true>;
      computerChoices: Shelf<GroupId, ChoiceEntry>;
      // 没写过是 null。
      brand: BrandBook | null;
      // 按群存牌桌视图，只有拉过或推过的桌子在这里。
      poker: Record<GroupId, PokerTableView>;
      tools: ToolConnection[];
      settings: Settings;
      grants: Grant[];
      revokedGrantIds: GrantId[];
      usage: UsageResponse;
      content: ContentBook;
      todayVersion: number;
      // 人不在页面上时到的通知条数，回到页面就清零，标题栏上显示它。
      unreadNotices: number;
      pushLink: PushLink;
      // 推送最近一次重连时取的号，messagesLoadedAt 是每个群的历史请求发出时取的号。比重连早的历史可能漏了断线时的推送。
      reconnectedAt: Seq;
      messagesLoadedAt: Record<GroupId, Seq>;
      messageEdges: Record<GroupId, MessageEdge>;
      liveMessageWindows: Record<GroupId, LiveMessageWindow>;
      messageGaps: Record<MessageId, MessageGap>;
      // 本会话收到过删除推送的 Bot。Bot 表和群表是入口分两次取的，表里没有的成员可能只是建得比 Bot 表晚，不算删了。
      deletedBotIds: BotId[];
      // 导入带了插件、工具表还没对上的 Bot。同步在导入弹窗之外也作数，关了弹窗单聊头上还能补同步。
      toolsUnsynced: BotId[];
      // 指标写入或补读没认回服务端最新快照时锁住后续修改，直到刷新或推送带来最新任务卡。
      metricsSync: Partial<Record<TaskId, MetricSyncState>>;
      loads: Partial<Record<LoadKey, LoadStatus>>;
    };

export type Delta = {
  groupId: GroupId;
  messageId: MessageId;
  delta: string;
  done: boolean;
  revision: number;
  visibleTo: Message["visibleTo"];
};

export type Action =
  | { type: "anonymous"; login: LoginPhase }
  | { type: "register_phase"; register: LoginPhase }
  | {
      type: "ready";
      session: SessionId;
      user: User;
      bots: BotListItem[];
      groups: GroupListItem[];
      tools: ToolConnection[];
      settings: Settings;
      usage: UsageResponse;
    }
  | { type: "bot_created"; bot: Bot; groupId: GroupId }
  | { type: "poker_table_set"; table: PokerTableView }
  | { type: "bot_updated"; bot: Bot }
  | { type: "bot_removed"; botId: BotId }
  | { type: "group_created"; group: Group; task: TopicTask; seq: Seq }
  | { type: "group_updated"; group: Group; seq: Seq }
  | { type: "group_archived"; groupId: GroupId; seq: Seq }
  | { type: "group_stop_started"; groupId: GroupId }
  | { type: "group_stop_finished"; groupId: GroupId }
  | { type: "group_turn"; turn: GroupTurn }
  | { type: "turns_cleared" }
  | { type: "task_updated"; task: TopicTask; authoritative?: true }
  | { type: "task_metrics_sync_start"; taskId: TaskId; epoch: Seq }
  | { type: "task_metrics_sync_confirming"; taskId: TaskId; epoch: Seq }
  | { type: "task_metrics_unsynced"; taskId: TaskId; epoch: Seq; reason: MetricsUnsyncedReason }
  | { type: "task_metrics_synced"; taskId: TaskId; epoch: Seq }
  | { type: "task_metrics_retry_start"; taskId: TaskId; epoch: Seq }
  | { type: "task_metrics_retry_failed"; taskId: TaskId; epoch: Seq }
  | { type: "messages_set"; groupId: GroupId; messages: Message[]; hasMore: boolean; seq: Seq }
  | { type: "older_messages_loaded"; groupId: GroupId; before: MessageId; messages: Message[]; hasMore: boolean }
  | { type: "message_upserted"; message: Message; seq: Seq }
  | ({ type: "message_delta"; seq: Seq } & Delta)
  // 单拉漏档的那条失败了（不含 404）。
  | { type: "message_gap_failed"; messageId: MessageId }
  // 单拉回 404：消息已删或所在群已没有 Bot，这条漏档不会再补齐。
  | { type: "message_gone"; messageId: MessageId }
  | { type: "approvals_loaded"; approvals: Approval[] }
  | { type: "approval_pushed"; approval: Approval }
  | { type: "grants_loaded"; grants: Grant[] }
  | { type: "grant_upserted"; grant: Grant }
  | { type: "grant_deleted"; grantId: GrantId }
  | { type: "handoffs_loaded"; handoffs: Handoff[] }
  | { type: "handoff_pushed"; handoff: Handoff }
  | { type: "pending_counts_loaded"; bots: BotListItem[]; groups: GroupListItem[]; seq: Seq }
  | { type: "team_offer_sending"; messageId: MessageId }
  | { type: "team_offer_sent"; messageId: MessageId }
  | { type: "groups_loaded"; groups: GroupListItem[]; seq: Seq }
  | { type: "routines_loaded"; routines: Routine[]; seq: Seq }
  | { type: "routine_upserted"; routine: Routine; seq: Seq }
  | { type: "routine_removed"; routineId: RoutineId; seq: Seq }
  | { type: "skills_loaded"; botId: BotId; skills: Skill[]; seq: Seq }
  | { type: "skill_upserted"; skill: Skill; seq: Seq }
  | { type: "skill_removed"; botId: BotId; skillId: SkillId; seq: Seq }
  | { type: "preferences_loaded"; botId: BotId; preferences: Preference[]; seq: Seq }
  | { type: "preference_upserted"; preference: Preference; seq: Seq }
  | { type: "preference_removed"; botId: BotId; preferenceId: PreferenceId; seq: Seq }
  | { type: "computer_choices_loaded"; groupId: GroupId; choices: ComputerChoices; seq: Seq }
  | { type: "computer_choice_set"; groupId: GroupId; botId: BotId; kind: ComputerKind; seq: Seq }
  | { type: "brand_set"; brand: BrandBook | null }
  | { type: "tool_upserted"; tool: ToolConnection }
  | { type: "tool_removed"; toolId: ToolConnectionId }
  | { type: "tools_unsynced"; botId: BotId }
  | { type: "tools_synced"; botId: BotId }
  | { type: "settings_set"; settings: Settings }
  | { type: "usage_loaded"; usage: UsageResponse }
  | { type: "content_loaded"; drafts: Draft[]; plans: ContentPlan[]; seq: Seq }
  | { type: "draft_reschedule_started"; draftId: DraftId }
  | { type: "draft_reschedule_finished"; draftId: DraftId }
  | { type: "accounts_loaded"; accounts: Account[]; computers: Computer[]; seq: Seq }
  | { type: "account_upserted"; account: Account; seq: Seq }
  | { type: "account_removed"; accountId: AccountId; seq: Seq }
  | { type: "login_opened"; accountId: AccountId; startedAt: Seq; attempt: LoginAttemptId }
  | { type: "login_flow"; accountId: AccountId; startedAt: Seq; flow: LoginFlow }
  | { type: "login_failed"; accountId: AccountId; attempt: LoginAttemptId; reason: LoginFailure }
  | { type: "login_dismissed"; accountId: AccountId; attempt: LoginAttemptId }
  | { type: "live_loaded"; sessions: LiveSession[]; seq: Seq }
  | { type: "live_upserted"; session: LiveSession; seq: Seq }
  | { type: "live_removed"; liveId: LiveId; seq: Seq }
  | { type: "takeover_opened"; liveId: LiveId; openedAt: Seq }
  | { type: "takeover_hidden"; liveId: LiveId }
  | { type: "terminal_opened"; liveId: LiveId; computerId: ComputerId; openedAt: Seq }
  | { type: "terminal_hidden"; liveId: LiveId }
  | {
      type: "logins_settled";
      before: Seq;
      computerId: ComputerId | null;
      flow: Extract<LoginFlow, { status: "offline" | "lapsed" }>;
    }
  | { type: "computers_loaded"; computers: Computer[]; seq: Seq }
  | { type: "computer_upserted"; computer: Computer; seq: Seq }
  | { type: "publications_loaded"; publications: Publication[] }
  | { type: "today_version_bumped" }
  | { type: "notice_unread" }
  | { type: "notices_read" }
  | { type: "push_reconnected"; seq: Seq }
  | { type: "push_link"; link: PushLink }
  | { type: "load_status"; key: LoadKey; status: LoadStatus }
  | { type: "from_session"; session: SessionId; action: Action };

export type ReadyState = Extract<AppState, { status: "ready" }>;
