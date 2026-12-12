import {
  Account,
  type ComputerKind,
  type ComputerStatus,
  Approval,
  Bot,
  ContentPlan,
  Draft,
  Group,
  Grant,
  Handoff,
  Message,
  Publication,
  Routine,
  Settings,
  Skill,
  ToolConnection,
  TopicTask,
  User,
  type BotHue,
} from "@baize/shared";

export type ApprovalDecision = "approved" | "rejected";

export const MOCK_EMAIL = "chen@baize.dev";
export const MOCK_PASSWORD = "baize-dev";

const T0 = Date.parse("2026-09-18T01:00:00.000Z");
export const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

export const ranAt = (daysAgo: number): string => {
  const day = new Date();
  day.setDate(day.getDate() - daysAgo);
  day.setHours(9, 0, 0, 0);
  return new Date(Math.min(day.getTime(), Date.now() - 60_000)).toISOString();
};

let counter = 0;
export const nextSuffix = () => `${(counter += 1)}`;
export const resetSuffix = (): void => {
  counter = 0;
};

export const user: User = User.parse({
  id: "usr_chen",
  name: "陈默",
  email: MOCK_EMAIL,
  createdAt: at(0),
});

export const bots = new Map<string, Bot>();
export const groups = new Map<string, Group>();
export const tasks = new Map<string, TopicTask>();
// 和控制面同一套口径：勾选时刻不在 TopicTask 上，按任务 id 存「文字 → 勾上的时刻」，种子里本来就勾着的不记。
export const checkedAt = new Map<string, Map<string, string>>();
export const groupIdByBotId = new Map<string, string>();
export const messagesByGroupId = new Map<string, Message[]>();
export const approvals = new Map<string, Approval>();
export const grants = new Map<string, Grant>();
export const drafts = new Map<string, Draft>();
export const plans = new Map<string, ContentPlan>();
export const accounts = new Map<string, Account>();
// 电脑在不在线。没有记录就是在线；控制面判 409 看的是电脑代理连没连着，mock 拿这张表代替。
export const computerStatus = new Map<string, ComputerStatus>();
// 测试摘掉的电脑，电脑表里不再列。造「只有一台远程电脑」用，seed 重置时放回来。
export const removedComputers = new Set<string>();
// 每个群里每个 Bot 选的电脑，键是「群/Bot」。没有记录就是没选过，走默认。
export const computerChoices = new Map<string, ComputerKind>();
// 还没跑完的那几轮各自开跑时在哪台上，键同上。控制面取最近开跑的那条，这里按插入顺序取最后一条。
export const runsOnComputer = new Map<string, Map<symbol, ComputerKind>>();
// 每个账号最近一次点「打开登录窗口」发出的尝试号，测试入口报失败时不带号就默认是它。
export const loginAttempts = new Map<string, string>();
export const publications = new Map<string, Publication>();
export const handoffs = new Map<string, Handoff>();
export const routines = new Map<string, Routine>();
export const skills = new Map<string, Skill>();
export const tools = new Map<string, ToolConnection>();

export const settings: { current: Settings } = {
  current: Settings.parse({ theme: "system", notify: true, dndFrom: "22:00", dndTo: "08:00", budget: null }),
};

export const isTeamGroup = (group: Group): boolean => group.kind === "team";

const FIRST_TASK_NUMBER = 2481;
let lastTaskNumber = FIRST_TASK_NUMBER;
export const nextTaskNumber = (): string => {
  lastTaskNumber += 1;
  return `T-${lastTaskNumber}`;
};
export const resetTaskNumber = (): void => {
  lastTaskNumber = FIRST_TASK_NUMBER;
};

export const TEAM_GROUP_ID = "grp_order";
export const TEAM_TASK_ID = "tsk_order";
export const TEAM_BOT_IDS = ["bot_service", "bot_sales", "bot_buy"];
export const TEAM_CHECKLIST = [
  "查 X3 库存与排产，确认 200 台的交付节奏",
  "出 200 台 X3 的报价单",
  "跟 Lisa 确认交期和付款方式",
  "报价发出去之前找陈默点头",
  "订单录进 ERP，交期同步给客户",
];

export const taskNumber = (): string => `T-${FIRST_TASK_NUMBER}`;

let generation = 0;
export const currentGeneration = (): number => generation;
export const advanceGeneration = (): void => {
  generation += 1;
};

export const groupRunGenerations = new Map<string, number>();
export const activeGroupRuns = new Map<string, number>();

export const groupGeneration = (groupId: string): number => groupRunGenerations.get(groupId) ?? 0;
export const bumpGroupGeneration = (groupId: string): number => {
  const next = groupGeneration(groupId) + 1;
  groupRunGenerations.set(groupId, next);
  return next;
};

export const waiters = new Map<string, (decision: ApprovalDecision) => void>();
export const handoffWaiters = new Map<string, { readonly groupId: string; readonly wake: () => void }>();
export const handoffAcceptance: { automatic: boolean } = { automatic: true };

export const HUES: BotHue[] = ["coral", "tangerine", "lime", "mint", "sky", "violet", "pink"];
