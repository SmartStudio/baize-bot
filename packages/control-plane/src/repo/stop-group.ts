import { BotId, type Approval, type ComputerId, type GroupId, type Message, RunId, type UserId } from "@baize/shared";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { cancelGroupLanes, lockLaneComputers } from "../agent/place-run.js";
import type { Db } from "../db/client.js";
import { agentOutbox, approvals, groupMembers, groups, handoffs, messages, pokerTables, runs } from "../db/schema.js";
import { appendMessage, failRunningToolCalls, messageVisibleTo, settleStreamingText, type Tx } from "./messages.js";
import { settleRoutineRun } from "./routines.js";
import { toApproval } from "./rows.js";
import { exclusiveBotRunsLock, lockOwner, lockSettlement } from "./runs.js";

export const GROUP_STOPPED_NOTE = "已手动停止当前回合";

export type StopGroupResult =
  | {
      readonly kind: "stopped";
      readonly stopped: boolean;
      readonly cancelComputers: readonly ComputerId[];
      readonly endedRunIds: readonly RunId[];
      readonly expired: readonly Approval[];
      readonly failedTools: readonly Message[];
      readonly settled: readonly Message[];
      readonly notice: Message | null;
      readonly routineIds: readonly string[];
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "poker_table" };

/**
 * 一键停止群聊当前回合：在同一事务里按全仓库统一的锁序取消道并推进 epoch、收尾开着/欠接续的 run、
 * 撤回未发送的 outbox prompt、清掉排队交接与换电脑接续标记、过期挂着的审批，并落一条系统提示。
 */
export async function stopGroup(
  db: Db,
  ownerId: UserId,
  groupId: GroupId,
  options?: { readonly hadActiveTurn?: boolean },
): Promise<StopGroupResult> {
  return db.transaction(async (tx): Promise<StopGroupResult> => {
    await lockOwner(tx, ownerId, "shared");
    const [group] = await tx
      .select({ archivedAt: groups.archivedAt })
      .from(groups)
      .where(and(eq(groups.id, groupId), eq(groups.ownerId, ownerId)));
    if (group === undefined || group.archivedAt !== null) return { kind: "not_found" };

    const members = await tx
      .select({ botId: groupMembers.botId })
      .from(groupMembers)
      .where(eq(groupMembers.groupId, groupId))
      .orderBy(asc(groupMembers.botId));
    if (members.length === 0) return { kind: "not_found" };

    const [table] = await tx
      .select({ groupId: pokerTables.groupId })
      .from(pokerTables)
      .where(eq(pokerTables.groupId, groupId))
      .limit(1);
    if (table !== undefined) return { kind: "poker_table" };

    const botIds = members.map((member) => BotId.parse(member.botId));
    for (const botId of botIds) await exclusiveBotRunsLock(tx, botId);
    await lockLaneComputers(tx, ownerId);

    const openBotRows = await tx
      .selectDistinct({ botId: runs.botId })
      .from(runs)
      .where(and(eq(runs.groupId, groupId), isNull(runs.endedAt), isNotNull(runs.botId)));
    const activeBotIds = openBotRows.flatMap((row) => (row.botId === null ? [] : [BotId.parse(row.botId)]));
    const cancelComputers = await cancelGroupLanes(tx, groupId, activeBotIds);

    for (const botId of botIds) await lockSettlement(tx, groupId, botId);

    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.groupId, groupId), or(isNull(runs.chargedAt), eq(runs.continueRequested, true))))
      .orderBy(asc(runs.id))
      .for("update");

    const clearedContinuations = await tx
      .update(runs)
      .set({ continueRequested: false })
      .where(and(eq(runs.groupId, groupId), eq(runs.continueRequested, true)))
      .returning({ id: runs.id, routineRunId: runs.routineRunId, endedAt: runs.endedAt });

    const stoppedAt = sql<Date>`now()`;
    const ended = (
      await tx
        .update(runs)
        .set({ endedAt: stoppedAt, chargedAt: stoppedAt })
        .where(and(eq(runs.groupId, groupId), isNull(runs.endedAt)))
        .returning({ id: runs.id, botId: runs.botId, routineRunId: runs.routineRunId })
    ).toSorted((a, b) => a.id.localeCompare(b.id));

    const endedRunIds = ended.map((row) => RunId.parse(row.id));
    if (endedRunIds.length > 0) {
      await tx.delete(agentOutbox).where(inArray(agentOutbox.runId, [...endedRunIds]));
    }

    const droppedHandoffs = await tx
      .update(handoffs)
      .set({ queued: false })
      .where(and(eq(handoffs.groupId, groupId), eq(handoffs.queued, true)))
      .returning({ id: handoffs.id });

    const expired = (
      await tx
        .update(approvals)
        .set({ status: "expired" })
        .where(and(eq(approvals.groupId, groupId), eq(approvals.status, "pending")))
        .returning()
    ).map(toApproval);

    const failedTools: Message[] = [];
    for (const runId of endedRunIds) {
      failedTools.push(...(await failRunningToolCalls(tx, groupId, runId)));
    }

    const settled: Message[] = [];
    const seenBots = new Set<string>();
    for (const row of ended) {
      if (row.botId === null || seenBots.has(row.botId)) continue;
      seenBots.add(row.botId);
      settled.push(...(await settleStreamingText(tx, groupId, BotId.parse(row.botId), RunId.parse(row.id))));
    }

    const routineRunIds = new Set<string>();
    for (const row of ended) {
      if (row.routineRunId !== null) routineRunIds.add(row.routineRunId);
    }
    for (const row of clearedContinuations) {
      if (row.routineRunId !== null) routineRunIds.add(row.routineRunId);
    }
    const routineIds: string[] = [];
    for (const routineRunId of routineRunIds) {
      const routineId = await settleRoutineRun(tx, routineRunId, "stopped", GROUP_STOPPED_NOTE);
      if (routineId !== null) routineIds.push(routineId);
    }

    const stopped =
      options?.hadActiveTurn === true ||
      endedRunIds.length > 0 ||
      clearedContinuations.length > 0 ||
      droppedHandoffs.length > 0 ||
      expired.length > 0;
    const notice = stopped
      ? await appendMessage(tx, groupId, { kind: "system", text: GROUP_STOPPED_NOTE }, null, stoppedAt)
      : null;

    return {
      kind: "stopped",
      stopped,
      cancelComputers,
      endedRunIds,
      expired,
      failedTools,
      settled,
      notice,
      routineIds: [...new Set(routineIds)],
    };
  });
}

/**
 * 判断这条 run 是否已被 `/stop`（或与停止同一事务时刻落下的停跑提示）终止。
 * 通过 `FOR SHARE` 锁住 runs 行：若 `/stop` 事务尚未提交则等待它提交后再读快照；
 * 若已进入 `run_done` 正常确认上下文（`contextConfirmedAt !== null`）或仍未结束（`endedAt === null`），快速返回 false，不影响正常收尾后迟到的可靠帧。
 */
export async function isRunStopped(db: Db | Tx, runId: RunId, groupId: GroupId): Promise<boolean> {
  const [run] = await db
    .select({ endedAt: runs.endedAt, contextConfirmedAt: runs.contextConfirmedAt })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("share");
  if (run === undefined || run.endedAt === null || run.contextConfirmedAt !== null) return false;
  const [notice] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.groupId, groupId),
        messageVisibleTo({ kind: "user" }),
        sql`${messages.createdAt} = (SELECT ${runs.endedAt} FROM ${runs} WHERE ${runs.id} = ${runId})`,
        sql`${messages.body} ->> 'kind' = 'system'`,
        sql`${messages.body} ->> 'text' = ${GROUP_STOPPED_NOTE}`,
      ),
    )
    .limit(1);
  return notice !== undefined;
}
