import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AgentToControl, UPLINK_DELIVERY, type AgentToControl as AgentMessage, type RunId } from "@baize/shared";
import { fitUplink, OversizedUplink, trimBacklog, type FittedUplink } from "./frame-limit.js";

interface StoredUplink {
  readonly seq: number;
  readonly body: Extract<AgentMessage, { type: keyof typeof UPLINK_DELIVERY }>;
}

interface OutboxState {
  readonly stream: string;
  readonly acked: number;
}

interface PendingWrite {
  readonly seq: number;
  readonly resolve: (written: StoredUplink) => void;
  readonly reject: (error: unknown) => void;
}

export interface OutboxHooks {
  readonly log?: (line: string) => void;
  /** 截不下换成报错的那个 run，控制面会替它收尾，代理这头也得停掉它。 */
  readonly dropped?: (runId: RunId) => void;
}

export interface OutboxLimits {
  readonly maxBytes: number;
  readonly trimToBytes: number;
}

const MiB = 1024 * 1024;
export const OUTBOX_LIMITS: OutboxLimits = { maxBytes: 128 * MiB, trimToBytes: 96 * MiB };

const lineBytes = (entry: StoredUplink): number => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;

/** 按线上帧的最大可能长度量：conn 和 seq 取最长的数字。 */
function fitForStream(stream: string, body: AgentMessage): FittedUplink {
  return fitUplink(body, (candidate) => ({
    type: "uplink",
    conn: Number.MAX_SAFE_INTEGER,
    stream,
    seq: Number.MAX_SAFE_INTEGER,
    body: candidate,
  }));
}

export interface ReliableTransport {
  readonly outbox: ReliableOutbox;
  readonly downlinkCursor: DownlinkCursor;
}

class TransportStateCorruption extends Error {}

function reportQuarantine(reason: string, path: string, log?: (line: string) => void): void {
  const line = `可靠传输状态${reason}，已隔离到 ${path}`;
  if (log === undefined) console.error(`[computer-agent] ${line}`);
  else log(line);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function quarantineTransportState(
  dataDir: string,
  reason: string,
  log?: (line: string) => void,
): Promise<string> {
  const agentDirectory = join(dataDir, ".agent");
  const destination = join(agentDirectory, `transport-quarantine-${randomUUID()}`);
  await mkdir(destination, { recursive: false });
  for (const name of ["computer.json", "downlink.json", "outbox"]) {
    const source = join(agentDirectory, name);
    if (await exists(source)) await rename(source, join(destination, name));
  }
  await syncDirectory(destination);
  await syncDirectory(agentDirectory);
  reportQuarantine(reason, destination, log);
  return destination;
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(contents, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}

export class ReliableOutbox {
  readonly stream: string;
  #directory: string;
  #journal: string;
  #statePath: string;
  #acked = 0;
  #next = 1;
  #durable = 0;
  #failed = false;
  #failure: unknown;
  #frames: StoredUplink[] = [];
  #writes: PendingWrite[] = [];
  #timer: NodeJS.Timeout | null = null;
  #operation: Promise<void> = Promise.resolve();
  #hooks: OutboxHooks;
  #limits: OutboxLimits;
  #bytes = 0;
  #sizes = new Map<number, number>();
  #trimmedThrough: number;
  /** 收不动期间每次 flush 都会越线，日志只在进入和回落时各打一次，期间收短的帧数攒到回落那行。 */
  #stuck: { trimmed: number } | null = null;

  private constructor(
    directory: string,
    state: OutboxState,
    frames: StoredUplink[],
    hooks: OutboxHooks,
    limits: OutboxLimits,
  ) {
    this.#hooks = hooks;
    this.#limits = limits;
    this.#directory = join(directory, state.stream);
    this.#statePath = join(directory, "state.json");
    this.stream = state.stream;
    this.#acked = state.acked;
    this.#frames = frames;
    this.#next = Math.max(state.acked, ...frames.map((frame) => frame.seq), 0) + 1;
    this.#durable = this.#next - 1;
    this.#journal = join(this.#directory, "frames.jsonl");
    this.#trimmedThrough = state.acked;
    for (const frame of frames) this.#track(frame);
  }

  static async open(
    dataDir: string,
    hooks: OutboxHooks = {},
    limits: OutboxLimits = OUTBOX_LIMITS,
  ): Promise<ReliableOutbox> {
    const directory = join(dataDir, ".agent", "outbox");
    await mkdir(directory, { recursive: true });
    await syncDirectory(dataDir);
    await syncDirectory(dirname(directory));
    const statePath = join(directory, "state.json");
    let state: OutboxState;
    try {
      const contents = await readFile(statePath, "utf8");
      let parsed: Partial<OutboxState>;
      try {
        parsed = JSON.parse(contents) as Partial<OutboxState>;
      } catch {
        throw new TransportStateCorruption("outbox state is invalid");
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.stream !== "string" ||
        parsed.stream.length === 0 ||
        !Number.isSafeInteger(parsed.acked) ||
        (parsed.acked ?? -1) < 0
      ) {
        throw new TransportStateCorruption("outbox state is invalid");
      }
      state = { stream: parsed.stream, acked: parsed.acked as number };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      state = { stream: randomUUID(), acked: 0 };
      await atomicWrite(statePath, JSON.stringify(state));
    }

    const streamDirectory = join(directory, state.stream);
    await mkdir(streamDirectory, { recursive: true });
    await syncDirectory(directory);
    const journal = join(streamDirectory, "frames.jsonl");
    let contents = "";
    try {
      contents = await readFile(journal, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const lastNewline = contents.lastIndexOf("\n");
    if (contents.length > 0 && lastNewline !== contents.length - 1) {
      const file = await open(journal, "r+");
      try {
        await file.truncate(lastNewline + 1);
        await file.sync();
      } finally {
        await file.close();
      }
      contents = contents.slice(0, lastNewline + 1);
    }

    const frames: StoredUplink[] = [];
    for (const line of contents.split("\n").filter((item) => item.length > 0)) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new TransportStateCorruption("outbox journal contains invalid JSON");
      }
      if (typeof value !== "object" || value === null || !("seq" in value) || !("body" in value)) {
        throw new TransportStateCorruption("outbox journal contains an invalid record");
      }
      const record = value as { seq: unknown; body: unknown };
      const body = AgentToControl.safeParse(record.body);
      if (
        !Number.isSafeInteger(record.seq) ||
        (record.seq as number) < 1 ||
        !body.success ||
        UPLINK_DELIVERY[body.data.type] !== "reliable"
      ) {
        throw new TransportStateCorruption("outbox journal contains an invalid frame");
      }
      // 状态文件先落盘，日志压缩可能被崩溃打断；已确认的旧行仍然合法。
      if ((record.seq as number) <= state.acked) continue;
      frames.push({ seq: record.seq as number, body: body.data });
    }
    const sortedFrames = frames.toSorted((left, right) => left.seq - right.seq);
    for (let index = 0; index < sortedFrames.length; index += 1) {
      if (sortedFrames[index]?.seq !== state.acked + index + 1)
        throw new TransportStateCorruption("outbox journal has a sequence gap");
    }
    // 旧版代理入队时不查单帧上限。超限帧不能删，控制面只认连续的序号，删了后面的帧全成缺号；
    // 原位换掉不碍去重：已处理过的序号控制面照样只回确认，没处理过的就处理换上去的这一条。
    let refitted = false;
    const fittedFrames = sortedFrames.map((frame): StoredUplink => {
      const fitted = fitForStream(state.stream, frame.body);
      if (fitted.kind === "fit" && fitted.body === frame.body) return frame;
      refitted = true;
      hooks.log?.(
        fitted.kind === "fit"
          ? `发件箱第 ${frame.seq} 帧 ${frame.body.type} 超过单帧上限，已截短`
          : `发件箱第 ${frame.seq} 帧 ${frame.body.type} 截短后仍超过单帧上限，换成一条报错`,
      );
      return { seq: frame.seq, body: fitted.kind === "fit" ? fitted.body : fitted.notice };
    });
    const outbox = new ReliableOutbox(directory, state, fittedFrames, hooks, limits);
    const rewrite = outbox.#bytes > limits.maxBytes && outbox.#trim();
    if (refitted || rewrite) await outbox.#compact();
    return outbox;
  }

  static async openForComputer(
    dataDir: string,
    computerId: string,
    log?: (line: string) => void,
    dropped?: (runId: RunId) => void,
    limits: OutboxLimits = OUTBOX_LIMITS,
  ): Promise<ReliableTransport> {
    const hooks: OutboxHooks = { ...(log === undefined ? {} : { log }), ...(dropped === undefined ? {} : { dropped }) };
    const agentDirectory = join(dataDir, ".agent");
    await mkdir(agentDirectory, { recursive: true });
    const identityPath = join(agentDirectory, "computer.json");
    let reason: string | null = null;
    let hasIdentity = false;
    try {
      const contents = await readFile(identityPath, "utf8");
      hasIdentity = true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(contents);
      } catch {
        reason = "归属信息损坏";
      }
      if (
        reason === null &&
        (typeof parsed !== "object" || parsed === null || !("computerId" in parsed) || parsed.computerId !== computerId)
      ) {
        reason = "不属于当前电脑或归属信息无效";
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (
      !hasIdentity &&
      ((await exists(join(agentDirectory, "outbox"))) || (await exists(join(agentDirectory, "downlink.json"))))
    ) {
      reason = "旧版状态没有电脑归属";
    }
    if (reason !== null) await quarantineTransportState(dataDir, reason, log);

    let outbox: ReliableOutbox;
    let downlinkCursor: DownlinkCursor;
    try {
      outbox = await ReliableOutbox.open(dataDir, hooks, limits);
      downlinkCursor = await DownlinkCursor.open(dataDir);
    } catch (error) {
      if (!(error instanceof TransportStateCorruption)) throw error;
      await quarantineTransportState(dataDir, "文件损坏", log);
      outbox = await ReliableOutbox.open(dataDir, hooks, limits);
      downlinkCursor = await DownlinkCursor.open(dataDir);
    }
    await atomicWrite(identityPath, JSON.stringify({ computerId }));
    return { outbox, downlinkCursor };
  }

  get acknowledged(): number {
    return this.#acked;
  }

  pending(): readonly StoredUplink[] {
    return this.#frames.filter((frame) => frame.seq <= this.#durable);
  }

  append(body: AgentMessage): Promise<StoredUplink> {
    if (this.#failed) return Promise.reject(this.#failure);
    if (UPLINK_DELIVERY[body.type] !== "reliable") return Promise.reject(new Error(`${body.type} is not reliable`));
    const fitted = fitForStream(this.stream, body);
    const stored = fitted.kind === "fit" ? fitted.body : fitted.notice;
    if (fitted.kind === "dropped") {
      // 工作记录不拖累 run：探针回 invalid，镜像自己停流。
      if (body.type === "work_append")
        return Promise.reject(new OversizedUplink(`${body.type} 截短后仍超过单帧上限，不进发件箱`, "frame_too_large"));
      this.#hooks.log?.(`${body.type} 截短后仍超过单帧上限，换成一条报错发给控制面`);
      if (fitted.notice.runId !== undefined) this.#hooks.dropped?.(fitted.notice.runId);
    }
    const entry: StoredUplink = { seq: this.#next, body: stored };
    if (body.type === "work_append" && this.#bytes + lineBytes(entry) > this.#limits.maxBytes)
      return Promise.reject(
        new OversizedUplink(`发件箱积压已有 ${this.#bytes} 字节，work_append 不进发件箱`, "outbox_full"),
      );
    this.#next += 1;
    this.#frames.push(entry);
    this.#track(entry);
    const persisted = new Promise<StoredUplink>((resolve, reject) =>
      this.#writes.push({ seq: entry.seq, resolve, reject }),
    );
    if (this.#timer === null) {
      this.#timer = setTimeout(() => void this.#flush(), 100);
      this.#timer.unref();
    }
    return persisted;
  }

  async acknowledge(upTo: number): Promise<void> {
    await this.#serialize(async () => {
      await this.#flushNow();
      const bounded = Math.min(upTo, this.#next - 1);
      if (bounded <= this.#acked) return;
      const state = { stream: this.stream, acked: bounded };
      await atomicWrite(this.#statePath, JSON.stringify(state));
      this.#acked = bounded;
      for (const frame of this.#frames) {
        if (frame.seq > bounded) break;
        this.#bytes -= this.#sizes.get(frame.seq) ?? 0;
        this.#sizes.delete(frame.seq);
      }
      this.#frames = this.#frames.filter((frame) => frame.seq > bounded);
      if (this.#bytes <= this.#limits.maxBytes) this.#leaveStuck();
      await this.#compact();
    });
  }

  async flush(): Promise<void> {
    await this.#serialize(() => this.#flushNow());
  }

  async #serialize(action: () => Promise<void>): Promise<void> {
    const next = this.#operation.then(action, action);
    this.#operation = next.catch(() => undefined);
    await next;
  }

  async #flush(): Promise<void> {
    try {
      await this.#serialize(() => this.#flushNow());
    } catch {
      // append 的 Promise 把写入失败交给代理停机，不能继续产生缺号的流。
    }
  }

  #track(entry: StoredUplink): void {
    const bytes = lineBytes(entry);
    this.#bytes += bytes - (this.#sizes.get(entry.seq) ?? 0);
    this.#sizes.set(entry.seq, bytes);
  }

  /** 返回有没有换掉已落盘的帧：换了就得重写日志，只换了还没落盘的帧照常追加就行。 */
  #trim(): boolean {
    const { maxBytes, trimToBytes } = this.#limits;
    const before = this.#bytes;
    let count = 0;
    let rewrite = false;
    for (const [index, frame] of this.#frames.entries()) {
      if (this.#bytes <= trimToBytes) break;
      if (frame.seq <= this.#trimmedThrough) continue;
      this.#trimmedThrough = frame.seq;
      const body = trimBacklog(frame.body);
      if (body === null) continue;
      const entry: StoredUplink = { seq: frame.seq, body };
      if (lineBytes(entry) >= (this.#sizes.get(frame.seq) ?? 0)) continue;
      this.#frames[index] = entry;
      this.#track(entry);
      count += 1;
      if (frame.seq <= this.#durable) rewrite = true;
    }
    if (this.#stuck !== null) this.#stuck.trimmed += count;
    else if (count > 0)
      this.#hooks.log?.(
        `发件箱积压超过上限 ${maxBytes} 字节，收短了最早的 ${count} 帧，从 ${before} 字节到 ${this.#bytes} 字节`,
      );
    if (this.#bytes <= maxBytes) this.#leaveStuck();
    else if (this.#stuck === null) {
      this.#stuck = { trimmed: 0 };
      this.#hooks.log?.(`发件箱收短后仍有 ${this.#bytes} 字节，超过上限 ${maxBytes} 字节，剩下的报文收不动了，照收`);
    }
    return rewrite;
  }

  #leaveStuck(): void {
    if (this.#stuck === null) return;
    const { trimmed } = this.#stuck;
    this.#stuck = null;
    this.#hooks.log?.(
      `发件箱积压回落到 ${this.#bytes} 字节，不超过上限 ${this.#limits.maxBytes} 字节，收不动期间又收短了 ${trimmed} 帧`,
    );
  }

  async #flushNow(): Promise<void> {
    if (this.#failed) throw this.#failure;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const writes = this.#writes.splice(0);
    if (writes.length === 0) return;
    // 写盘前收：还没落盘的帧直接追加收短后的，只有已落盘的帧被换掉才重写日志。收不动的积压下每批都重写，就是每批写一遍上限那么多字节。
    const rewrite = this.#bytes > this.#limits.maxBytes && this.#trim();
    const unwritten = new Map(
      this.#frames.filter((frame) => frame.seq > this.#durable).map((frame) => [frame.seq, frame]),
    );
    try {
      if (rewrite) await this.#compact();
      const file = await open(this.#journal, "a", 0o600);
      try {
        await file.writeFile([...unwritten.values()].map((frame) => `${JSON.stringify(frame)}\n`).join(""), "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await syncDirectory(this.#directory);
      this.#durable = writes.at(-1)?.seq ?? this.#durable;
      for (const write of writes) write.resolve(unwritten.get(write.seq)!);
    } catch (error) {
      this.#failed = true;
      this.#failure = error;
      for (const write of writes) write.reject(error);
      for (const write of this.#writes.splice(0)) write.reject(error);
      throw error;
    }
  }

  async #compact(): Promise<void> {
    const contents = this.pending()
      .map((frame) => `${JSON.stringify(frame)}\n`)
      .join("");
    const temporary = `${this.#journal}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(contents, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, this.#journal);
    await syncDirectory(this.#directory);
  }
}

export class DownlinkCursor {
  #path: string;
  #applied: number;

  private constructor(path: string, applied: number) {
    this.#path = path;
    this.#applied = applied;
  }

  static async open(dataDir: string): Promise<DownlinkCursor> {
    const path = join(dataDir, ".agent", "downlink.json");
    await mkdir(dirname(path), { recursive: true });
    try {
      const contents = await readFile(path, "utf8");
      let parsed: { applied?: unknown };
      try {
        parsed = JSON.parse(contents) as { applied?: unknown };
      } catch {
        throw new TransportStateCorruption("downlink cursor is invalid");
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !Number.isSafeInteger(parsed.applied) ||
        (parsed.applied as number) < 0
      )
        throw new TransportStateCorruption("downlink cursor is invalid");
      return new DownlinkCursor(path, parsed.applied as number);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return new DownlinkCursor(path, 0);
    }
  }

  get applied(): number {
    return this.#applied;
  }

  async persist(seq: number): Promise<void> {
    if (seq <= this.#applied) return;
    await atomicWrite(this.#path, JSON.stringify({ applied: seq }));
    this.#applied = seq;
  }
}
