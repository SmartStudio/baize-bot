import { log } from "../log.js";
import type { Db } from "../db/client.js";
import type { NoticePublisher } from "../notifications.js";
import type { AgentHub } from "../agent/hub.js";
import type { GroupTurns } from "../agent/group-turn.js";
import { advanceCronTrigger, listCronRoutines, type OwnedRoutine, type RoutineRow } from "../repo/routines.js";
import type { PushHub } from "../ws/hub.js";
import { dueMoment } from "./cron.js";
import { runRoutine } from "./run.js";

/** 单实例，每 30 秒扫一遍。判定按 cron 时刻算，不按扫描间隔算，扫得勤一点只是让它准时一点。 */
export const SCAN_INTERVAL_MS = 30_000;

export type SchedulerOptions = {
  readonly db: Db;
  readonly push: PushHub;
  readonly agents: AgentHub;
  readonly groupTurns: GroupTurns;
  readonly notifications: NoticePublisher;
  /** 测试注进来一个自己说了算的时钟。不给就是真实时间。 */
  readonly now?: () => Date;
  readonly intervalMs?: number;
};

/**
 * 例行任务的 cron 调度器。
 *
 * 到点判定是「上次触发之后到现在之间存在一个 cron 时刻」，触发时在同一条 UPDATE 里把 `lastFiredAt`
 * 推到那个时刻并以旧值做条件，所以两个进程同时扫也只发一次。
 *
 * 停机期间错过的时刻不补跑：一段空窗里存在几个 cron 时刻都只跑最晚的那一个。
 * 新触发器从写入时刻起算。只给旧数据中没有游标的触发器补基准。
 */
export class RoutineScheduler {
  readonly #options: SchedulerOptions;
  readonly #now: () => Date;
  #timer: NodeJS.Timeout | null = null;

  constructor(options: SchedulerOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
  }

  async start(): Promise<void> {
    await this.#baseline();
    const timer = setInterval(() => {
      void this.tick().catch((error: unknown) => log.error("扫例行任务出错", { err: error }));
    }, this.#options.intervalMs ?? SCAN_INTERVAL_MS);
    timer.unref();
    this.#timer = timer;
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** 扫一遍。一条例行任务出错不连累别的，所以每条各自兜住。 */
  async tick(): Promise<void> {
    const now = this.#now();
    for (const owned of await listCronRoutines(this.#options.db)) {
      try {
        await this.#fireDue(owned, now);
      } catch (error) {
        log.error("例行任务触发出错", { routineId: owned.row.id, err: error });
      }
    }
  }

  async #baseline(): Promise<void> {
    const now = this.#now();
    for (const owned of await listCronRoutines(this.#options.db)) {
      await alignUnfired(this.#options.db, owned.row, now);
    }
  }

  async #fireDue({ row, ownerId }: OwnedRoutine, now: Date): Promise<void> {
    await alignUnfired(this.#options.db, row, now);
    for (const [index, trigger] of row.triggers.entries()) {
      if (trigger.kind !== "cron" || trigger.lastFiredAt === null) continue;
      const due = dueMoment(trigger.expr, new Date(trigger.lastFiredAt), now, row.timezone);
      if (due === null) continue;
      if (row.state !== "on") {
        await advanceCronTrigger(this.#options.db, row.id, index, trigger, due);
        continue;
      }
      await runRoutine(this.#options, ownerId, row, due, { index, trigger });
    }
  }
}

/** 从没触发过的 cron 触发器对齐到现在。对齐不算触发，这一轮扫描里它就跳过去了。 */
async function alignUnfired(db: Db, row: RoutineRow, now: Date): Promise<void> {
  for (const [index, trigger] of row.triggers.entries()) {
    if (trigger.kind !== "cron" || trigger.lastFiredAt !== null) continue;
    await advanceCronTrigger(db, row.id, index, trigger, now);
  }
}
