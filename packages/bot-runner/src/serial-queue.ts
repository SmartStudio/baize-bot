export interface SerialQueueOptions {
  readonly priority?: number;
}

interface Entry<T> {
  readonly value: T;
  readonly priority: number;
  readonly operation: () => Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly settled: Promise<void>;
  readonly finishSettled: () => void;
  onDiscard: (() => void) | null;
}

export class SerialQueue<T> {
  private active: Entry<T> | null = null;
  private readonly queued: Entry<T>[] = [];
  private readonly discarded: Entry<T>[] = [];
  private drainScheduled = false;

  enqueue(value: T, operation: () => Promise<void>, options?: SerialQueueOptions): Promise<void> {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    let finishSettled!: () => void;
    const settled = new Promise<void>((done) => {
      finishSettled = done;
    });
    this.queued.push({
      value,
      priority: options?.priority ?? 0,
      operation,
      resolve,
      reject,
      settled,
      finishSettled,
      onDiscard: null,
    });
    this.scheduleDrain();
    return completion;
  }

  find(predicate: (value: T) => boolean): { readonly phase: "queued" | "running"; readonly value: T } | null {
    if (this.active !== null && predicate(this.active.value)) {
      return { phase: "running", value: this.active.value };
    }
    for (const entry of this.queued) {
      if (predicate(entry.value)) return { phase: "queued", value: entry.value };
    }
    return null;
  }

  discard(predicate: (value: T) => boolean, onDiscard?: (value: T) => void): readonly T[] {
    const removed: T[] = [];
    let index = 0;
    try {
      while (index < this.queued.length) {
        const entry = this.queued[index];
        if (entry === undefined || !predicate(entry.value)) {
          index += 1;
          continue;
        }
        // 命中即刻摘除，避免 predicate 在后续条目抛错时把已丢弃项同时留在 queued 和 discarded 里。
        this.queued.splice(index, 1);
        entry.onDiscard = onDiscard === undefined ? null : () => onDiscard(entry.value);
        this.discarded.push(entry);
        removed.push(entry.value);
      }
    } finally {
      if (removed.length > 0) this.scheduleDrain();
    }
    return removed;
  }

  /** 只等调用此刻已在跑或已入队（含待收尾的丢弃项）的条目，避免资源队列后来的停道对账与正在等 ready 的 prompt 互相死锁。 */
  idle(): Promise<void> {
    const pending: Promise<void>[] = [];
    if (this.active !== null) pending.push(this.active.settled);
    for (const entry of this.queued) pending.push(entry.settled);
    for (const entry of this.discarded) pending.push(entry.settled);
    if (pending.length === 0) return Promise.resolve();
    return Promise.all(pending).then(() => undefined);
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    // 微任务启动：保留与原串行链一致的异步边界，让同 tick 的二次 config 对账或排队取消在运行前生效。
    void Promise.resolve().then(() => this.drain());
  }

  private takeNextQueued(): Entry<T> | null {
    let bestIndex = -1;
    let bestPriority = -Infinity;
    for (const [index, entry] of this.queued.entries()) {
      if (bestIndex === -1 || entry.priority > bestPriority) {
        bestIndex = index;
        bestPriority = entry.priority;
      }
    }
    if (bestIndex === -1) return null;
    return this.queued.splice(bestIndex, 1)[0] ?? null;
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        for (let entry = this.discarded.shift(); entry !== undefined; entry = this.discarded.shift()) {
          try {
            entry.onDiscard?.();
            entry.resolve();
          } catch (error) {
            entry.reject(error);
          } finally {
            entry.finishSettled();
          }
        }
        const entry = this.takeNextQueued();
        if (entry === null) break;
        this.active = entry;
        try {
          await entry.operation();
          entry.resolve();
        } catch (error) {
          entry.reject(error);
        } finally {
          this.active = null;
          entry.finishSettled();
        }
      }
    } finally {
      this.drainScheduled = false;
      if (this.discarded.length > 0 || this.queued.length > 0) this.scheduleDrain();
    }
  }
}
