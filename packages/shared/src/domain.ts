import { z } from "zod";
import { MAX_DRAFT_IMAGES } from "./draft-images.js";
import { MAX_ROUTINE_RUNS } from "./retention.js";
import { DEFAULT_TIMEZONE, TimeZone } from "./timezone.js";
import { ToolView } from "./tool-view.js";

// 对象模型。依据 spec/规格.md 第二节，这里是各对象「现在」的形状。每个对象一个 zod schema，类型从 schema 推导。
// 状态一律用字面量联合，不用布尔组合。

const id = <B extends string>(_brand: B) => z.string().min(1).brand<B>();
// 运行器直接拿来当目录名的 id（<botDir>/skills/<skillId>/、<botDir>/sessions/<groupId>/），只收一段安全的名字。
const dirId = <B extends string>(brand: B) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .brand(brand);

export const UserId = id("UserId");
export const ComputerId = id("ComputerId");
export const BotId = id("BotId");
export const GroupId = dirId("GroupId");
export const TaskId = id("TaskId");
export const MessageId = id("MessageId");
export const ApprovalId = id("ApprovalId");
export const HandoffId = id("HandoffId");
export const ToolConnectionId = id("ToolConnectionId");
export const SkillId = dirId("SkillId");
export const RoutineId = id("RoutineId");
export const RunId = id("RunId");
export const GrantId = id("GrantId");
export const DraftId = id("DraftId");
export const AttachmentId = id("AttachmentId");
export const ContentPlanId = id("ContentPlanId");
export const PublicationId = id("PublicationId");
export const AccountId = id("AccountId");
export const PreferenceId = id("PreferenceId");
export const ProjectReviewId = id("ProjectReviewId");

export type UserId = z.infer<typeof UserId>;
export type ComputerId = z.infer<typeof ComputerId>;
export type BotId = z.infer<typeof BotId>;
export type GroupId = z.infer<typeof GroupId>;
export type TaskId = z.infer<typeof TaskId>;
export type MessageId = z.infer<typeof MessageId>;
export type ApprovalId = z.infer<typeof ApprovalId>;
export type HandoffId = z.infer<typeof HandoffId>;
export type ToolConnectionId = z.infer<typeof ToolConnectionId>;
export type SkillId = z.infer<typeof SkillId>;
export type RoutineId = z.infer<typeof RoutineId>;
export type RunId = z.infer<typeof RunId>;
export type GrantId = z.infer<typeof GrantId>;
export type DraftId = z.infer<typeof DraftId>;
export type AttachmentId = z.infer<typeof AttachmentId>;
export type ContentPlanId = z.infer<typeof ContentPlanId>;
export type PublicationId = z.infer<typeof PublicationId>;
export type AccountId = z.infer<typeof AccountId>;
export type PreferenceId = z.infer<typeof PreferenceId>;
export type ProjectReviewId = z.infer<typeof ProjectReviewId>;

export const Timestamp = z.string().datetime();

export const User = z.object({
  id: UserId,
  name: z.string().min(1),
  email: z.string().email(),
  createdAt: Timestamp,
});
export type User = z.infer<typeof User>;

export const ComputerStatus = z.enum(["creating", "online", "sleeping", "failed"]);
export type ComputerStatus = z.infer<typeof ComputerStatus>;
export const ComputerKind = z.enum(["local", "remote"]);
export type ComputerKind = z.infer<typeof ComputerKind>;

/** 这个 Bot 这一轮看到的「另一台」和「这个群选的是谁」。choice 为 null 表示没选过。 */
export const ComputerView = z
  .object({
    other: z.object({ kind: ComputerKind, dispatchable: z.boolean() }).strict().nullable(),
    choice: ComputerKind.nullable(),
  })
  .strict();
export type ComputerView = z.infer<typeof ComputerView>;

export const Computer = z.object({
  id: ComputerId,
  ownerId: UserId,
  kind: ComputerKind,
  status: ComputerStatus,
  host: z.string().nullable(),
  idleSince: Timestamp.nullable(),
  lastSeenAt: Timestamp.nullable(),
  // 派活现在能不能派过去，和派活用的是同一个判断。status 只管睡眠、离线这些文案，在线圆点读这一列。
  dispatchable: z.boolean(),
});
export type Computer = z.infer<typeof Computer>;

// 七个队友色相，来自设计系统 tokens/colors.css 的 --bot-*。
export const BotHue = z.enum(["coral", "tangerine", "lime", "mint", "sky", "violet", "pink"]);
export type BotHue = z.infer<typeof BotHue>;
export const BotShape = z.enum(["pillow", "cloud", "triangle", "bean", "droplet", "arch", "leaf", "pudding"]);
export type BotShape = z.infer<typeof BotShape>;
// player 是牌桌上的预置牌友，host 是解说老白，都是建牌桌时自动建出来的，不进队伍页。
export const BotRole = z.enum(["assistant", "member", "player", "host"]);
export type BotRole = z.infer<typeof BotRole>;
export const BotRunState = z.enum(["running", "paused"]);
export type BotRunState = z.infer<typeof BotRunState>;

export const Platform = z.enum(["github", "x", "xiaohongshu"]);
export type Platform = z.infer<typeof Platform>;
export const BrowserPlatform = Platform.extract(["xiaohongshu", "x"]);
export type BrowserPlatform = z.infer<typeof BrowserPlatform>;
export const OAuthPlatform = Platform.extract(["github", "x"]);
export type OAuthPlatform = z.infer<typeof OAuthPlatform>;
// 账号怎么连上的就怎么发：OAuth 连上的由控制面调平台接口，按电脑登录的由那台电脑上的助理 Chrome 发。
// X 两种都能连，各是一个账号。
export const PublishVia = z.enum(["api", "computer"]);
export type PublishVia = z.infer<typeof PublishVia>;

export const ModelPurpose = z.enum(["plan", "fast"]);
export type ModelPurpose = z.infer<typeof ModelPurpose>;
/** 模型网关对外的模型名，控制面按它映射到 GATEWAY_MODELS 里的真实模型。 */
export type GatewayModels = Record<ModelPurpose, string>;
export function gatewayAlias(purpose: ModelPurpose): `baize:${ModelPurpose}` {
  return `baize:${purpose}`;
}

// 例行任务三态：on 到点就跑；paused 是用户停的；auto_paused 是连续三次没人看结果后自己停的，恢复都回 on。
export const RoutineState = z.enum(["on", "paused", "auto_paused"]);
export type RoutineState = z.infer<typeof RoutineState>;
// 例行运行里 Bot 能做到哪一步：read_only 拦发布、私信、互动、删、工作目录外写和起草（D5）；draft 照常起草等批。
export const RoutineBoundary = z.enum(["read_only", "draft"]);
export type RoutineBoundary = z.infer<typeof RoutineBoundary>;

// 标签最多 5 个，照原型 editBotModal。每个的上限沿用第 1 期 tag 的 20 码元而不是原型的 8：第 1 期合法的长标签
// 迁移后原样装进单元素数组，读和写共用这一个 schema，收紧到 8 会让旧行解析失败。描述的 80 字上限只收在写入请求上。
export const BotTags = z.array(z.string().min(1).max(20)).max(5);
export type BotTags = z.infer<typeof BotTags>;

export const Bot = z.object({
  id: BotId,
  ownerId: UserId,
  role: BotRole,
  name: z.string().min(1).max(20),
  tags: BotTags.default([]),
  description: z.string().default(""),
  hue: BotHue,
  shape: BotShape,
  notify: z.boolean().default(true),
  toolConnectionIds: z.array(ToolConnectionId).default([]),
  runState: BotRunState,
  createdAt: Timestamp,
});
export type Bot = z.infer<typeof Bot>;

export const ChecklistItem = z.object({
  text: z.string().min(1),
  done: z.boolean(),
  ownerBotId: BotId.nullable(),
});
export type ChecklistItem = z.infer<typeof ChecklistItem>;

export const HandledRecord = z.object({
  botId: BotId,
  from: Timestamp,
  to: Timestamp.nullable(),
});

export const TaskStatus = z.enum(["active", "done"]);

// 目标数落在 tasks.goal_target 这列 integer 上，超过上限不能让落库入口 500，在边界就拒掉。
export const GoalTarget = z.number().int().positive().max(2147483647, "目标数最多 2147483647");

export const MetricKey = z.string().min(1).max(200);
export type MetricKey = z.infer<typeof MetricKey>;

// 一个项目只有一个目标（D2）：「到 dueAt 之前做到 target 个 unit」，进度条按它画；没有目标就退回清单进度。
// 项目可以挂好几个指标，metric 是目标对的那一个的键；null 对的是手记的那条数，它不挂在任何来源上。
export const ProjectGoal = z
  .object({
    target: GoalTarget,
    unit: z.string().min(1).max(8),
    dueAt: Timestamp.nullable(),
    metric: MetricKey.nullable().default(null),
  })
  .strict();
export type ProjectGoal = z.infer<typeof ProjectGoal>;

export const MetricSource = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("github_stars"),
      accountId: AccountId,
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    })
    .strict(),
  z.object({ kind: z.literal("x_followers"), accountId: AccountId }).strict(),
  z.object({ kind: z.literal("reported"), platform: Platform, label: z.string().trim().min(1).max(40) }).strict(),
]);
export type MetricSource = z.infer<typeof MetricSource>;

export const reportedMetricKey = (label: string): MetricKey => `reported:${label}`;

export const metricKeyOf = (source: MetricSource): MetricKey => {
  switch (source.kind) {
    case "github_stars":
      return `github_stars:${source.repo}`;
    case "x_followers":
      return `x_followers:${source.accountId}`;
    case "reported":
      return reportedMetricKey(source.label);
  }
};

// 一个数落到哪条序列：land 带序列的键，null 是手记那条，和 ProjectGoal.metric 同一个约定；refused 带不收的原因。
export type MetricLanding<Refusal> =
  { readonly kind: "land"; readonly metric: MetricKey | null } | { readonly kind: "refused"; readonly reason: Refusal };

export type ReportRefusal =
  { readonly kind: "unknown_label"; readonly labels: readonly string[] } | { readonly kind: "polled_goal" };

/**
 * Bot 报的数落到哪个指标，控制面落样本和运行器发之前都按它判。label 对上挂着的「Bot 报的数」就落那个；
 * 一个都没挂、目标又对手记那条，落手记那条，单指标的老项目照旧。其余不收：落进目标对的那个，
 * 会拿一个名字对不上的数顶掉另一个指标，或者顶掉读数器读的数。
 */
export function landReported(
  task: { readonly sources: readonly MetricSource[]; readonly goalMetric: MetricKey | null },
  label: string,
): MetricLanding<ReportRefusal> {
  const reported = task.sources.flatMap((source) => (source.kind === "reported" ? [source] : []));
  const wanted = label.trim();
  const matched = reported.find((source) => source.label.trim() === wanted);
  if (matched !== undefined) return { kind: "land", metric: metricKeyOf(matched) };
  const labels = reported.map((source) => source.label);
  if (labels.length > 0) return { kind: "refused", reason: { kind: "unknown_label", labels } };
  if (task.goalMetric === null) return { kind: "land", metric: null };
  return { kind: "refused", reason: { kind: "polled_goal" } };
}

export const MAX_METRIC_SOURCES = 8;
export const MetricSources = z
  .array(MetricSource)
  .max(MAX_METRIC_SOURCES, `一个项目最多挂 ${MAX_METRIC_SOURCES} 个指标`)
  .refine((sources) => new Set(sources.map(metricKeyOf)).size === sources.length, "同一个指标挂了两次");

// 最新一个样本和本周变化。weekDelta 是周一 00:00 上海时区之后的最新样本减之前的最后一个样本（D18）。
export const ReadMetric = z
  .object({
    kind: z.literal("read"),
    current: z.number().finite(),
    weekDelta: z.number().finite(),
    sampledAt: Timestamp,
  })
  .strict();
export type ReadMetric = z.infer<typeof ReadMetric>;
export const TaskMetric = z.discriminatedUnion("kind", [z.object({ kind: z.literal("unread") }).strict(), ReadMetric]);
export type TaskMetric = z.infer<typeof TaskMetric>;
export const UNREAD_METRIC: TaskMetric = { kind: "unread" };

export const MetricReading = z
  .object({
    key: MetricKey,
    metric: TaskMetric,
    account: z.enum(["connected", "disconnected"]).nullable(),
  })
  .strict();
export type MetricReading = z.infer<typeof MetricReading>;

export const TopicTask = z.object({
  id: TaskId,
  groupId: GroupId,
  number: z.string().regex(/^T-\d{4}$/),
  title: z.string().min(1),
  summary: z.string().default(""),
  cadence: z.string().max(200),
  dueAt: Timestamp.nullable(),
  checklist: z.array(ChecklistItem),
  currentBotId: BotId.nullable(),
  handled: z.array(HandledRecord),
  status: TaskStatus,
  goal: ProjectGoal.nullable(),
  metricSources: MetricSources,
  metric: TaskMetric,
  // 和 metricSources 一一对应、同序。
  metrics: z.array(MetricReading),
});
export type TopicTask = z.infer<typeof TopicTask>;

const GroupBase = {
  id: GroupId,
  ownerId: UserId,
  taskId: TaskId,
  createdAt: Timestamp,
};

// kind 是群的出身：建 Bot 时自动建的是 solo，之后不变；其余都是 team，哪怕成员删到只剩一个。
// 单聊恒一个成员、没有首席。团队群没人点名时先到首席，和任务卡的 currentBotId 是两件事：经手人随交接换，首席随用户一句话换。
export const Group = z.discriminatedUnion("kind", [
  z.object({ ...GroupBase, kind: z.literal("solo"), botIds: z.tuple([BotId]), chiefBotId: z.null() }),
  z.object({
    ...GroupBase,
    kind: z.literal("team"),
    botIds: z.array(BotId).min(1).max(6),
    chiefBotId: BotId.nullable(),
  }),
]);
export type Group = z.infer<typeof Group>;

export const ApprovalStatus = z.enum(["pending", "approved", "rejected", "expired", "voided", "timed_out"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ActionKind = z.enum([
  "read",
  "write_workspace",
  "write_outside",
  "delete",
  "shell",
  "publish",
  "message_person",
  "engage",
  "spend",
  "account_security",
  "install",
  "external_write",
]);
export type ActionKind = z.infer<typeof ActionKind>;

export const Verdict = z.enum(["allow", "ask", "deny"]);
export type Verdict = z.infer<typeof Verdict>;

export const ApprovalScope = z.enum(["once", "project", "forever"]);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

export const GRANTABLE_SCOPES: Readonly<Record<ActionKind, readonly ApprovalScope[]>> = {
  read: ["once", "project", "forever"],
  write_workspace: ["once", "project", "forever"],
  write_outside: ["once", "project"],
  delete: ["once"],
  shell: ["once", "project", "forever"],
  publish: ["once", "project", "forever"],
  message_person: ["once", "project", "forever"],
  engage: ["once", "project", "forever"],
  spend: ["once"],
  account_security: ["once"],
  install: ["once", "project", "forever"],
  external_write: ["once", "project", "forever"],
};

export const GrantPathPrefix = z.string().startsWith("/").max(1024);

export const GrantTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("account"), accountId: AccountId }).strict(),
  z.object({ kind: z.literal("domain"), domain: z.string().min(1).max(253) }).strict(),
  z.object({ kind: z.literal("path"), computerId: ComputerId, prefix: GrantPathPrefix }).strict(),
]);
export type GrantTarget = z.infer<typeof GrantTarget>;

export const Grant = z.discriminatedUnion("scope", [
  z
    .object({
      id: GrantId,
      scope: z.literal("project"),
      groupId: GroupId,
      action: ActionKind,
      target: GrantTarget,
      createdAt: Timestamp,
    })
    .strict(),
  z
    .object({
      id: GrantId,
      scope: z.literal("forever"),
      action: ActionKind,
      target: GrantTarget,
      createdAt: Timestamp,
    })
    .strict(),
]);
export type Grant = z.infer<typeof Grant>;

export const Approval = z.object({
  id: ApprovalId,
  groupId: GroupId,
  botId: BotId,
  runId: RunId,
  action: ActionKind,
  target: GrantTarget.nullable(),
  view: ToolView,
  status: ApprovalStatus,
  decidedAt: Timestamp.nullable(),
  deadlineAt: Timestamp.nullable(),
  grantId: GrantId.nullable(),
});
export type Approval = z.infer<typeof Approval>;

export const HandoffStatus = z.enum(["pending", "accepted"]);

export const Handoff = z.object({
  id: HandoffId,
  groupId: GroupId,
  fromBotId: BotId,
  toBotId: BotId,
  done: z.string(),
  notDone: z.string(),
  next: z.string(),
  checklistIndex: z.number().int().nonnegative().nullable(),
  status: HandoffStatus,
  createdAt: Timestamp,
  // 超时提醒按 createdAt 算，接手时刻单独记：经手记录里那一条的 from 就是它。
  acceptedAt: Timestamp.nullable(),
});
export type Handoff = z.infer<typeof Handoff>;

export const ToolCallStatus = z.enum(["running", "ok", "failed", "blocked"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatus>;

// 来源：对话里 Bot 提议存下的记 chat，例行任务运行里提议的记 routine，Bot 从公开仓库找来、用户点了装的记 installed，
// 从分享链接导入的记 template。taught 是早先在 Web 上「教它一个」的旧数据，界面已经不再有这个入口。复制给别的 Bot 保留原来源。
export const SkillSource = z.enum(["chat", "routine", "installed", "taught", "template"]);
export type SkillSource = z.infer<typeof SkillSource>;

export const SkillName = z.string().min(1).max(40);
export const SkillSteps = z.array(z.string().min(1).max(500)).min(1).max(20);
// 装来的 skill 记下原页面，界面上点得开。只收 http(s)，别的协议在界面上就是一条可点的危险链接。
export const SkillOrigin = z
  .string()
  .url()
  .max(500)
  .refine((url) => /^https?:\/\//i.test(url), { message: "来源只支持 http 和 https 链接" });
export type SkillOrigin = z.infer<typeof SkillOrigin>;

// 真相源是控制面的 skills 表。运行器只按 config 落文件，不往回同步。同一 Bot 下名字不重复，Pi 按名字找文件。
export const Skill = z.object({
  id: SkillId,
  botId: BotId,
  name: SkillName,
  source: SkillSource,
  steps: SkillSteps,
  origin: SkillOrigin.nullable(),
  useCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
});
export type Skill = z.infer<typeof Skill>;

// 分享链接里的整包（D11、D12）。没有任何 id、token、authorization：插件 url 由导出方剥掉查询串和 userinfo，
// 导入方拿到后自己授权。strict 让多出来的字段整包拒收，而不是悄悄丢掉。描述和建 Bot 的写入上限一样是 80，
// 第 1 期留下的更长描述由导出方截断。
export const BotTemplate = z
  .object({
    format: z.literal(1),
    name: z.string().min(1).max(20),
    tags: BotTags,
    description: z.string().max(80),
    skills: z.array(z.object({ name: SkillName, steps: SkillSteps }).strict()).max(50),
    plugins: z
      .array(
        z
          .object({
            name: z.string().min(1).max(40),
            url: z.string().url(),
            operations: z.array(z.object({ name: z.string().min(1), needsApproval: z.boolean() }).strict()),
          })
          .strict(),
      )
      .max(20),
    preferences: z.array(z.object({ text: z.string().min(1).max(200) }).strict()).max(50),
  })
  .strict();
export type BotTemplate = z.infer<typeof BotTemplate>;

// Bot 问「存不存」的那张卡。offered 是还没点，saved 是用户点了生效（存了、改了、删了），dismissed 是用户说不要。
export const SkillOfferStatus = z.enum(["offered", "saved", "dismissed"]);
export type SkillOfferStatus = z.infer<typeof SkillOfferStatus>;

// 卡上提议的那一个变更。add 带 origin 就是从公开仓库装的；edit 和 remove 的 targetId 指这个 Bot 的一条 skill。
// 名字都是出卡时写死的：edit 的 fromName 是出卡时那条的名字、name 是改完的名字，remove 的 name 是出卡时的名字。
// 卡上只照正文显示，那条被改被删之后也还读得出是哪条。
export const SkillChange = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), name: SkillName, steps: SkillSteps.min(2), origin: SkillOrigin.nullable() }),
  z.object({
    op: z.literal("edit"),
    targetId: SkillId,
    fromName: SkillName,
    name: SkillName,
    steps: SkillSteps.min(2),
  }),
  z.object({ op: z.literal("remove"), targetId: SkillId, name: SkillName }),
]);
export type SkillChange = z.infer<typeof SkillChange>;
export type SkillChangeOp = SkillChange["op"];

// Bot 想记一条偏好，问用户记不记的那张卡。saved 之后 preferenceId 指向写下的那条，dismissed 是用户说不用。
export const PreferenceOfferStatus = z.enum(["offered", "saved", "dismissed"]);
export type PreferenceOfferStatus = z.infer<typeof PreferenceOfferStatus>;

export const ProjectOfferStatus = z.enum(["offered", "started", "dismissed"]);
export type ProjectOfferStatus = z.infer<typeof ProjectOfferStatus>;
export const ProjectOfferMember = z
  .object({ name: z.string().min(1).max(20), tags: BotTags, description: z.string().max(200) })
  .strict();
export type ProjectOfferMember = z.infer<typeof ProjectOfferMember>;
export const ProjectOfferPlatform = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("supported"), platform: Platform }).strict(),
  z.object({ kind: z.literal("unsupported"), name: z.string().min(1).max(20) }).strict(),
]);
export type ProjectOfferPlatform = z.infer<typeof ProjectOfferPlatform>;

// 建队卡。主助理在自己的单聊里出，目标是一个项目群。每行一个人选：existing 是已有的 Bot，new 是要新请的；
// note 是为什么要这个人，suggested 为 true 的是建议人选，默认不勾，用户点「加上」才算（D7：只加人，不减人）。
export const TeamOfferMember = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), botId: BotId, note: z.string().max(200), suggested: z.boolean() }).strict(),
  z
    .object({
      kind: z.literal("new"),
      name: z.string().min(1).max(20),
      tags: BotTags,
      description: z.string().max(80),
      note: z.string().max(200),
      suggested: z.boolean(),
    })
    .strict(),
]);
export type TeamOfferMember = z.infer<typeof TeamOfferMember>;
// deferred 是用户点了「先放着」：卡还在等你确认，只是不再排在前面。
export const TeamOfferStatus = z.enum(["offered", "confirmed", "deferred", "dismissed"]);
export type TeamOfferStatus = z.infer<typeof TeamOfferStatus>;

// 例行确认卡。主助理提议的一条例行，点「加上」才建行；added 之后 routineId 指向建出来的那条。
export const RoutineOfferStatus = z.enum(["offered", "added", "dismissed"]);
export type RoutineOfferStatus = z.infer<typeof RoutineOfferStatus>;
// 和 AgentToControl.routine_offer 共用的字段。
export const RoutineOfferSpec = {
  name: z.string().min(1).max(40),
  instruction: z.string().min(1).max(4000),
  cron: z.string().min(1).max(100),
  executorBotId: BotId,
  boundary: RoutineBoundary,
  purpose: ModelPurpose,
  onToday: z.boolean(),
};

// 群里的一条记录。kind 决定其余字段。
export const MessageBody = z.discriminatedUnion("kind", [
  // mentions 在写入时从正文里解析出来存下，派活路由只看它，不重新解析正文。可省，省了等于没 @ 人。
  // routine 是例行任务替归属人发的这一句：界面在气泡上标一个小签，不再另落一条 system。名字是那一刻的。
  z.object({
    kind: z.literal("user"),
    text: z.string(),
    mentions: z.array(BotId).optional(),
    routine: z.object({ name: z.string() }).optional(),
  }),
  z.object({
    kind: z.literal("bot"),
    botId: BotId,
    text: z.string(),
    streaming: z.boolean(),
    mentions: z.array(BotId).optional(),
  }),
  // tone 是给界面分层用的：error 的那条用户没得到想要的结果，界面把它渲染成醒目的提示卡；不带就是普通说明。
  z.object({ kind: z.literal("system"), text: z.string(), tone: z.enum(["info", "error"]).optional() }),
  z.object({
    kind: z.literal("tool_call"),
    runId: z.union([RunId, z.literal("")]),
    botId: BotId,
    tool: z.string(),
    view: ToolView,
    status: ToolCallStatus,
    durationMs: z.number().nonnegative().nullable(),
  }),
  z.object({ kind: z.literal("approval"), approvalId: ApprovalId }),
  z.object({ kind: z.literal("handoff"), handoffId: HandoffId }),
  // botId 告诉界面这笔账挂在哪个 Bot 的那轮回复底下。早期的行没有它，界面退回到「挂最近一轮」。
  z.object({
    kind: z.literal("cost"),
    runId: RunId,
    botId: BotId.optional(),
    steps: z.number().int(),
    amount: z.number(),
  }),
  // 审批和交接的正文只放 id，状态在别的对象上；这张卡不同，要变的内容就在正文里，用户没点之前它们
  // 不在任何表里。所以状态也随正文走，点了就改这条消息再重推。saved 之后 skillId 指向存下或改了的那条；
  // remove 的 skillId 始终是 null，被删的 id 在 change.targetId 上。
  z.object({
    kind: z.literal("skill_offer"),
    botId: BotId,
    change: SkillChange,
    status: SkillOfferStatus,
    skillId: SkillId.nullable(),
  }),
  // 和 skill_offer 同理：点「记住」之前这句话不在任何表里，所以状态随正文走。sourceMessageId 是 Bot 从哪句话记的，
  // 写偏好时才校验它在不在这个群里。
  z.object({
    kind: z.literal("preference_offer"),
    botId: BotId,
    text: z.string().min(1).max(200),
    private: z.boolean(),
    sourceMessageId: MessageId.nullable(),
    status: PreferenceOfferStatus,
    preferenceId: PreferenceId.nullable(),
  }),
  z.object({
    kind: z.literal("project_offer"),
    botId: BotId,
    name: z.string().min(1).max(40),
    goal: z.string().min(1).max(200),
    team: z.array(ProjectOfferMember).min(1).max(5),
    platforms: z.array(ProjectOfferPlatform).max(6),
    cadence: z.string().max(200),
    firstStep: z.string().min(1).max(200),
    // 主指标的目标。两个一起给才算有目标，开始项目时写进任务卡的 goal；旧卡没有这两个字段。
    goalTarget: GoalTarget.optional(),
    goalUnit: z.string().min(1).max(8).optional(),
    status: ProjectOfferStatus,
    groupId: GroupId.nullable(),
  }),
  z.object({ kind: z.literal("draft"), draftId: DraftId }),
  z.object({ kind: z.literal("plan"), planId: ContentPlanId }),
  // 建队卡的人选就在正文里，和 skill_offer 一样状态随正文走，点了就改这条消息再重推。groupId 是要加人的项目群。
  // 人选最多 5 个：项目群最多 6 个 Bot，主助理自己占一个。
  z.object({
    kind: z.literal("team_offer"),
    botId: BotId,
    members: z.array(TeamOfferMember).min(1).max(5),
    status: TeamOfferStatus,
    groupId: GroupId,
  }),
  // 例行确认卡。groupId 为 null 是发进执行者的单聊。
  z.object({
    kind: z.literal("routine_offer"),
    botId: BotId,
    ...RoutineOfferSpec,
    groupId: GroupId.nullable(),
    status: RoutineOfferStatus,
    routineId: RoutineId.nullable(),
  }),
]);
export type MessageBody = z.infer<typeof MessageBody>;

// revision 是这条消息被写过几次：建出来是 0，之后正文每改一次（流式接一段、收成定稿、卡片改状态）加一。
// 同一条消息会经推送、历史、侧栏几条路到客户端，先后没有保证，客户端只认 revision 更大的那份。
// 一条消息的收件人。visibleTo 为 null 是全群可见；给了数组就至少一个人，没有「空数组」这种写法，
// 库里的检查约束也禁掉它，免得「空」和「没有」两种意思。
export const Viewer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("bot"), botId: BotId }),
]);
export type Viewer = z.infer<typeof Viewer>;

export const Message = z.object({
  id: MessageId,
  groupId: GroupId,
  body: MessageBody,
  createdAt: Timestamp,
  revision: z.number().int().nonnegative(),
  visibleTo: z.array(Viewer).min(1).nullable(),
});
export type Message = z.infer<typeof Message>;

// MCP 服务上的一个操作。description 和 inputSchema 是 tools/list 原样带回的，运行器照它注册工具；
// needsApproval 默认按注解定（readOnlyHint 为 true 的不问，其余都问），用户在工具页可改。
export const ToolOperation = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.unknown()),
  needsApproval: z.boolean(),
});
export type ToolOperation = z.infer<typeof ToolOperation>;

// 从分享链接导入的插件，操作表是包里带的占位，补授权取回真实列表之前运行器不许执行它。
// 不能拿 authorization 为 null 判：自己建的匿名 MCP 也是 null，那是能用的。
export const ToolConnectionStatus = z.enum(["ready", "awaiting_authorization"]);
export type ToolConnectionStatus = z.infer<typeof ToolConnectionStatus>;

export const ToolConnection = z.object({
  id: ToolConnectionId,
  ownerId: UserId,
  name: z.string().min(1),
  url: z.string().url(),
  operations: z.array(ToolOperation),
  assignedBotIds: z.array(BotId),
  status: ToolConnectionStatus,
  localOnly: z.boolean(),
});
export type ToolConnection = z.infer<typeof ToolConnection>;

export const AccountTier = z.enum(["read_only", "draft", "confirm_publish", "direct_publish"]);
export type AccountTier = z.infer<typeof AccountTier>;
export const AccountLogin = z.enum(["none", "valid", "expired"]);
export type AccountLogin = z.infer<typeof AccountLogin>;
// 一次登录没成，账号本身的 login 不变：window_failed 是登录页出错或没了，timed_out 是到点没登上。
// 人在画面上点放弃不算没成，电脑不报。
export const LoginFailure = z.enum(["window_failed", "timed_out"]);
export type LoginFailure = z.infer<typeof LoginFailure>;
// 点一次「打开登录窗口」算一次尝试，号由页面在点击时取好带进请求体，卡片一开就认它；
// 控制面原样写进 browser_login，电脑经 login_state 原样带回。页面取的号只收一段安全的名字，控制面在边界挡。
// 登上是账号的事实，不用认尝试；没成只属于某一次尝试，旧尝试的失败不能盖掉新的。
export const LoginAttemptId = dirId("LoginAttemptId");
export type LoginAttemptId = z.infer<typeof LoginAttemptId>;
// 账号上最近一次登录没成。login_failed 推送过去了就没了，页面刷新、换设备或当时没开着都靠这个还看得到；登上就清掉。
export const LastLoginFailure = z.object({ reason: LoginFailure, at: Timestamp });
export type LastLoginFailure = z.infer<typeof LastLoginFailure>;
// 授权页加上 media.write 之前连的号没有它，
// 令牌活着、发字照常，只是传不了图。不并进 login：login 管的是令牌死没死，发字和可直接发布档都按它放行。
export const AccountScope = z.enum(["media.write"]);
export type AccountScope = z.infer<typeof AccountScope>;

export const Account = z.object({
  id: AccountId,
  ownerId: UserId,
  computerId: ComputerId,
  platform: Platform,
  via: PublishVia,
  handle: z.string().min(1).max(100).nullable(),
  tier: AccountTier,
  login: AccountLogin,
  // login 最近一次变的时刻。建占位时等于 createdAt，今天页的过期卡按它写「什么时候过期的」。
  loginChangedAt: Timestamp,
  lastLoginFailure: LastLoginFailure.nullable(),
  missingScope: AccountScope.nullable(),
  createdAt: Timestamp,
});
export type Account = z.infer<typeof Account>;

// missing_scope 是授权没给要的权限，重新连一次就好；forbidden 是平台拒了这一条（内容重复、不合规则），账号没事；
// media_failed 是图传上去了平台没处理成。
export const PublishFailureReason = z.enum([
  "login_expired",
  "missing_scope",
  "forbidden",
  "media_failed",
  "page_changed",
  "paused",
  "error",
]);
export type PublishFailureReason = z.infer<typeof PublishFailureReason>;
// 电脑上的发布器报得出的那几种。另外三种只出在控制面走接口发的时候，缺的范围和凭据代际都在控制面手上。
export const ComputerPublishFailure = PublishFailureReason.extract([
  "login_expired",
  "page_changed",
  "paused",
  "error",
]);
export type ComputerPublishFailure = z.infer<typeof ComputerPublishFailure>;

export const PUBLISH_ATTEMPT_MS = 10 * 60_000;
export const DraftSubmitRequest = z.object({ attempt: Timestamp });
export const DraftStatus = z.enum([
  "pending",
  "approved",
  "publishing",
  "submitting",
  "unconfirmed",
  "published",
  "returned",
  "failed",
]);
export type DraftStatus = z.infer<typeof DraftStatus>;
export const SCHEDULABLE_DRAFT_STATUSES = ["pending", "approved"] as const satisfies readonly DraftStatus[];
export type SchedulableDraftStatus = (typeof SCHEDULABLE_DRAFT_STATUSES)[number];
export type NonSchedulableDraftStatus = Exclude<DraftStatus, SchedulableDraftStatus>;
export function isSchedulableDraftStatus(status: DraftStatus): status is SchedulableDraftStatus {
  return status === "pending" || status === "approved";
}
export const DraftKind = z.enum(["post", "reply"]);
export type DraftKind = z.infer<typeof DraftKind>;

export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const AttachmentMime = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type AttachmentMime = z.infer<typeof AttachmentMime>;
export const AttachmentSha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const DraftImage = z.preprocess(
  (value) => (value !== null && typeof value === "object" && !("kind" in value) ? { ...value, kind: "path" } : value),
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("path"), path: z.string().min(1), sha256: AttachmentSha256 }).strict(),
    z
      .object({
        kind: z.literal("attachment"),
        attachmentId: AttachmentId,
        sha256: AttachmentSha256,
        mime: AttachmentMime,
      })
      .strict(),
  ]),
);
export type DraftImage = z.infer<typeof DraftImage>;

export const GithubTarget = z
  .object({ repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), as: z.enum(["issue", "discussion"]) })
  .strict();
export type GithubTarget = z.infer<typeof GithubTarget>;

export const ReplyTarget = z
  .object({ url: z.string().url(), author: z.string().min(1).max(100), quote: z.string().max(2000) })
  .strict();
export type ReplyTarget = z.infer<typeof ReplyTarget>;

export const DraftContent = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("post"),
      title: z.string().min(1).max(100).nullable(),
      text: z.string().min(1).max(10_000),
      images: z.array(DraftImage).max(MAX_DRAFT_IMAGES),
      github: GithubTarget.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reply"),
      text: z.string().min(1).max(10_000),
      images: z.array(DraftImage).max(MAX_DRAFT_IMAGES),
      replyTo: ReplyTarget,
    })
    .strict(),
]);
export type DraftContent = z.infer<typeof DraftContent>;

export const DraftEdit = z.object({ before: z.string(), after: z.string(), at: Timestamp }).strict();
export type DraftEdit = z.infer<typeof DraftEdit>;

/** Bot 经中枢改稿的请求体。Bot 和群取自车道围栏头，不在这里带。 */
export const DraftEditRequest = z.object({ runId: RunId, content: DraftContent }).strict();
export type DraftEditRequest = z.infer<typeof DraftEditRequest>;

export const Draft = z.object({
  id: DraftId,
  groupId: GroupId,
  botId: BotId.nullable(),
  planId: ContentPlanId.nullable(),
  accountId: AccountId,
  platform: Platform,
  content: DraftContent,
  scheduledAt: Timestamp.nullable(),
  status: DraftStatus,
  edits: z.array(DraftEdit).max(50),
  failure: PublishFailureReason.nullable(),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type Draft = z.infer<typeof Draft>;

export const ContentPlanStatus = z.enum(["pending", "approved", "returned"]);
export type ContentPlanStatus = z.infer<typeof ContentPlanStatus>;

export const ContentPlan = z.object({
  id: ContentPlanId,
  groupId: GroupId,
  botId: BotId.nullable(),
  title: z.string().min(1).max(60),
  status: ContentPlanStatus,
  draftIds: z.array(DraftId).min(1).max(20),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type ContentPlan = z.infer<typeof ContentPlan>;

export const Publication = z.object({
  id: PublicationId,
  draftId: DraftId.nullable(),
  groupId: GroupId.nullable(),
  accountId: AccountId.nullable(),
  platform: Platform,
  url: z.string().url(),
  publishedAt: Timestamp,
});
export type Publication = z.infer<typeof Publication>;

/** stuck 专给电脑掉线：每人一条、不在线时暂存。别的「没办成、要你处理」用 failed，照普通通知走。 */
export const NotifyKind = z.enum(["confirm", "result", "stuck", "failed", "unconfirmed"]);
export type NotifyKind = z.infer<typeof NotifyKind>;
export const Notice = z
  .object({ kind: NotifyKind, text: z.string().min(1).max(200), groupId: GroupId.nullable(), at: Timestamp })
  .strict();
export type Notice = z.infer<typeof Notice>;

export const Trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), expr: z.string() }),
  z.object({ kind: z.literal("webhook"), token: z.string() }),
]);
export const OnFailure = z.enum(["stop_and_tell", "retry_next_time"]);
export type OnFailure = z.infer<typeof OnFailure>;
export type Trigger = z.infer<typeof Trigger>;
// 触发那一刻就落一条 running 的记录，收尾时改成另外三种之一。运行途中控制面重启，记录就停在 running，
// 用户看得到「这次没跑完」，比收尾时才落记录、跑挂了就没痕迹要强。
export const RoutineRunStatus = z.enum(["running", "ok", "failed", "stopped"]);
export type RoutineRunStatus = z.infer<typeof RoutineRunStatus>;

export const RoutineRun = z.object({
  startedAt: Timestamp,
  status: RoutineRunStatus,
  note: z.string(),
  // 用户什么时候看过这次的结果（打开过结果所在的群或项目页，D3）。连续三次都没看过，例行自己停。
  seenAt: Timestamp.nullable(),
});
export type RoutineRun = z.infer<typeof RoutineRun>;

export const Routine = z.object({
  id: RoutineId,
  botId: BotId,
  groupId: GroupId.nullable(),
  purpose: ModelPurpose,
  name: z.string().min(1),
  instruction: z.string(),
  triggers: z.array(Trigger),
  timezone: TimeZone.default(DEFAULT_TIMEZONE),
  onFailure: OnFailure,
  state: RoutineState,
  boundary: RoutineBoundary,
  // 要不要在首页「接下来」里露出。
  onToday: z.boolean(),
  runs: z.array(RoutineRun).max(MAX_ROUTINE_RUNS),
});
export type Routine = z.infer<typeof Routine>;

// Bot 在单聊里当场记下的一条偏好（D10）。private 的默认不进分享包；sourceMessageId 是它从哪句话记的。
export const Preference = z.object({
  id: PreferenceId,
  botId: BotId,
  text: z.string().min(1).max(200),
  sourceMessageId: MessageId.nullable(),
  private: z.boolean(),
  createdAt: Timestamp,
});
export type Preference = z.infer<typeof Preference>;

// 品牌手册属于全队，一个用户一本。Bot 不能直接改，只有你批过的草稿改动自动追加进 edits（D8）。
// version 每次写入加一，运行器靠它判断要不要重送。
export const BrandEdit = z.object({ draftId: DraftId, before: z.string(), after: z.string(), at: Timestamp }).strict();
export type BrandEdit = z.infer<typeof BrandEdit>;
export const BrandBook = z.object({
  facts: z.string(),
  voice: z.string(),
  taboo: z.string(),
  // 本机一个文件夹，设了就给它建一条本机读授权（D9）。
  assetsDir: z.string().min(1).nullable(),
  edits: z.array(BrandEdit).max(50),
  version: z.number().int().nonnegative(),
  updatedAt: Timestamp,
});
export type BrandBook = z.infer<typeof BrandBook>;

// 用量是账，Bot 或群删了账要留着，所以这两个归属可空。
export const UsageRecord = z.object({
  runId: RunId,
  botId: BotId.nullable(),
  groupId: GroupId.nullable(),
  startedAt: Timestamp,
  endedAt: Timestamp,
  steps: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  amount: z.number(),
});
export type UsageRecord = z.infer<typeof UsageRecord>;
