import { BotId, GroupId, RoutineId, type Routine, type RunId, type UserId } from "@baize/shared";
import { eq } from "drizzle-orm";
import { log } from "../log.js";
import type { Db } from "../db/client.js";
import { runs } from "../db/schema.js";
import type { NoticePublisher } from "../notifications.js";
import type { AgentHub } from "../agent/hub.js";
import { dispatchUserMessage, type DispatchOutcome } from "../agent/dispatch.js";
import { SELECTION_FAILURE } from "../agent/computer-selection.js";
import type { GroupTurns } from "../agent/group-turn.js";
import { continuesAfter } from "../agent/continuation.js";
import { appendMessage, type Tx } from "../repo/messages.js";
import { isOverBudget } from "../repo/usage.js";
import {
  autoPauseIfUnseen,
  chargeRoutineRun,
  failRoutineRun,
  loadRoutine,
  noteRoutineRun,
  openRoutineRun,
  pushRoutineUpdated,
  routineRunOfRun,
  settleRoutineRun,
  trimRoutineRuns,
  type RoutineRow,
  type RoutineRunRef,
  type RunOrigin,
} from "../repo/routines.js";
import type { PushHub } from "../ws/hub.js";

export type RoutineDeps = {
  readonly db: Db;
  readonly push: PushHub;
  readonly agents: AgentHub;
  readonly groupTurns: GroupTurns;
  readonly notifications: NoticePublisher;
};

/**
 * 派活那一步就没成，群里已经有一句为什么，运行记录不该停在「运行中」。
 * 选不到电脑的原因和群里那句同源，运行记录只留原因，不补跑。
 */
function notDispatchedSettlement(outcome: Exclude<DispatchOutcome, { kind: "sent" }>): {
  readonly status: "stopped" | "failed";
  readonly note: string;
} {
  switch (outcome.kind) {
    case "cancelled":
      return { status: "stopped", note: DISPATCH_CANCELLED_NOTE };
    case "unplaced":
      return { status: "failed", note: `${SELECTION_FAILURE[outcome.reason].why}，没跑起来` };
    case "no_target":
      return { status: "failed", note: "群里没有能派的 Bot，没跑起来" };
    case "failed":
      return { status: "failed", note: DISPATCH_FAILED_NOTE };
  }
}
export const WAITING_APPROVAL_NOTE = "1 条等你点头";
export const RETRY_NEXT_TIME_NOTE = "等你点头，下次照常跑";
export const EXPIRED_APPROVAL_NOTE = "审批已失效";
export const DISPATCH_FAILED_NOTE = "派活出错，没跑起来";
export const DISPATCH_CANCELLED_NOTE = "派活前回合已停止，没跑起来";

/**
 * 跑一次例行任务。到点触发、webhook、试跑走的都是这一条路。
 *
 * 一次运行等同于归属人发了一条消息：带群号的发进那个群（项目的例行），不带的发进这个 Bot 的单 Bot 群。
 * 只落一条正文是 `instruction` 的 user 消息，带上例行的名字让界面标出是例行发的，
 * 然后走现有的 `dispatchUserMessage`，只派给例行所属的 Bot：项目群换了首席，主助理的周一计划也还是主助理排。
 * 运行器和电脑代理因此不用认识例行任务，没有新报文。
 *
 * 运行记录和这条消息在一个事务里落，事务开头 openRoutineRun 锁住执行者并重读：调用方手里的 `row` 是扫到时的样子，
 * 派发按重读到的执行者和群，自动触发还按重读到的状态决定跑不跑。记录落了之后派发抛错也要收尾，不能留 running，
 * 收尾和别的收尾一样要过三次没人看的判断、推一次快照，再把错往外抛。
 * 回 null 是例行没了，或者自动触发撞上它刚停下。
 */
export async function runRoutine(
  deps: RoutineDeps,
  ownerId: UserId,
  row: RoutineRow,
  at: Date,
  origin: RunOrigin,
): Promise<Routine | null> {
  // D13：超预算只停自动触发（到点和 webhook），试跑是用户当面点的，照跑。记一条 stopped 让他看得到为什么没跑，
  // 不改例行状态，这条也不算进三次没人看（autoPauseIfUnseen 按 note 排除）：下个月或者调高预算后它接着按点跑。
  const mode = origin !== "trial" && (await isOverBudget(deps.db, ownerId, at)) ? "over_budget" : "dispatch";
  const opened = await deps.db.transaction(async (tx) => {
    const run = await openRoutineRun(tx, row.id, at, origin, mode);
    if (run === null || run === "stopped") return run;
    const instruction = await appendMessage(tx, run.groupId, {
      kind: "user",
      text: run.row.instruction,
      routine: { name: run.row.name },
    });
    return { ...run, instruction };
  });
  if (opened === null) return null;
  if (opened === "stopped") {
    await trimRoutineRuns(deps.db, row.id);
    const loaded = await loadRoutine(deps.db, RoutineId.parse(row.id));
    if (loaded === null) return null;
    deps.push.push(loaded.ownerId, { type: "routine_updated", routine: loaded.routine });
    return loaded.routine;
  }
  const { groupId, row: current } = opened;
  deps.push.push(ownerId, { type: "message", message: opened.instruction });

  const outcome = await dispatchUserMessage(deps, ownerId, groupId, opened.instruction, {
    routineRunId: opened.id,
    purpose: current.purpose,
    botId: BotId.parse(current.botId),
    routine: { routineId: RoutineId.parse(row.id), boundary: current.boundary },
  }).catch(async (error: unknown) => {
    await settleRoutineRun(deps.db, opened.id, "failed", DISPATCH_FAILED_NOTE);
    await pushRoutineUpdated(deps, row.id);
    throw error;
  });
  if (outcome.kind !== "sent") {
    const settled = notDispatchedSettlement(outcome);
    await settleRoutineRun(deps.db, opened.id, settled.status, settled.note);
    await autoPauseIfUnseen(deps.db, row.id);
  }
  // 用户自己发的消息派不出去，群里那句 system 他当场看得到；例行任务没人在看，才要找他。
  if (outcome.kind === "unplaced") {
    await deps.notifications.publish(ownerId, {
      kind: "stuck",
      text: `例行任务「${current.name}」没跑：${SELECTION_FAILURE[outcome.reason].why}`,
      groupId,
    });
  }

  // 活已经派出去了，裁剪失败往外抛的话试跑和 webhook 回 500，平台一重试就重复派活。只是多留几条，下次裁剪收回。
  await trimRoutineRuns(deps.db, row.id).catch((error: unknown) => {
    log.error("例行任务裁剪运行记录出错", { routineId: row.id, err: error });
  });
  const loaded = await loadRoutine(deps.db, RoutineId.parse(row.id));
  if (loaded === null) return null;
  deps.push.push(loaded.ownerId, { type: "routine_updated", routine: loaded.routine });
  return loaded.routine;
}

/**
 * 活跑完了。还在跑的记成 ok，已经停下等点头的保持 stopped，两种都在 note 后面缀上这次花费；
 * 后面还有接续的只缀花费，等接续那一轮收尾。回 null 说明这个 run 不是例行任务派的。
 * 在 run_done 的结账事务里记：note 是往后缀的，自身不幂等，只记一次靠这个事务的 claimCharge。
 * 推送留给调用方在提交之后做（pushRoutineUpdated），事务回滚了页面不能先看到「ok · ¥0.60」。
 */
export async function chargeRoutineRunIn(tx: Tx, runId: RunId, amount: number): Promise<RoutineRunRef | null> {
  const ref = await routineRunOfRun(tx, runId);
  if (ref === null) return null;
  await chargeRoutineRun(tx, ref.routineRunId, `¥${amount.toFixed(2)}`, await continuesAfter(tx, runId));
  return ref;
}

/**
 * 单条 run 出错（不带 runId 的报错、审批过期）记例行失败。还欠着接续的不记：活换到另一台电脑接着做，
 * 结局由链尾定，和 abandonRun 一样。先锁 run 行再看标记，和请求换电脑同一把锁，判完不欠之后标记立不起来。
 * 这一次真把记录改成 failed 的才弹一条：例行做完不弹，没做成的得让人知道。
 */
export async function failRoutineRunOf(deps: RoutineDeps, runId: RunId, reason: string): Promise<void> {
  const failed = await deps.db.transaction(async (tx) => {
    const [run] = await tx.select({ groupId: runs.groupId }).from(runs).where(eq(runs.id, runId)).for("no key update");
    const ref = await routineRunOfRun(tx, runId);
    if (ref === null || (await continuesAfter(tx, runId))) return null;
    const routineId = await failRoutineRun(tx, ref.routineRunId, reason);
    return routineId === null ? null : { routineId, name: ref.name, groupId: run?.groupId ?? null };
  });
  await pushRoutineUpdated(deps, failed?.routineId ?? null);
  if (failed === null) return;
  const loaded = await loadRoutine(deps.db, RoutineId.parse(failed.routineId));
  if (loaded === null) return;
  await deps.notifications.publish(loaded.ownerId, {
    kind: "failed",
    text: `例行任务「${failed.name}」没做成：${reason}`,
    groupId: failed.groupId === null ? null : GroupId.parse(failed.groupId),
  });
}

/**
 * 运行途中出现审批。`stop_and_tell` 就地停下，用户在运行记录里看得到是卡在点头上；
 * `retry_next_time` 只补一句话，活照旧挂着等点头，下一个时刻照常再跑一次。
 */
export async function holdRoutineRunOf(deps: RoutineDeps, runId: RunId): Promise<void> {
  const ref = await routineRunOfRun(deps.db, runId);
  if (ref === null) return;
  const changed =
    ref.onFailure === "stop_and_tell"
      ? await settleRoutineRun(deps.db, ref.routineRunId, "stopped", WAITING_APPROVAL_NOTE)
      : await noteRoutineRun(deps.db, ref.routineRunId, RETRY_NEXT_TIME_NOTE);
  await pushRoutineUpdated(deps, changed);
}
