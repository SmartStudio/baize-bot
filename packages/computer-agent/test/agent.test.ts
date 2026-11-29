import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type WebSocket as WebSocketType } from "ws";
import {
  AGENT_FRAME_MAX_BYTES,
  AgentCloseCode,
  AgentStatusLine,
  AgentToControl,
  type ApprovalOutcome,
  BotId,
  ComputerId,
  type ComputerKind,
  decodeLive,
  encodeLive,
  GroupId,
  type LiveAnnounce,
  LiveUp,
  MessageId,
  RunId,
  Skill,
  DOWNLINK_DELIVERY,
  BareUplinkFrame,
  UplinkFrame,
  type UplinkRejection,
  type WorkAppend,
} from "@baize/shared";
import { CURRENT_SESSION_VERSION, type CdpConnection, type CdpEvent, type RunnerConfig } from "@baize/bot-runner";
import {
  startAgent as startProductAgent,
  type AgentHandle,
  type AgentOptions,
  type AgentRunnerConfig,
  type RunnerFactory,
} from "../src/agent.js";
import { startAssistantChrome, type AssistantChrome } from "../src/chrome.js";
import { chromeProfileDir, profileChromePids, reapProfileChromes } from "../src/chrome-process.js";
import type { CdpPipe } from "@baize/bot-runner";
import { backoffDelay, type BackoffOptions } from "../src/backoff.js";
import { ReliableOutbox } from "../src/reliable-transport.js";

const fakeConnection: CdpConnection = {
  send: () => Promise.reject(new Error("假 Chrome 不接命令")),
  onEvent: () => () => undefined,
  isOpen: () => true,
};

const fakeChrome = (): AssistantChrome => ({
  profileDir: "/tmp/baize-test/chrome-profile",
  connection: async () => fakeConnection,
  onExit: () => () => {},
  reveal: async () => {},
  conceal: async () => {},
  pid: () => null,
  stop: async () => {},
});

/**
 * 能登录的假 Chrome：每次 createTarget 开一个 tab，按开的顺序叫 tab-1、tab-2……。登录页上查到的账号名由 signIn
 * 给，destroy 让这一页没了。
 */
function loginChrome() {
  const tabs: string[] = [];
  const handles = new Map<string, string>();
  const sessions = new Map<string, string>();
  const listeners = new Set<(event: CdpEvent) => void>();
  const closed: string[] = [];
  const connection: CdpConnection = {
    send: async (method, params = {}, sessionId) => {
      switch (method) {
        case "Target.createTarget": {
          const targetId = `tab-${tabs.length + 1}`;
          tabs.push(targetId);
          return { targetId };
        }
        case "Target.attachToTarget": {
          const session = `session-${sessions.size + 1}`;
          sessions.set(session, String(params.targetId));
          return { sessionId: session };
        }
        case "Target.closeTarget":
          closed.push(String(params.targetId));
          return {};
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "main" } } };
        case "Page.createIsolatedWorld":
          return { executionContextId: 1 };
        case "Runtime.evaluate":
          return { result: { type: "object", value: handles.get(sessions.get(sessionId ?? "") ?? "") ?? null } };
        default:
          return {};
      }
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isOpen: () => true,
  };
  return {
    tabs: () => [...tabs],
    closed: () => [...closed],
    signIn: (tab: string, handle: string): void => {
      handles.set(tab, handle);
    },
    destroy: (tab: string): void => {
      for (const listener of listeners)
        listener({ method: "Target.targetDestroyed", params: { targetId: tab }, sessionId: undefined });
    },
    factory: (): AssistantChrome => ({ ...fakeChrome(), connection: async () => connection }),
  };
}

/** 等发件箱日志恰好写到 n 行。 */
const journalLines =
  (path: string) =>
  (n: number): Promise<true> =>
    poll(
      () =>
        existsSync(path) && readFileSync(path, "utf8").split("\n").filter(Boolean).length === n ? true : undefined,
      3000,
      `发件箱写到第 ${n} 行`,
    );
const initialRunnerConfigs: AgentRunnerConfig[] = [];

// 只挑 config 里第 2 期新加的两项，断言时不带其余字段。
const attemptIs = (attempt: string) => (session: LiveAnnounce) =>
  session.purpose.kind === "login" && session.purpose.attempt === attempt;

const carried = (config: RunnerConfig) => ({ brand: config.brand, preferences: config.preferences });

function startAgent(options: AgentOptions): AgentHandle {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "baize-agent-test-"));
  if (options.dataDir === undefined) dataDirs.push(dataDir);
  return startProductAgent({ ...options, dataDir, makeChrome: options.makeChrome ?? fakeChrome });
}

// 假运行器。电脑代理这一层只管把报文派到运行器的接口上，真跑 Pi 在 @baize/bot-runner 的测试里。
interface RunnerCalls {
  readonly approvals: Array<{ runId: RunId; callId: string; outcome: ApprovalOutcome }>;
  readonly pokerResults: Array<{ runId: RunId; callId: string; result: { ok: true } | { ok: false; error: string } }>;
  readonly activeRuns: RunId[];
  readonly paused: BotId[];
  readonly resumed: BotId[];
  readonly prompts: RunId[];
  readonly cancellations: Array<Parameters<ReturnType<RunnerFactory>["cancel"]>[0]>;
  readonly promptLanes: Array<Parameters<ReturnType<RunnerFactory>["prompt"]>[0]["lane"]>;
  /** 运行器拿到的每条 prompt 的 context，parse 之后的样子。 */
  readonly promptContexts: Array<Parameters<ReturnType<RunnerFactory>["prompt"]>[0]["context"]>;
  /** 每次建运行器时拿到的 config.skills，原样记下，undefined 也记。 */
  readonly configSkills: Array<readonly Skill[] | undefined>;
  /** 已有运行器收到的配置更新，原样记下。 */
  readonly appliedConfigs: RunnerConfig[];
  readonly stopCount: { value: number };
}

function fakeRunner(calls: RunnerCalls): RunnerFactory {
  return (config) => {
    initialRunnerConfigs.push(config);
    calls.configSkills.push(config.skills);
    return runnerOf(config, calls);
  };
}

function runnerOf(
  config: Parameters<RunnerFactory>[0],
  calls: RunnerCalls,
  applyConfigDone: Promise<void> = Promise.resolve(),
): ReturnType<RunnerFactory> {
  return {
    async applyConfig(nextConfig) {
      calls.appliedConfigs.push(nextConfig);
      await applyConfigDone;
    },
    async prompt(message) {
      calls.prompts.push(message.runId);
      calls.promptContexts.push(message.context);
      calls.promptLanes.push(message.lane);
      config.send({
        type: "bot_text",
        runId: message.runId,
        botId: message.botId,
        groupId: message.groupId,
        messageId: MessageId.parse(`msg-${message.runId}`),
        delta: "假运行器的回复。",
        done: false,
      });
      config.send({
        type: "bot_text_done",
        runId: message.runId,
        botId: message.botId,
        groupId: message.groupId,
        messageId: MessageId.parse(`msg-${message.runId}`),
        text: "假运行器的回复。",
      });
    },
    cancel: (target) => calls.cancellations.push(target),
    approve: (runId, callId, outcome) => {
      calls.approvals.push({ runId, callId, outcome });
    },
    pokerResult: (runId, callId, result) => {
      calls.pokerResults.push({ runId, callId, result });
    },
    pause: async (botId) => {
      calls.paused.push(botId);
    },
    resume: async (botId) => {
      calls.resumed.push(botId);
    },
    activeRuns: () => calls.activeRuns,
    stop: async () => {
      calls.stopCount.value += 1;
    },
  };
}

const configMessage = {
  type: "config",
  generation: 1,
  bots: [{ id: "bot-1", role: "member", preset: null, name: "小服", tags: [], description: "客服 Bot" }],
  tools: [],
  brand: null,
  preferences: [],
  accounts: [],
  grants: [],
  modelGateway: { baseUrl: "http://localhost:3001/model", apiKey: "dev-key" },
  accountsProxy: { baseUrl: "http://localhost:3001/accounts-proxy" },
  mcpProxy: { baseUrl: "http://localhost:3001/mcp-proxy" },
  hub: { baseUrl: "http://localhost:3001/hub/v1" },
};

const promptMessage = {
  type: "prompt",
  runId: "run-1",
  botId: "bot-1",
  groupId: "group-1",
  lane: { epoch: 1, heads: {} },
  messageId: "message-1",
  text: "查一下昨天的订单",
  origin: { kind: "user" },
  reason: "solo",
  group: { id: "group-1", number: "", title: "小服", kind: "solo" },
  context: [],
  purpose: "plan",
  task: null,
  routine: null,
  table: null,
  members: [{ id: "bot-1", name: "小服", tags: [], description: "客服 Bot", seat: "member" }],
};

async function poll<T>(get: () => T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`等了 ${timeoutMs}ms 还没等到${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * 假的助理 Chrome 管道：只回发布器前几步用到的 CDP 命令，页面永远停在小红书登录页。
 * 发布器真用上这台电脑的浏览器，就会撞到登录页回 login_expired。
 */
function startLoginWallPipe(): { readonly pipe: CdpPipe; commands(): string[] } {
  const toChrome = new PassThrough();
  const fromChrome = new PassThrough();
  const commands: string[] = [];
  let buffered = "";
  toChrome.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (let end = buffered.indexOf("\0"); end !== -1; end = buffered.indexOf("\0")) {
      const { id, method, params } = JSON.parse(buffered.slice(0, end)) as {
        id: number;
        method: string;
        params: { expression?: string };
      };
      buffered = buffered.slice(end + 1);
      commands.push(method);
      const result =
        method === "Target.createTarget"
          ? { targetId: "tab-1" }
          : method === "Target.attachToTarget"
            ? { sessionId: "session-1" }
            : method === "Page.getFrameTree"
              ? { frameTree: { frame: { id: "main" } } }
              : method === "Page.createIsolatedWorld"
                ? { executionContextId: 1 }
                : method === "Runtime.evaluate" && params.expression === "location.href"
                  ? { result: { type: "string", value: "https://creator.xiaohongshu.com/login?redirectReason=401" } }
                  : method === "Runtime.evaluate"
                    ? { result: { type: "object", subtype: "null", value: null } }
                    : {};
      fromChrome.write(`${JSON.stringify({ id, result })}\0`);
    }
  });
  return { pipe: { toChrome, fromChrome }, commands: () => [...commands] };
}

function startControlPlane(
  tuning: {
    holdWelcomeAfter?: number;
    welcomeAck?: number;
    workAppendAck?: (frame: UplinkFrame) => readonly UplinkRejection[] | null;
    /** welcome 里报的电脑类型，不给就是本机。 */
    kind?: ComputerKind;
  } = {},
) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", maxPayload: AGENT_FRAME_MAX_BYTES });
  const sockets: WebSocketType[] = [];
  const messages: AgentToControl[] = [];
  const uplinks: { stream: string; seq: number; type: AgentToControl["type"] }[] = [];
  const live: LiveUp[] = [];
  const parseErrors: string[] = [];
  let nextDownlink = 1;
  const streams = new Map<string, number>();

  let onConnection: ((socket: WebSocketType) => void) | null = null;

  server.on("connection", (socket) => {
    sockets.push(socket);
    let welcomed = false;
    const connection = sockets.length;
    let stream = "";
    const originalSend = socket.send.bind(socket);
    socket.send = ((
      data: string,
      options?: Parameters<WebSocketType["send"]>[1],
      callback?: Parameters<WebSocketType["send"]>[2],
    ) => {
      let parsed: { type?: string };
      try {
        parsed = JSON.parse(data.toString()) as { type?: string };
      } catch {
        return originalSend(data, options ?? {}, callback);
      }
      if (parsed.type === "welcome") {
        welcomed = true;
        const body = JSON.parse(data) as Record<string, unknown>;
        body.conn = connection;
        body.upAcked = tuning.welcomeAck ?? streams.get(stream) ?? 0;
        return originalSend(JSON.stringify(body), options ?? {}, callback);
      }
      if (!welcomed) {
        welcomed = true;
        originalSend(
          JSON.stringify({
            type: "welcome",
            ownerId: "owner-1",
            kind: tuning.kind ?? "local",
            serverTime: new Date().toISOString(),
            conn: connection,
            upAcked: 0,
          }),
        );
      }
      if (
        parsed.type !== "welcome" &&
        DOWNLINK_DELIVERY[parsed.type as keyof typeof DOWNLINK_DELIVERY] === "reliable"
      ) {
        return originalSend(
          JSON.stringify({ type: "downlink", seq: nextDownlink++, body: parsed }),
          options ?? {},
          callback,
        );
      }
      return originalSend(data, options ?? {}, callback);
    }) as WebSocketType["send"];
    onConnection?.(socket);
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        const decoded = decodeLive(LiveUp, new Uint8Array(data as Buffer));
        if (decoded === null) parseErrors.push("画面上行解不开");
        else live.push(decoded.header);
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return;
      }
      const raw = json as { type?: unknown } | null;
      if (raw?.type === "hello") stream = (json as { uplinkStream: string }).uplinkStream;
      if (raw?.type === "hello" && !welcomed && connection <= (tuning.holdWelcomeAfter ?? Infinity)) {
        welcomed = true;
        originalSend(
          JSON.stringify({
            type: "welcome",
            ownerId: "owner-1",
            kind: tuning.kind ?? "local",
            serverTime: new Date().toISOString(),
            conn: connection,
            upAcked: streams.get(stream) ?? 0,
          }),
        );
      }
      if (raw?.type === "uplink") {
        const parsed = UplinkFrame.safeParse(json);
        if (parsed.success) {
          const accepted = streams.get(parsed.data.stream) ?? 0;
          if (parsed.data.seq === accepted + 1) {
            streams.set(parsed.data.stream, parsed.data.seq);
            uplinks.push({ stream: parsed.data.stream, seq: parsed.data.seq, type: parsed.data.body.type });
            messages.push(parsed.data.body);
          }
          const rejected =
            parsed.data.body.type === "work_append" && tuning.workAppendAck !== undefined
              ? tuning.workAppendAck(parsed.data)
              : [];
          if (parsed.data.body.type !== "work_append" || tuning.workAppendAck === undefined || rejected !== null)
            originalSend(JSON.stringify({ type: "uplink_ack", upTo: streams.get(parsed.data.stream) ?? 0, rejected }));
        } else parseErrors.push(`${data.toString()} -> ${parsed.error.message}`);
        return;
      }
      const wrapped = json as { conn?: unknown; body?: unknown } | null;
      if (wrapped && Number.isInteger(wrapped.conn) && wrapped.body !== undefined) {
        const parsed = BareUplinkFrame.safeParse(json);
        if (parsed.success) messages.push(parsed.data.body);
        else parseErrors.push(`${data.toString()} -> ${parsed.error.message}`);
        return;
      }
      const parsed = AgentToControl.safeParse(json);
      if (parsed.success) messages.push(parsed.data);
      else parseErrors.push(`${data.toString()} -> ${parsed.error.message}`);
    });
  });

  const listening = poll(() => server.address() ?? undefined, 3000, "服务端监听");

  return {
    async url(): Promise<string> {
      const address = (await listening) as AddressInfo;
      return `ws://127.0.0.1:${address.port}/agent`;
    },
    sockets,
    messages,
    uplinks,
    live,
    /** 第 nth 次报上来的、满足条件的画面会话，断线重连后的重报也算一次。 */
    waitForLiveSession(match: (session: LiveAnnounce) => boolean, nth = 1, timeoutMs = 3000): Promise<LiveAnnounce> {
      return poll(
        () =>
          live.flatMap((header) => (header.t === "session" && match(header.session) ? [header.session] : []))[nth - 1],
        timeoutMs,
        `第 ${nth} 个画面会话`,
      );
    },
    onConnection(hook: (socket: WebSocketType) => void) {
      onConnection = hook;
    },
    async waitForMessage<T extends AgentToControl["type"]>(
      type: T,
      nth = 1,
      timeoutMs = 3000,
    ): Promise<Extract<AgentToControl, { type: T }>> {
      const found = await poll(
        () => {
          if (parseErrors.length > 0) throw new Error(`代理发来的报文不合 AgentToControl：${parseErrors[0]}`);
          const matches = messages.filter((message) => message.type === type);
          return matches[nth - 1];
        },
        timeoutMs,
        `第 ${nth} 条 ${type}`,
      );
      return found as Extract<AgentToControl, { type: T }>;
    },
    waitForSocket(nth: number, timeoutMs = 5000): Promise<WebSocketType> {
      return poll(() => sockets[nth - 1], timeoutMs, `第 ${nth} 条连接`);
    },
    close(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

type ControlPlane = ReturnType<typeof startControlPlane>;

const agents: AgentHandle[] = [];
const servers: ControlPlane[] = [];
const runnerCallsLog: RunnerCalls[] = [];

/** 最近一个 spawnAgent 建出来的代理记下的运行器调用。 */
const runnerCalls = (): RunnerCalls => {
  const last = runnerCallsLog.at(-1);
  if (last === undefined) throw new Error("还没有 spawnAgent 过");
  return last;
};

function spawnAgent(
  url: string,
  tuning: Partial<
    Pick<
      AgentOptions,
      | "heartbeatMs"
      | "backoff"
      | "makeRunner"
      | "makeChrome"
      | "loginTimeoutMs"
      | "dataDir"
      | "log"
      | "beforeReliableSend"
      | "computerId"
      | "outboxLimits"
    >
  > & {
    /** 不传 log，日志走代理自己的默认输出，等同 main.ts 和桌面端拉起代理的用法。 */
    readonly productLog?: true;
  } = {},
): AgentHandle {
  const calls: RunnerCalls = {
    approvals: [],
    pokerResults: [],
    activeRuns: [],
    paused: [],
    resumed: [],
    prompts: [],
    cancellations: [],
    promptLanes: [],
    promptContexts: [],
    configSkills: [],
    appliedConfigs: [],
    stopCount: { value: 0 },
  };
  runnerCallsLog.push(calls);
  const dataDir = tuning.dataDir ?? mkdtempSync(join(tmpdir(), "baize-agent-test-"));
  if (tuning.dataDir === undefined) dataDirs.push(dataDir);
  const { productLog, ...options } = tuning;
  const handle = startAgent({
    url,
    computerId: tuning.computerId ?? ComputerId.parse("computer-1"),
    token: "dev-token",
    version: "0.1.0",
    ...(productLog ? {} : { log: () => {} }),
    makeRunner: fakeRunner(calls),
    dataDir,
    ...options,
  });
  agents.push(handle);
  return handle;
}

async function startPair(tuning: { heartbeatMs?: number; backoff?: BackoffOptions } = {}) {
  const server = startControlPlane();
  servers.push(server);
  spawnAgent(await server.url(), tuning);
  return server;
}

const dataDirs: string[] = [];

async function tempDataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "baize-agent-test-"));
  dataDirs.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
  await Promise.all(dataDirs.map((directory) => reapProfileChromes(chromeProfileDir(directory))));
  await Promise.all(dataDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  runnerCallsLog.splice(0);
  initialRunnerConfigs.splice(0);
  vi.restoreAllMocks();
});

describe("电脑代理连控制面", () => {
  it("连上后 3 秒内发出 hello，且能 parse 通过 AgentToControl", async () => {
    const server = await startPair();
    const port = new URL(await server.url()).port;

    const hello = await server.waitForMessage("hello", 1, 3000);

    expect(hello).toEqual(
      expect.objectContaining({
        type: "hello",
        computerId: "computer-1",
        token: "dev-token",
        version: "0.1.0",
        protocol: 5,
        controlOrigin: `http://127.0.0.1:${port}`,
        installId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        piSessionVersion: CURRENT_SESSION_VERSION,
        uplinkStream: expect.any(String),
        downApplied: 0,
        activeRuns: [],
      }),
    );
  });

  it("连控制面的地址推不出源就启动即失败，不带着错的地址去连", () => {
    expect(() => spawnAgent("http://127.0.0.1:9/agent")).toThrow("http://127.0.0.1:9/agent");
  });

  it("dataDir 中的状态属于另一台电脑时，第一次握手就用新流和游标零", async () => {
    const server = startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    await previous.outbox.append({
      type: "run_done",
      runId: RunId.parse("run-old"),
      botId: BotId.parse("bot-1"),
      groupId: GroupId.parse("group-1"),
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await previous.downlinkCursor.persist(8);
    const oldStream = previous.outbox.stream;
    const logs: string[] = [];
    spawnAgent(await server.url(), {
      dataDir: directory,
      computerId: ComputerId.parse("computer-2"),
      log: (line) => logs.push(line),
    });

    const hello = await server.waitForMessage("hello", 1);
    const firstSocket = await server.waitForSocket(1);
    firstSocket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);

    expect(hello.uplinkStream).not.toBe(oldStream);
    expect(hello.downApplied).toBe(0);
    expect(firstSocket.readyState).toBe(WebSocket.OPEN);
    expect(logs.some((line) => line.includes("已隔离到 "))).toBe(true);
  });

  it("welcome 确认序号低于本地记录时隔离旧流并重连，后续上行从一开始", async () => {
    const server = startControlPlane({ welcomeAck: 0 });
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    await previous.outbox.append({
      type: "run_done",
      runId: RunId.parse("run-old"),
      botId: BotId.parse("bot-1"),
      groupId: GroupId.parse("group-1"),
      steps: 6,
      inputTokens: 6,
      outputTokens: 6,
    });
    await previous.outbox.acknowledge(1);
    const oldStream = previous.outbox.stream;
    const logs: string[] = [];
    spawnAgent(await server.url(), {
      dataDir: directory,
      log: (line) => logs.push(line),
      backoff: { initialMs: 20, maxMs: 20, factor: 1 },
      makeRunner: (config) => {
        config.send({
          type: "run_done",
          runId: RunId.parse("run-new"),
          botId: BotId.parse("bot-1"),
          groupId: GroupId.parse("group-1"),
          steps: 1,
          inputTokens: 1,
          outputTokens: 1,
        });
        return runnerOf(config, runnerCalls());
      },
    });

    const firstHello = await server.waitForMessage("hello", 1);
    const secondHello = await server.waitForMessage("hello", 2, 5000);
    const secondSocket = await server.waitForSocket(2, 5000);
    secondSocket.send(JSON.stringify(configMessage));
    await server.waitForMessage("run_done", 1);

    expect(firstHello.uplinkStream).toBe(oldStream);
    expect(secondHello.uplinkStream).not.toBe(oldStream);
    expect(server.uplinks.find((frame) => frame.type === "run_done")).toEqual({
      stream: secondHello.uplinkStream,
      seq: 1,
      type: "run_done",
    });
    expect(logs.some((line) => line.includes("服务器确认序号回退") && line.includes("已隔离到 "))).toBe(true);
  });

  it("确认回退重置等待落盘时连接断开，仍建好新流并重新握手", async () => {
    const server = startControlPlane({ welcomeAck: 0 });
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    await previous.outbox.append({
      type: "run_done",
      runId: RunId.parse("old-run"),
      botId: BotId.parse("bot-1"),
      groupId: GroupId.parse("group-1"),
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await previous.outbox.acknowledge(1);
    let reached!: () => void;
    const resetting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const flush = ReliableOutbox.prototype.flush;
    let flushes = 0;
    vi.spyOn(ReliableOutbox.prototype, "flush").mockImplementation(async function (this: ReliableOutbox) {
      flushes += 1;
      if (flushes === 2) {
        reached();
        await released;
      }
      await flush.call(this);
    });
    const logs: string[] = [];
    spawnAgent(await server.url(), {
      dataDir: directory,
      log: (line) => logs.push(line),
      backoff: { initialMs: 20, maxMs: 20, factor: 1 },
    });
    try {
      await resetting;
      const first = await server.waitForSocket(1);
      first.terminate();
      await poll(() => (logs.some((line) => line.includes("后重连")) ? true : undefined), 3000, "重置期间发现断线");
      release();
      const hello = await server.waitForMessage("hello", 2, 5000);
      expect(hello.uplinkStream).not.toBe(previous.outbox.stream);
      expect(hello.downApplied).toBe(0);
      const second = await server.waitForSocket(2);
      second.send(JSON.stringify(configMessage));
      await server.waitForMessage("config_applied", 1);
      expect(second.readyState).toBe(WebSocket.OPEN);
    } finally {
      release();
    }
  });

  it.each([
    ["完整垃圾行", "{garbage}\n"],
    [
      "缺号",
      `${JSON.stringify({ seq: 2, body: { type: "run_done", runId: "run-2", botId: "bot-1", groupId: "group-1", steps: 1, inputTokens: 1, outputTokens: 1 } })}\n`,
    ],
    ["schema 不合", `${JSON.stringify({ seq: 1, body: { type: "unknown_frame" } })}\n`],
  ])("%s 不会阻止代理连接，且隔离目录保留原文件", async (_label, badJournal) => {
    const server = startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    const oldStream = previous.outbox.stream;
    const journalPath = join(directory, ".agent", "outbox", oldStream, "frames.jsonl");
    await writeFile(journalPath, badJournal);
    const logs: string[] = [];
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    spawnAgent(await server.url(), { dataDir: directory, log: (line) => logs.push(line) });

    const hello = await server.waitForMessage("hello", 1);
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    const quarantineLog = logs.find((line) => line.includes("已隔离到 "));
    const quarantinePath = quarantineLog?.split("已隔离到 ")[1];

    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(hello.uplinkStream).not.toBe(oldStream);
    expect(quarantineLog).toContain("文件损坏");
    expect(quarantinePath).toBeTruthy();
    expect(await readFile(join(quarantinePath as string, "outbox", oldStream, "frames.jsonl"), "utf8")).toBe(
      badJournal,
    );
    expect(quarantineLog).not.toContain(badJournal);
    expect(stderr, "隔离那一行只进代理日志一次，不在 stderr 再打一遍").not.toHaveBeenCalled();
  });

  it("重启代理复用落盘的 installId，另一份 dataDir 使用新的安装标识", async () => {
    const server = startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    const firstAgent = spawnAgent(await server.url(), { dataDir: directory });
    const first = await server.waitForMessage("hello", 1);
    expect(readFileSync(join(directory, ".agent", "install-id"), "utf8").trim()).toBe(first.installId);
    await firstAgent.stop();

    spawnAgent(await server.url(), { dataDir: directory });
    const second = await server.waitForMessage("hello", 2);
    expect(second.installId).toBe(first.installId);
    spawnAgent(await server.url(), { dataDir: await tempDataDir() });
    const third = await server.waitForMessage("hello", 3);
    expect(third.installId).not.toBe(first.installId);
  });

  it("prompt 的 lane 原样交给运行器，两种 cancel 分别按 run 和道转发", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    const lane = { epoch: 7, heads: { chat: { seq: 5, head: "a".repeat(64) } } };
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify({ type: "cancel", runId: "run-closed" }));
    socket.send(JSON.stringify({ type: "cancel", lane: { botId: "bot-1", groupId: "group-1" }, epoch: 7 }));
    socket.send(JSON.stringify({ ...promptMessage, lane }));
    await server.waitForMessage("bot_text");
    expect(runnerCalls().cancellations).toEqual([
      "run-closed",
      { lane: { botId: "bot-1", groupId: "group-1" }, epoch: 7 },
    ]);
    expect(runnerCalls().promptLanes).toEqual([lane]);
  });

  it.each(["ok", "stale_epoch", "not_holder", "seq_mismatch", "head_mismatch", "invalid"] as const)(
    "工作记录探针落盘后等待累计 ACK，按 seq 返回 %s",
    async (kind) => {
      const server = startControlPlane({
        workAppendAck: (frame) =>
          kind === "ok"
            ? []
            : [
                {
                  seq: frame.seq,
                  code: kind,
                  ...(frame.body.type === "work_append" ? { lane: frame.body.lane } : {}),
                  ...(kind === "seq_mismatch" ? { nextSeq: 17 } : {}),
                },
              ],
      });
      servers.push(server);
      const directory = await tempDataDir();
      spawnAgent(await server.url(), { dataDir: directory });
      const socket = await server.waitForSocket(1);
      socket.send(JSON.stringify(configMessage));
      await server.waitForMessage("config_applied");
      const config = initialRunnerConfigs.at(-1)!;
      const frame: WorkAppend = {
        type: "work_append",
        lane: { botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1"), stream: "chat", epoch: 7 },
        runId: RunId.parse("run-1"),
        fromSeq: 0,
        lines: [],
        head: "0".repeat(64),
        cause: "before_effect",
      };
      const result = await config.workAppend!(frame);
      expect(result).toEqual(kind === "seq_mismatch" ? { kind, nextSeq: 17 } : { kind });
      await server.waitForMessage("work_append");
      expect(runnerCalls().cancellations).toEqual(
        kind === "stale_epoch" || kind === "not_holder"
          ? [{ lane: { botId: "bot-1", groupId: "group-1" }, epoch: 8 }]
          : [],
      );
      const hello = await server.waitForMessage("hello");
      const state = JSON.parse(readFileSync(join(directory, ".agent", "outbox", "state.json"), "utf8")) as {
        acked: number;
      };
      expect(state.acked).toBe(1);
      expect(readFileSync(join(directory, ".agent", "outbox", hello.uplinkStream, "frames.jsonl"), "utf8")).toBe("");
    },
  );

  it("同批工作记录与普通可靠上行发送序号连续，工作记录收到 ACK 后完成", async () => {
    const server = startControlPlane();
    servers.push(server);
    const beforeReliableSend: UplinkFrame[] = [];
    let runDoneAttempted!: () => void;
    const attemptedRunDone = new Promise<void>((resolve) => {
      runDoneAttempted = resolve;
    });
    spawnAgent(await server.url(), {
      beforeReliableSend: (frame) => {
        beforeReliableSend.push(frame);
        if (frame.body.type === "run_done") runDoneAttempted();
      },
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied");
    beforeReliableSend.splice(0);

    const config = initialRunnerConfigs.at(-1)!;
    const workAppend: WorkAppend = {
      type: "work_append",
      lane: { botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1"), stream: "chat", epoch: 7 },
      runId: RunId.parse("run-1"),
      fromSeq: 0,
      lines: [],
      head: "0".repeat(64),
      cause: "before_effect",
    };
    const pendingAppend = config.workAppend!(workAppend);
    config.send({
      type: "run_done",
      runId: RunId.parse("run-1"),
      botId: BotId.parse("bot-1"),
      groupId: GroupId.parse("group-1"),
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });

    await attemptedRunDone;
    expect(beforeReliableSend.map((frame) => frame.seq)).toEqual([1, 2]);
    await server.waitForMessage("work_append");
    await server.waitForMessage("run_done");
    await expect(pendingAppend).resolves.toEqual({ kind: "ok" });
    expect(server.sockets).toHaveLength(1);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("多个探针等 ACK 时断线，全部当场回 disconnected；离线新探针也不等待", async () => {
    const server = startControlPlane({ workAppendAck: () => null });
    servers.push(server);
    spawnAgent(await server.url());
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied");
    const append = initialRunnerConfigs.at(-1)!.workAppend!;
    const frame: WorkAppend = {
      type: "work_append",
      lane: { botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1"), stream: "chat", epoch: 7 },
      runId: RunId.parse("run-1"),
      fromSeq: 0,
      lines: [],
      head: "0".repeat(64),
      cause: "before_effect",
    };
    const first = append(frame);
    const second = append(frame);
    await server.waitForMessage("work_append", 2);
    socket.close();
    expect(await Promise.all([first, second])).toEqual([{ kind: "disconnected" }, { kind: "disconnected" }]);
    expect(await append(frame)).toEqual({ kind: "disconnected" });
  });

  it("探针尚在等待 fsync 时停机也立即回 disconnected，不留等待者", async () => {
    const server = startControlPlane({ workAppendAck: () => null });
    servers.push(server);
    const agent = spawnAgent(await server.url());
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied");
    const append = initialRunnerConfigs.at(-1)!.workAppend!;
    const pending = append({
      type: "work_append",
      lane: { botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1"), stream: "chat", epoch: 7 },
      runId: RunId.parse("run-1"),
      fromSeq: 0,
      lines: [],
      head: "0".repeat(64),
      cause: "before_effect",
    });
    const stopping = agent.stop();
    expect(await pending).toEqual({ kind: "disconnected" });
    await stopping;
  });

  it("重连 hello 报告运行器仍活着的 run", async () => {
    const server = await startPair();
    const first = await server.waitForSocket(1);
    await server.waitForMessage("hello", 1, 3000);

    first.send(JSON.stringify(configMessage));
    await poll(() => (runnerCalls().configSkills.length === 1 ? true : undefined), 3000, "运行器建好");
    runnerCalls().activeRuns.push(RunId.parse("run-1"));

    first.terminate();
    await server.waitForSocket(2, 5000);
    const hello = await server.waitForMessage("hello", 2, 5000);

    expect(hello.activeRuns).toEqual(["run-1"]);
  });

  it("可靠上行在落盘后才尝试发送，连接断开后按原序号补发", async () => {
    const server = await startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    let first: WebSocketType | undefined;
    let cut = false;
    let durableAtSend = false;
    let hookCalls = 0;
    const handle = spawnAgent(await server.url(), {
      dataDir: directory,
      beforeReliableSend: (frame) => {
        hookCalls += 1;
        const journal = join(directory, ".agent", "outbox", frame.stream, "frames.jsonl");
        durableAtSend ||= readFileSync(journal, "utf8").includes(`"seq":${frame.seq}`);
        if (!cut) {
          cut = true;
          first?.terminate();
        }
      },
      makeRunner: (config) => {
        const calls = runnerCalls();
        const base = runnerOf(config, calls);
        return {
          ...base,
          async prompt(message) {
            config.send({
              type: "run_done",
              runId: message.runId,
              botId: message.botId,
              groupId: message.groupId,
              steps: 1,
              inputTokens: 2,
              outputTokens: 3,
            });
          },
        };
      },
    });
    agents.push(handle);

    first = await server.waitForSocket(1);
    const firstHello = await server.waitForMessage("hello", 1);
    first.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    first.send(JSON.stringify(promptMessage));

    const second = await server.waitForSocket(2);
    const secondHello = await server.waitForMessage("hello", 2);
    expect(secondHello.uplinkStream).toBe(firstHello.uplinkStream);
    expect(secondHello.activeRuns).toContain("run-1");
    expect(durableAtSend).toBe(true);
    second.send(welcomeFrame());
    const replay = await server.waitForMessage("run_done", 1);
    expect(replay.runId).toBe("run-1");
    expect(hookCalls).toBe(2);
  });

  it("不传 log 的代理（main.ts 的用法）冷启动收短发件箱、拒收工作记录，代理日志里都看得到", async () => {
    const server = startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    await previous.outbox.append({
      type: "bot_text_done",
      runId: RunId.parse("run-old"),
      botId: BotId.parse("bot-1"),
      groupId: GroupId.parse("group-1"),
      messageId: MessageId.parse("msg-old"),
      text: "旧".repeat(100 * 1024),
    });
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => printed.push(String(line)));
    spawnAgent(await server.url(), {
      dataDir: directory,
      productLog: true,
      outboxLimits: { maxBytes: 128, trimToBytes: 64 },
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied");
    const result = await initialRunnerConfigs.at(-1)!.workAppend!({
      type: "work_append",
      lane: { botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1"), stream: "chat", epoch: 7 },
      runId: RunId.parse("run-1"),
      fromSeq: 0,
      lines: ["一行工作记录"],
      head: "0".repeat(64),
      cause: "turn_end",
    });

    expect(result).toEqual({ kind: "rejected_locally", reason: "outbox_full" });
    expect(printed).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^\[computer-agent\] 发件箱积压超过上限 128 字节，收短了最早的 1 帧，从 \d+ 字节到 \d+ 字节$/,
        ),
        expect.stringMatching(
          /^\[computer-agent\] 发件箱收短后仍有 \d+ 字节，超过上限 128 字节，剩下的报文收不动了，照收$/,
        ),
        expect.stringMatching(/^\[computer-agent\] 发件箱积压已有 \d+ 字节，work_append 不进发件箱$/),
      ]),
    );
  });

  it("超过单帧上限的可靠上行截短后送达，截不下的换成同一 run 的报错并停掉它，后面的帧照常到、连接不被 1009 关掉", async () => {
    const server = startControlPlane();
    servers.push(server);
    const huge = "长".repeat(Math.ceil(AGENT_FRAME_MAX_BYTES / 3) + 1024);
    const logs: string[] = [];
    spawnAgent(await server.url(), {
      log: (line) => logs.push(line),
      makeRunner: (config) => ({
        ...runnerOf(config, runnerCalls()),
        async prompt(message) {
          const lane = { runId: message.runId, botId: message.botId, groupId: message.groupId };
          config.send({ type: "bot_text_done", ...lane, messageId: MessageId.parse("msg-1"), text: huge });
          config.send({
            type: "bot_tool_call",
            ...lane,
            callId: "call-1",
            tool: "write",
            view: { kind: "write", path: "a.txt", preview: [], raw: { content: huge } },
            status: "ok",
            durationMs: 1,
          });
          config.send({
            type: "bot_tool_call",
            ...lane,
            callId: "call-2",
            tool: "bash",
            view: { kind: "bash", command: huge },
            status: "running",
            durationMs: null,
          });
          config.send({ type: "approval_abandoned", runId: message.runId, callId: huge, reason: "stopped" });
          config.send({ type: "agent_error", code: "runner_failed", detail: huge, ...lane });
          config.send({ type: "run_done", ...lane, steps: 1, inputTokens: 2, outputTokens: 3 });
        },
      }),
    });
    const calls = runnerCalls();
    const socket = await server.waitForSocket(1);
    const closes: number[] = [];
    socket.on("close", (code) => closes.push(code));
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    socket.send(JSON.stringify(promptMessage));

    const done = await server.waitForMessage("run_done", 1, 15_000);
    expect(done.runId).toBe("run-1");
    expect(closes).toEqual([]);
    expect(server.sockets).toHaveLength(1);
    expect(server.uplinks.map((uplink) => [uplink.seq, uplink.type])).toEqual([
      [1, "bot_text_done"],
      [2, "bot_tool_call"],
      [3, "bot_tool_call"],
      [4, "agent_error"],
      [5, "agent_error"],
      [6, "run_done"],
    ]);
    const text = await server.waitForMessage("bot_text_done", 1);
    expect(text.text.endsWith("…（内容过长，后面的已截掉）")).toBe(true);
    const tool = await server.waitForMessage("bot_tool_call", 1);
    expect(tool.callId).toBe("call-1");
    expect(tool.view.raw).toMatch(/^原始参数有 \d+ 字节，太大没有上传$/);
    const bash = await server.waitForMessage("bot_tool_call", 2);
    expect(bash.view).toEqual({ kind: "bash", command: expect.stringMatching(/^长+…（内容过长，后面的已截掉）$/) });
    const notice = await server.waitForMessage("agent_error", 1);
    expect(notice).toEqual({
      type: "agent_error",
      code: "runner_failed",
      runId: "run-1",
      detail: expect.stringMatching(/^approval_abandoned 报文过长被丢弃/),
    });
    const error = await server.waitForMessage("agent_error", 2);
    expect(error.detail.endsWith("…（内容过长，后面的已截掉）")).toBe(true);
    expect(calls.cancellations).toEqual(["run-1"]);
    expect(logs.some((line) => line.includes("approval_abandoned 截短后仍超过单帧上限"))).toBe(true);
  });

  it("超限的 approval_request 换成说明后送达控制面，审批卡照常到、连接不被 1009 关掉", async () => {
    const server = startControlPlane();
    servers.push(server);
    const huge = "参".repeat(Math.ceil(AGENT_FRAME_MAX_BYTES / 3) + 1024);
    spawnAgent(await server.url(), {
      makeRunner: (config) => ({
        ...runnerOf(config, runnerCalls()),
        async prompt(message) {
          const lane = { runId: message.runId, botId: message.botId, groupId: message.groupId };
          const view = { kind: "write" as const, path: "a.txt", preview: ["第一行"], raw: { content: huge } };
          config.send({
            type: "bot_tool_call",
            ...lane,
            callId: "call-1",
            tool: "write",
            view,
            status: "running",
            durationMs: null,
          });
          config.send({
            type: "approval_request",
            ...lane,
            callId: "call-1",
            tool: "write",
            action: "write_workspace",
            target: null,
            view,
          });
        },
      }),
    });
    const socket = await server.waitForSocket(1);
    const closes: number[] = [];
    socket.on("close", (code) => closes.push(code));
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    socket.send(JSON.stringify(promptMessage));

    const approval = await server.waitForMessage("approval_request", 1, 15_000);
    expect(approval.callId).toBe("call-1");
    expect(approval.view).toEqual({
      kind: "write",
      path: "a.txt",
      preview: ["第一行"],
      raw: `原始参数有 ${Buffer.byteLength(JSON.stringify({ content: huge }))} 字节，太大没有上传`,
    });
    expect(closes).toEqual([]);
    expect(server.uplinks.map((uplink) => [uplink.seq, uplink.type])).toEqual([
      [1, "bot_tool_call"],
      [2, "approval_request"],
    ]);
  });

  it("审批卡原始参数超限、命令 10 KiB 时命令原样送达；命令本身超限就不出卡，换成同一 run 的报错并停掉它", async () => {
    const server = startControlPlane();
    servers.push(server);
    const huge = "令".repeat(Math.ceil(AGENT_FRAME_MAX_BYTES / 3) + 1024);
    const command = `printf '${"令".repeat(10 * 1024)}' > a.txt`;
    spawnAgent(await server.url(), {
      makeRunner: (config) => ({
        ...runnerOf(config, runnerCalls()),
        async prompt(message) {
          const lane = { runId: message.runId, botId: message.botId, groupId: message.groupId };
          const ask = { type: "approval_request" as const, ...lane, tool: "bash", action: "write_workspace" as const };
          config.send({ ...ask, callId: "call-1", target: null, view: { kind: "bash", command, raw: { huge } } });
          config.send({ ...ask, callId: "call-2", target: null, view: { kind: "bash", command: huge } });
          config.send({ type: "run_done", ...lane, steps: 1, inputTokens: 2, outputTokens: 3 });
        },
      }),
    });
    const calls = runnerCalls();
    const socket = await server.waitForSocket(1);
    const closes: number[] = [];
    socket.on("close", (code) => closes.push(code));
    socket.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    socket.send(JSON.stringify(promptMessage));

    await server.waitForMessage("run_done", 1, 15_000);
    expect(server.uplinks.map((uplink) => [uplink.seq, uplink.type])).toEqual([
      [1, "approval_request"],
      [2, "agent_error"],
      [3, "run_done"],
    ]);
    const approval = await server.waitForMessage("approval_request", 1);
    expect(approval.view).toEqual({
      kind: "bash",
      command,
      raw: `原始参数有 ${Buffer.byteLength(JSON.stringify({ huge }))} 字节，太大没有上传`,
    });
    expect(await server.waitForMessage("agent_error", 1)).toEqual({
      type: "agent_error",
      code: "runner_failed",
      runId: "run-1",
      detail: expect.stringMatching(/^审批请求过长，没法完整给你看，这一步没有执行/),
    });
    expect(calls.cancellations).toEqual(["run-1"]);
    expect(closes).toEqual([]);
  });

  it("升级前落在发件箱里的超限帧，重启补发前截短，同一序号送达、连接不被 1009 关掉", async () => {
    const server = startControlPlane();
    servers.push(server);
    const directory = await tempDataDir();
    const previous = await ReliableOutbox.openForComputer(directory, "computer-1");
    const lane = { runId: RunId.parse("run-old"), botId: BotId.parse("bot-1"), groupId: GroupId.parse("group-1") };
    await previous.outbox.append({ type: "run_done", ...lane, steps: 1, inputTokens: 1, outputTokens: 1 });
    const huge = "旧".repeat(Math.ceil(AGENT_FRAME_MAX_BYTES / 3) + 1024);
    await appendFile(
      join(directory, ".agent", "outbox", previous.outbox.stream, "frames.jsonl"),
      `${JSON.stringify({
        seq: 2,
        body: {
          type: "bot_tool_call",
          ...lane,
          callId: "call-1",
          tool: "write",
          view: { kind: "write", path: "a.txt", preview: [], raw: { content: huge } },
          status: "ok",
          durationMs: 1,
        },
      })}\n`,
    );
    spawnAgent(await server.url(), { dataDir: directory });

    const socket = await server.waitForSocket(1);
    const closes: number[] = [];
    socket.on("close", (code) => closes.push(code));
    const tool = await server.waitForMessage("bot_tool_call", 1, 15_000);
    expect(tool.view.raw).toMatch(/^原始参数有 \d+ 字节，太大没有上传$/);
    expect(server.uplinks.map((uplink) => [uplink.seq, uplink.type])).toEqual([
      [1, "run_done"],
      [2, "bot_tool_call"],
    ]);
    expect(closes).toEqual([]);
  });

  it.each(["remote", "local"] as const)("welcome 报的电脑类型 %s 原样交给运行器", async (kind) => {
    const receivedConfigs: AgentRunnerConfig[] = [];
    const server = startControlPlane({ kind });
    servers.push(server);
    spawnAgent(await server.url(), {
      makeRunner: (config) => {
        receivedConfigs.push(config);
        return runnerOf(config, runnerCalls());
      },
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    const config = await poll(() => receivedConfigs[0], 3000, "运行器建好");
    expect(config.computerKind).toBe(kind);
  });

  it("第二条 config 不重建运行器，改为交给 applyConfig", async () => {
    let releaseApplyConfig: (() => void) | undefined;
    const applyConfigDone = new Promise<void>((resolve) => {
      releaseApplyConfig = resolve;
    });
    const receivedConfigs: AgentRunnerConfig[] = [];
    const server = startControlPlane();
    servers.push(server);
    spawnAgent(await server.url(), {
      makeRunner: (config) => {
        receivedConfigs.push(config);
        runnerCalls().configSkills.push(config.skills);
        return runnerOf(config, runnerCalls(), applyConfigDone);
      },
    });
    const socket = await server.waitForSocket(1);
    const secondConfig = {
      ...configMessage,
      generation: 2,
      bots: [{ id: "bot-1", role: "member", preset: null, name: "新版小服", tags: [], description: "新版客服 Bot" }],
      mcpProxy: { baseUrl: "http://localhost:3001/mcp-proxy-v2" },
    };

    try {
      socket.send(JSON.stringify(configMessage));
      await poll(() => (runnerCalls().configSkills.length === 1 ? true : undefined), 3000, "首个运行器建好");
      expect(receivedConfigs[0]?.mcpProxy).toEqual({ baseUrl: "http://localhost:3001/mcp-proxy" });
      socket.send(JSON.stringify(secondConfig));
      socket.send(JSON.stringify(promptMessage));

      await poll(
        () => (runnerCalls().appliedConfigs.length === 1 ? true : undefined),
        3000,
        "第二条 config 进入 applyConfig",
      );
      expect(runnerCalls().prompts).toEqual([]);

      releaseApplyConfig?.();
      await poll(() => (runnerCalls().prompts.length === 1 ? true : undefined), 3000, "applyConfig 完成后的 prompt");
      await server.waitForMessage("bot_text", 1, 3000);
      expect(runnerCalls().configSkills).toHaveLength(1);
      expect(runnerCalls().appliedConfigs).toHaveLength(1);
      expect(runnerCalls().appliedConfigs[0]?.bots[0]?.name).toBe("新版小服");
      expect(runnerCalls().appliedConfigs[0]?.mcpProxy).toEqual({ baseUrl: "http://localhost:3001/mcp-proxy-v2" });
    } finally {
      releaseApplyConfig?.();
    }
  });

  it("把 Chrome profile 和管道连接交给运行器", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify(configMessage));
    await poll(() => initialRunnerConfigs[0], 3000, "运行器配置");

    expect(initialRunnerConfigs[0]?.browser.profileDir).toBe("/tmp/baize-test/chrome-profile");
    await expect(initialRunnerConfigs[0]?.browser.connection()).resolves.toBe(fakeConnection);
  });

  it("连上后按间隔发心跳", async () => {
    const server = await startPair({ heartbeatMs: 50 });

    const second = await server.waitForMessage("heartbeat", 2, 3000);

    expect(Date.parse(second.at)).not.toBeNaN();
  });

  it("收到 config 再收到 prompt，回一条 done 的 bot_text", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));

    const reply = await server.waitForMessage("bot_text_done", 1, 3000);
    expect(reply.text.length).toBeGreaterThan(0);
    expect(reply.runId).toBe("run-1");
    expect(reply.botId).toBe("bot-1");
    expect(reply.groupId).toBe("group-1");
  });

  it("旧控制面发来的 context 行不带 settled，prompt 照样接住跑完，这些行按定稿交给运行器", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify(configMessage));
    socket.send(
      JSON.stringify({ ...promptMessage, context: [{ messageId: "message-0", from: "用户", text: "昨天那单呢" }] }),
    );

    const reply = await server.waitForMessage("bot_text", 1, 3000);
    expect(reply.runId, "没被当坏报文丢掉").toBe("run-1");
    expect(runnerCalls().promptContexts, "缺省的 settled 当定稿").toEqual([
      [{ messageId: "message-0", from: "用户", text: "昨天那单呢", settled: true }],
    ]);
  });

  it("config 里的 skills 原样交给运行器，没带就是 undefined", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    const skill = Skill.parse({
      id: "skill-globex",
      botId: "bot-1",
      name: "Globex 报价",
      steps: ["建报价单", "生成 PDF"],
      source: "chat",
      origin: null,
      useCount: 0,
      createdAt: "2026-09-19T00:00:00.000Z",
    });

    socket.send(JSON.stringify({ ...configMessage, skills: [skill] }));
    socket.send(JSON.stringify({ ...configMessage, generation: 2 }));
    socket.send(JSON.stringify(promptMessage));

    await server.waitForMessage("bot_text", 1, 3000);
    expect(runnerCalls().configSkills).toEqual([[skill]]);
    expect(runnerCalls().appliedConfigs.map((config) => config.skills)).toEqual([undefined]);
  });

  it("config 里的 brand 和 preferences 原样交给运行器，建运行器和后面的配置更新都带", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    const brand = { version: 2, text: "白泽：说人话，不用感叹号" };
    const preference = {
      id: "pref-1",
      botId: "bot-1",
      text: "喜欢短句",
      sourceMessageId: null,
      private: false,
      createdAt: "2026-09-19T00:00:00.000Z",
    };

    socket.send(JSON.stringify({ ...configMessage, brand, preferences: [preference] }));
    socket.send(JSON.stringify({ ...configMessage, generation: 2 }));
    socket.send(JSON.stringify(promptMessage));

    await server.waitForMessage("bot_text", 1, 3000);
    expect(initialRunnerConfigs.map(carried)).toEqual([{ brand, preferences: [preference] }]);
    expect(runnerCalls().appliedConfigs.map(carried), "后一代把手册和偏好清空也要原样到运行器").toEqual([
      { brand: null, preferences: [] },
    ]);
  });

  it("还没收到 config 的 prompt 被丢弃，只有 config 之后的那条回 bot_text", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify({ ...promptMessage, runId: "run-早了" }));
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));

    // 报文有序，所以第一条 bot_text 若来自被丢弃的那条 prompt，runId 就会对不上。
    const reply = await server.waitForMessage("bot_text", 1, 3000);
    expect(reply.runId).toBe("run-1");
    expect(server.messages.filter((message) => message.type === "bot_text")).toHaveLength(1);
    await server.waitForMessage("agent_error", 1, 3000);
    expect(
      server.messages.filter((message) => message.type === "agent_error"),
      "报错带上 runId，控制面才知道替哪个 run 收尾",
    ).toEqual([
      {
        type: "agent_error",
        code: "prompt_before_config",
        detail: "run run-早了 的 prompt 比 config 先到",
        groupId: "group-1",
        runId: "run-早了",
      },
    ]);
  });

  it("旧控制面发来缺 accountsProxy 的 config：回 config_rejected 带字段路径、不建运行器，下一条合格的 config 建好后回 config_applied", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    const { accountsProxy: _dropped, ...oldConfig } = configMessage;

    socket.send(JSON.stringify(oldConfig));
    socket.send(JSON.stringify(promptMessage));
    const rejected = await server.waitForMessage("agent_error", 1, 3000);
    expect(rejected, "被拒的 config 要报给控制面，detail 写校验不过的字段路径，generation 说明拒的是哪一代").toEqual({
      type: "agent_error",
      code: "config_rejected",
      generation: 1,
      detail: "config 不合这个电脑代理的版本，校验不过的字段：accountsProxy",
    });
    expect(
      (await server.waitForMessage("agent_error", 2, 3000)).code,
      "没建运行器，后面的 prompt 照旧丢掉并报给控制面",
    ).toBe("prompt_before_config");
    expect(runnerCalls().configSkills, "旧 config 不建运行器").toEqual([]);
    expect(server.messages.filter((message) => message.type === "config_applied")).toEqual([]);

    socket.send(JSON.stringify(configMessage));
    expect(await server.waitForMessage("config_applied", 1, 3000)).toEqual({ type: "config_applied", generation: 1 });
    expect(runnerCalls().configSkills, "合格的 config 建出运行器").toHaveLength(1);
  });

  it("代际比已应用的旧的 config 丢掉不回执；回执带上这条 config 的代际；重连后代际从头算", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    const named = (generation: number, name: string) => ({
      ...configMessage,
      generation,
      bots: [{ id: "bot-1", role: "member", preset: null, name, tags: [], description: "客服 Bot" }],
    });

    socket.send(JSON.stringify(named(2, "第二代")));
    expect(await server.waitForMessage("config_applied", 1, 3000), "回执说的是收下了哪一代").toEqual({
      type: "config_applied",
      generation: 2,
    });
    // 控制面并发重发时，先开始读快照的那条可能后到：它的代际更小，里面的账号状态是旧的。
    socket.send(JSON.stringify(named(1, "第一代")));
    socket.send(JSON.stringify(named(3, "第三代")));
    expect(await server.waitForMessage("config_applied", 2, 3000)).toEqual({ type: "config_applied", generation: 3 });
    expect(
      runnerCalls().appliedConfigs.map((config) => config.bots[0]?.name),
      "第一代比已应用的第二代旧，不交给运行器",
    ).toEqual(["第三代"]);
    expect(server.messages.filter((message) => message.type === "config_applied")).toHaveLength(2);

    const { accountsProxy: _dropped, ...oldShape } = named(4, "第四代");
    socket.send(JSON.stringify(oldShape));
    expect((await server.waitForMessage("agent_error", 1, 3000)).generation, "拒收也说清拒的是哪一代").toBe(4);

    socket.terminate();
    const second = await server.waitForSocket(2, 5000);
    await server.waitForMessage("hello", 2, 5000);
    second.send(JSON.stringify(named(1, "重连后的第一代")));
    expect(await server.waitForMessage("config_applied", 3, 3000), "代际按连接算，新连接的第一代不算旧").toEqual({
      type: "config_applied",
      generation: 1,
    });
    expect(runnerCalls().appliedConfigs.map((config) => config.bots[0]?.name)).toEqual(["第三代", "重连后的第一代"]);
  });

  it("旧连接的 config 还在 applyConfig 里时重连：它做完不更新代际、不经新连接回执，新连接的第一代照常生效", async () => {
    let releaseApplyConfig!: () => void;
    const applyConfigDone = new Promise<void>((resolve) => {
      releaseApplyConfig = resolve;
    });
    const server = startControlPlane();
    servers.push(server);
    spawnAgent(await server.url(), {
      backoff: { initialMs: 50, maxMs: 50, factor: 1 },
      makeRunner: (config) => runnerOf(config, runnerCalls(), applyConfigDone),
    });
    const named = (generation: number, name: string) => ({
      ...configMessage,
      generation,
      bots: [{ id: "bot-1", role: "member", preset: null, name, tags: [], description: "客服 Bot" }],
    });
    const first = await server.waitForSocket(1);
    first.send(JSON.stringify(named(1, "第一条连接的第一代")));
    await server.waitForMessage("config_applied", 1, 3000);

    first.send(JSON.stringify(named(7, "第一条连接的第七代")));
    await poll(() => (runnerCalls().appliedConfigs.length === 1 ? true : undefined), 3000, "旧连接进入 applyConfig");
    first.terminate();
    const second = await server.waitForSocket(2, 5000);
    await server.waitForMessage("hello", 2, 5000);
    second.send(JSON.stringify(named(1, "第二条连接的第一代")));
    releaseApplyConfig();

    expect(await server.waitForMessage("config_applied", 2, 3000), "新连接只确认自己的第一代").toEqual({
      type: "config_applied",
      generation: 1,
    });
    expect(
      server.messages.filter((message) => message.type === "config_applied"),
      "旧连接那一代做完了也不回执",
    ).toEqual([
      { type: "config_applied", generation: 1 },
      { type: "config_applied", generation: 1 },
    ]);
    expect(
      runnerCalls().appliedConfigs.map((config) => config.bots[0]?.name),
      "运行器最后停在新连接那份配置上",
    ).toEqual(["第一条连接的第七代", "第二条连接的第一代"]);
  });

  it("两条 config 背靠背到达、前一条的 applyConfig 卡住：后一条等它做完才进运行器，最终生效的是后一条", async () => {
    // 「旧不盖新」靠全局 inbox 串行：并发处理的话，后一代先做完、前一代卡住的晚做完，运行器会停在旧的那份上。
    // 改成并发处理时这条会红；到那时要改成按连接重放最新配置，不能只靠做完后核连接来源。
    let releaseSecond!: () => void;
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const entered: string[] = [];
    const tookEffect: string[] = [];
    const server = startControlPlane();
    servers.push(server);
    spawnAgent(await server.url(), {
      makeRunner: (config) => ({
        ...runnerOf(config, runnerCalls()),
        applyConfig: async (next) => {
          const name = next.bots[0]?.name ?? "";
          entered.push(name);
          if (name === "第二代") await secondBlocked;
          tookEffect.push(name);
        },
      }),
    });
    const named = (generation: number, name: string) => ({
      ...configMessage,
      generation,
      bots: [{ id: "bot-1", role: "member", preset: null, name, tags: [], description: "客服 Bot" }],
    });
    const socket = await server.waitForSocket(1);

    try {
      socket.send(JSON.stringify(named(1, "第一代")));
      await server.waitForMessage("config_applied", 1, 3000);

      socket.send(JSON.stringify(named(2, "第二代")));
      socket.send(JSON.stringify(named(3, "第三代")));
      // ws 按帧的顺序处理：ping 在第三代之后到，代理的 message 回调已经为第三代跑过，pong 才会回来。
      const ponged = new Promise<void>((resolve) => socket.once("pong", () => resolve()));
      socket.ping();
      await ponged;
      expect(entered, "第二代还卡着，第三代不能先进运行器").toEqual(["第二代"]);

      releaseSecond();
      await server.waitForMessage("config_applied", 3, 3000);
      expect(tookEffect, "先后生效，最后停在第三代上").toEqual(["第二代", "第三代"]);
      expect(
        server.messages.filter((message) => message.type === "config_applied").map((message) => message.generation),
      ).toEqual([1, 2, 3]);
    } finally {
      releaseSecond();
    }
  });

  it("已应用新代际后，晚到的旧代际 config 就算不合版本也按代际丢掉，不回 config_rejected", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify({ ...configMessage, generation: 3 }));
    await server.waitForMessage("config_applied", 1, 3000);

    const { accountsProxy: _dropped, ...staleOldShape } = { ...configMessage, generation: 2 };
    socket.send(JSON.stringify(staleOldShape));
    socket.send(JSON.stringify({ ...configMessage, generation: 4 }));
    await server.waitForMessage("config_applied", 2, 3000);

    expect(
      server.messages.filter((message) => message.type === "agent_error"),
      "旧代际先按代际丢，轮不到校验形状，控制面不会被旧拒收卡住",
    ).toEqual([]);
  });

  it("坏报文只被丢弃，不拖垮连接", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send("这不是 JSON");
    socket.send(JSON.stringify({ type: "没这种报文" }));
    socket.send(JSON.stringify({ type: "prompt", runId: "run-1" }));
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));

    const reply = await server.waitForMessage("bot_text", 1, 3000);
    expect(reply.done).toBe(false);
  });

  it.each(["approved", "rejected", "voided", "timed_out"] as const)(
    "approval_result 原样转发 %s outcome",
    async (outcome) => {
      const server = await startPair();
      const socket = await server.waitForSocket(1);

      socket.send(JSON.stringify(configMessage));
      socket.send(JSON.stringify({ type: "approval_result", runId: "run-1", callId: "call-1", outcome }));
      socket.send(JSON.stringify(promptMessage));

      // 报文有序，等到 prompt 的回复就说明前面那条也处理完了。
      await server.waitForMessage("bot_text", 1, 3000);
      expect(runnerCalls().approvals).toEqual([{ runId: "run-1", callId: "call-1", outcome }]);
    },
  );

  it("poker_result 报文到达后调用运行器的 pokerResult，成功和中文拒绝都原样转发", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify({ type: "poker_result", runId: "run-1", callId: "act-1", result: { ok: true } }));
    socket.send(
      JSON.stringify({
        type: "poker_result",
        runId: "run-1",
        callId: "act-2",
        result: { ok: false, error: "加注额不足" },
      }),
    );
    socket.send(JSON.stringify(promptMessage));
    await server.waitForMessage("bot_text");
    expect(runnerCalls().pokerResults).toEqual([
      { runId: "run-1", callId: "act-1", result: { ok: true } },
      { runId: "run-1", callId: "act-2", result: { ok: false, error: "加注额不足" } },
    ]);
  });

  it("prompt 等出牌回执时仍派发 poker_result，让这次 run 收尾", async () => {
    const server = startControlPlane();
    servers.push(server);
    let release!: () => void;
    const decision = new Promise<void>((resolve) => {
      release = resolve;
    });
    spawnAgent(await server.url(), {
      makeRunner: (config) => ({
        ...runnerOf(config, runnerCalls()),
        async prompt(message) {
          config.send({
            type: "poker_act",
            runId: message.runId,
            callId: "act-waiting",
            handId: "hand-1" as Extract<AgentToControl, { type: "poker_act" }>["handId"],
            seq: 1,
            action: { kind: "fold" },
          });
          await decision;
          config.send({
            type: "run_done",
            runId: message.runId,
            botId: message.botId,
            groupId: message.groupId,
            steps: 1,
            inputTokens: 1,
            outputTokens: 1,
          });
        },
        pokerResult(runId, callId, result) {
          runnerCalls().pokerResults.push({ runId, callId, result });
          release();
        },
      }),
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));
    const act = await server.waitForMessage("poker_act");
    socket.send(JSON.stringify({ type: "poker_result", runId: act.runId, callId: act.callId, result: { ok: true } }));
    expect((await server.waitForMessage("run_done")).runId).toBe(act.runId);
    expect(runnerCalls().pokerResults).toEqual([{ runId: "run-1", callId: "act-waiting", result: { ok: true } }]);
  });

  it("电脑收 browser_login：登录页上屏，登上后先撤回画面再回一条 login_state", async () => {
    const server = startControlPlane();
    servers.push(server);
    const chrome = loginChrome();
    spawnAgent(await server.url(), { makeChrome: chrome.factory });
    const socket = await server.waitForSocket(1);

    socket.send(
      JSON.stringify({ type: "browser_login", accountId: "account-1", platform: "xiaohongshu", attempt: "try-1" }),
    );
    const shown = await server.waitForLiveSession((session) => session.purpose.kind === "login");
    chrome.signIn("tab-1", "白泽工厂日记");

    await expect(server.waitForMessage("login_state")).resolves.toEqual({
      type: "login_state",
      accountId: "account-1",
      state: { login: "valid", handle: "白泽工厂日记" },
    });
    expect(shown.purpose).toEqual({
      kind: "login",
      accountId: "account-1",
      platform: "xiaohongshu",
      attempt: "try-1",
    });
    expect(server.live, "画面的 closed 先于 login_state 到").toContainEqual({ t: "closed", liveId: shown.liveId });
    expect(chrome.closed(), "登录页关掉").toEqual(["tab-1"]);
  });

  it("第二份 config 的 hub 和 key 交给运行器，排队发布在下载时才读取最新配置", async () => {
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const downloads: Array<{ path: string; authorization: string | undefined }> = [];
    const hub = createServer((request, response) => {
      downloads.push({ path: request.url ?? "", authorization: request.headers.authorization });
      response.writeHead(200, { "content-type": "image/png" }).end(bytes);
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    const address = hub.address() as AddressInfo;
    const firstConfig = {
      ...configMessage,
      hub: { baseUrl: `http://127.0.0.1:${address.port}/old-hub` },
    };
    const secondConfig = {
      ...firstConfig,
      generation: 2,
      hub: { baseUrl: `http://127.0.0.1:${address.port}/new-hub` },
      modelGateway: { ...firstConfig.modelGateway, apiKey: "rotated-key" },
    };
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let connectionCalls = 0;
    const server = startControlPlane();
    servers.push(server);
    const dataDir = await tempDataDir();
    spawnAgent(await server.url(), {
      dataDir,
      makeChrome: () => ({
        ...fakeChrome(),
        connection: async () => {
          connectionCalls += 1;
          if (connectionCalls === 1) await firstBlocked;
          throw new Error("验图完成，测试不连接平台");
        },
      }),
    });
    const publishMessage = (draftId: string, botId: string) => ({
      type: "publish_draft",
      draftId,
      botId,
      accountId: "account-1",
      platform: "xiaohongshu",
      content: {
        kind: "post",
        title: "跨电脑配图",
        text: "从当前中枢取回配图",
        images: [{ kind: "attachment", attachmentId: "attachment-1", sha256, mime: "image/png" }],
        github: null,
      },
      attempt: "2026-10-14T00:00:00.000Z",
    });
    try {
      const socket = await server.waitForSocket(1);
      socket.send(JSON.stringify(firstConfig));
      await server.waitForMessage("config_applied", 1);
      expect(initialRunnerConfigs[0]?.hub).toEqual(firstConfig.hub);
      expect(initialRunnerConfigs[0]?.modelGateway).toEqual(firstConfig.modelGateway);
      socket.send(JSON.stringify(publishMessage("draft-1", "bot-1")));
      await poll(() => (connectionCalls === 1 ? true : undefined), 3000, "第一条发布下载完并占住队列");

      socket.send(JSON.stringify(publishMessage("draft-2", "bot-2")));
      socket.send(JSON.stringify(secondConfig));
      await server.waitForMessage("config_applied", 2);
      expect(runnerCalls().appliedConfigs[0]?.hub).toEqual(secondConfig.hub);
      expect(runnerCalls().appliedConfigs[0]?.modelGateway).toEqual(secondConfig.modelGateway);
      expect(downloads, "第二条发布还在排队，尚未下载").toEqual([
        { path: "/old-hub/attachments/attachment-1", authorization: "Bearer dev-key" },
      ]);

      releaseFirst?.();
      await server.waitForMessage("publish_result", 1);
      await expect(server.waitForMessage("publish_result", 2)).resolves.toMatchObject({
        draftId: "draft-2",
        result: { status: "failed", reason: "error", detail: "发布出错：验图完成，测试不连接平台" },
      });
      expect(downloads).toEqual([
        { path: "/old-hub/attachments/attachment-1", authorization: "Bearer dev-key" },
        { path: "/new-hub/attachments/attachment-1", authorization: "Bearer rotated-key" },
      ]);
      expect(readFileSync(join(dataDir, "bot-2", "drafts", `${sha256}.png`))).toEqual(bytes);
      expect(connectionCalls).toBe(2);
    } finally {
      releaseFirst?.();
      hub.closeAllConnections();
      await new Promise<void>((resolve, reject) => hub.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("config 尚未下发时发布附件返回固定中文错误，不连接浏览器", async () => {
    let connectionCalls = 0;
    const server = startControlPlane();
    servers.push(server);
    spawnAgent(await server.url(), {
      makeChrome: () => ({
        ...fakeChrome(),
        connection: async () => {
          connectionCalls += 1;
          return fakeConnection;
        },
      }),
    });
    const socket = await server.waitForSocket(1);
    socket.send(
      JSON.stringify({
        type: "publish_draft",
        draftId: "draft-1",
        botId: "bot-1",
        accountId: "account-1",
        platform: "xiaohongshu",
        content: {
          kind: "post",
          title: "等待附件配置",
          text: "配置没到不能下载",
          images: [{ kind: "attachment", attachmentId: "attachment-1", sha256: "a".repeat(64), mime: "image/png" }],
          github: null,
        },
        attempt: "2026-10-14T00:00:00.000Z",
      }),
    );
    await expect(server.waitForMessage("publish_result")).resolves.toMatchObject({
      result: { status: "failed", reason: "error", detail: "发布出错：附件配置尚未下发" },
    });
    expect(connectionCalls).toBe(0);
  });

  it("publish_draft 交给发布器时带上助理浏览器和数据目录", async () => {
    const server = startControlPlane();
    servers.push(server);
    const dataDir = await tempDataDir();
    const bytes = Buffer.from("起草时拷下来的图");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const drafts = join(dataDir, "bot-x", "drafts");
    await mkdir(drafts, { recursive: true });
    await writeFile(join(drafts, `${sha256}.png`), bytes);
    let connectionCalls = 0;
    spawnAgent(await server.url(), {
      dataDir,
      makeChrome: () => ({
        ...fakeChrome(),
        connection: async () => {
          connectionCalls += 1;
          return fakeConnection;
        },
      }),
    });
    const socket = await server.waitForSocket(1);

    socket.send(
      JSON.stringify({
        type: "publish_draft",
        draftId: "draft-1",
        botId: "bot-x",
        accountId: "account-1",
        platform: "xiaohongshu",
        content: {
          kind: "post",
          title: "周一早安",
          text: "新的一周从一杯咖啡开始",
          images: [{ path: join(drafts, `${sha256}.png`), sha256 }],
          github: null,
        },
        attempt: "2026-09-26T08:00:00.000Z",
      }),
    );

    // 配图校验认的是代理的数据目录，过了才去要助理 Chrome 的连接；这台假 Chrome 不接命令，所以回 error。
    await expect(server.waitForMessage("publish_result", 1, 10_000)).resolves.toMatchObject({
      type: "publish_result",
      draftId: "draft-1",
      attempt: "2026-09-26T08:00:00.000Z",
      result: { status: "failed", reason: "error" },
    });
    expect(connectionCalls, "发布器拿到的是代理的助理浏览器，配图也在代理的数据目录里认过了").toBe(1);
  });

  it("远程电脑的发布器和 Bot 用同一个助理 Chrome：开发布页撞上登录页回 login_expired", async () => {
    const server = startControlPlane();
    servers.push(server);
    const wall = startLoginWallPipe();
    let launches = 0;
    const dataDir = await tempDataDir();
    const bytes = Buffer.from("远程电脑上起草时拷下来的图");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const drafts = join(dataDir, "bot-1", "drafts");
    await mkdir(drafts, { recursive: true });
    await writeFile(join(drafts, `${sha256}.png`), bytes);
    spawnAgent(await server.url(), {
      dataDir,
      makeChrome: (options) =>
        startAssistantChrome({
          ...options,
          platform: "linux",
          launchChrome: async () => {
            launches += 1;
            const stopped = new AbortController();
            const exited = new Promise<void>((resolve) => stopped.signal.addEventListener("abort", () => resolve()));
            return { pid: process.pid, exited, pipe: wall.pipe, stop: async () => stopped.abort() };
          },
        }),
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    socket.send(
      JSON.stringify({
        type: "publish_draft",
        draftId: "draft-1",
        botId: "bot-1",
        accountId: "account-1",
        platform: "xiaohongshu",
        content: {
          kind: "post",
          title: "周一早安",
          text: "新的一周从一杯咖啡开始",
          images: [{ path: join(drafts, `${sha256}.png`), sha256 }],
          github: null,
        },
        attempt: "2026-09-26T08:00:00.000Z",
      }),
    );

    await expect(
      server.waitForMessage("publish_result", 1, 10_000),
      "远程电脑上的登录态就在这个 profile 里，过期了引用户去画面上重新扫码；以前这里回 error「这台电脑没有助理浏览器」",
    ).resolves.toEqual({
      type: "publish_result",
      draftId: "draft-1",
      attempt: "2026-09-26T08:00:00.000Z",
      result: { status: "failed", reason: "login_expired", detail: "小红书登录过期了，到账号页重新扫码登录后再发" },
    });
    expect(launches, "发布器起了这台电脑上的助理 Chrome").toBe(1);
    expect(wall.commands(), "发布器开自己的后台标签页去发布页，看到登录页就关掉这一页").toEqual([
      "Browser.getVersion",
      "Target.createTarget",
      "Target.attachToTarget",
      "Emulation.setFocusEmulationEnabled",
      "Page.navigate",
      "Page.getFrameTree",
      "Page.createIsolatedWorld",
      "Runtime.evaluate",
      "Target.closeTarget",
    ]);
    const botBrowser = (await poll(() => initialRunnerConfigs.at(-1), 3000, "运行器收到 config")).browser;
    expect(botBrowser.profileDir).toBe(chromeProfileDir(dataDir));
    const connection = await botBrowser.connection();
    await connection.send("Target.createTarget", { url: "about:blank", background: true });
    expect(launches, "Bot 的浏览器工具接着用发布器起的那个 Chrome，不另起").toBe(1);
    expect(wall.commands().at(-1)).toBe("Target.createTarget");
  });

  it.each([
    ["启动就失败", "window_failed", async (): Promise<never> => Promise.reject(new Error("没装 Chrome"))],
    ["一直起不来", "timed_out", (): Promise<never> => new Promise<never>(() => {})],
  ] as const)("Chrome %s时 browser_login 回 failed %s，不说账号过期", async (_label, reason, launchChrome) => {
    const server = startControlPlane();
    servers.push(server);
    spawnAgent(await server.url(), {
      dataDir: await tempDataDir(),
      loginTimeoutMs: 300,
      makeChrome: (options) =>
        startAssistantChrome({
          ...options,
          launchChrome,
          activateProcess: async () => {},
          backgroundProcess: async () => {},
        }),
    });
    const socket = await server.waitForSocket(1);

    socket.send(
      JSON.stringify({ type: "browser_login", accountId: "account-1", platform: "xiaohongshu", attempt: "try-1" }),
    );

    await expect(server.waitForMessage("login_state", 1, 3000)).resolves.toEqual({
      type: "login_state",
      accountId: "account-1",
      state: { login: "failed", reason, attempt: "try-1" },
    });
  });

  it("两个账号的登录互不等：先登上的先报，另一个到点回 timed_out", async () => {
    const server = startControlPlane();
    servers.push(server);
    const chrome = loginChrome();
    spawnAgent(await server.url(), { loginTimeoutMs: 2000, makeChrome: chrome.factory });
    const socket = await server.waitForSocket(1);

    for (const [accountId, attempt] of [
      ["account-1", "try-1"],
      ["account-2", "try-2"],
    ])
      socket.send(JSON.stringify({ type: "browser_login", accountId, platform: "xiaohongshu", attempt }));
    await server.waitForLiveSession((session) => session.purpose.kind === "login", 2);
    chrome.signIn("tab-2", "白泽二号");
    await server.waitForMessage("login_state", 2, 5000);

    expect(server.messages.filter((message) => message.type === "login_state")).toEqual([
      { type: "login_state", accountId: "account-2", state: { login: "valid", handle: "白泽二号" } },
      {
        type: "login_state",
        accountId: "account-1",
        state: { login: "failed", reason: "timed_out", attempt: "try-1" },
      },
    ]);
  });

  it("画面上点了放弃的、被同一账号新登录顶掉的，都不回 login_state", async () => {
    const server = startControlPlane();
    servers.push(server);
    const chrome = loginChrome();
    spawnAgent(await server.url(), { makeChrome: chrome.factory });
    const socket = await server.waitForSocket(1);
    const login = (accountId: string, attempt: string): void =>
      socket.send(JSON.stringify({ type: "browser_login", accountId, platform: "xiaohongshu", attempt }));

    login("account-1", "try-1");
    const superseded = await server.waitForLiveSession(attemptIs("try-1"));
    login("account-1", "try-2");
    const abandoned = await server.waitForLiveSession(attemptIs("try-2"));
    socket.send(Buffer.from(encodeLive({ t: "end", liveId: abandoned.liveId, action: "abandon" })));
    await poll(() => (chrome.closed().length === 2 ? true : undefined), 3000, "两张登录页都关了");
    login("account-2", "try-3");
    await server.waitForLiveSession(attemptIs("try-3"));
    chrome.signIn("tab-3", "白泽二号");
    await server.waitForMessage("login_state");

    expect(server.messages.filter((message) => message.type === "login_state")).toEqual([
      { type: "login_state", accountId: "account-2", state: { login: "valid", handle: "白泽二号" } },
    ]);
    expect(server.live).toContainEqual({ t: "closed", liveId: superseded.liveId });
    expect(server.live).toContainEqual({ t: "closed", liveId: abandoned.liveId });
    expect(chrome.closed()).toEqual(["tab-1", "tab-2", "tab-3"]);
  });

  it("断线期间完成的登录结果全部落盘，重连后按序补发", async () => {
    const server = startControlPlane({ holdWelcomeAfter: 1 });
    servers.push(server);
    const chrome = loginChrome();
    const logs: string[] = [];
    const directory = await tempDataDir();
    spawnAgent(await server.url(), {
      dataDir: directory,
      backoff: { initialMs: 200, maxMs: 200, factor: 1 },
      log: (line) => logs.push(line),
      makeChrome: chrome.factory,
    });
    const first = await server.waitForSocket(1);
    const hello = await server.waitForMessage("hello", 1);
    for (const [accountId, attempt] of [
      ["account-1", "try-1"],
      ["account-2", "try-2"],
      ["account-3", "try-3"],
    ])
      first.send(JSON.stringify({ type: "browser_login", accountId, platform: "xiaohongshu", attempt }));
    await server.waitForLiveSession((session) => session.purpose.kind === "login", 3);
    await poll(
      () =>
        server.messages.filter((message) => message.type === "downlink_ack").at(-1)?.upTo === 3 ? true : undefined,
      3000,
      "代理持久化并确认三条登录请求",
    );

    first.terminate();
    await poll(() => (logs.some((line) => line.includes("后重连")) ? true : undefined), 3000, "代理发现断线");
    const journaled = journalLines(join(directory, ".agent", "outbox", hello.uplinkStream, "frames.jsonl"));
    chrome.destroy("tab-1");
    await journaled(1);
    chrome.signIn("tab-2", "白泽工厂日记");
    await journaled(2);
    chrome.signIn("tab-3", "白泽二号");
    await journaled(3);

    const second = await server.waitForSocket(2);
    await server.waitForMessage("hello", 2);
    second.send(
      JSON.stringify({ type: "welcome", ownerId: "owner-1", kind: "local", serverTime: new Date().toISOString() }),
    );
    second.send(JSON.stringify(configMessage));
    await server.waitForMessage("config_applied", 1);
    await server.waitForMessage("login_state", 3);

    expect(server.messages.filter((message) => message.type === "login_state")).toEqual([
      {
        type: "login_state",
        accountId: "account-1",
        state: { login: "failed", reason: "window_failed", attempt: "try-1" },
      },
      { type: "login_state", accountId: "account-2", state: { login: "valid", handle: "白泽工厂日记" } },
      { type: "login_state", accountId: "account-3", state: { login: "valid", handle: "白泽二号" } },
    ]);
  });

  it("断线期间的登录结果会补发，连接恢复后完成的新结果接在后面", async () => {
    const server = startControlPlane({ holdWelcomeAfter: 1 });
    servers.push(server);
    const chrome = loginChrome();
    const logs: string[] = [];
    const directory = await tempDataDir();
    spawnAgent(await server.url(), {
      dataDir: directory,
      backoff: { initialMs: 200, maxMs: 200, factor: 1 },
      log: (line) => logs.push(line),
      makeChrome: chrome.factory,
    });
    const first = await server.waitForSocket(1);
    await server.waitForMessage("hello", 1);
    for (const [accountId, attempt] of [
      ["account-1", "try-1"],
      ["account-2", "try-2"],
    ])
      first.send(JSON.stringify({ type: "browser_login", accountId, platform: "xiaohongshu", attempt }));
    await server.waitForLiveSession((session) => session.purpose.kind === "login", 2);
    await poll(
      () =>
        server.messages.filter((message) => message.type === "downlink_ack").at(-1)?.upTo === 2 ? true : undefined,
      3000,
      "代理确认两条登录请求",
    );

    first.terminate();
    await poll(() => (logs.some((line) => line.includes("后重连")) ? true : undefined), 3000, "代理发现断线");
    const second = await server.waitForSocket(2);
    const hello = await server.waitForMessage("hello", 2);
    chrome.destroy("tab-1");
    await journalLines(join(directory, ".agent", "outbox", hello.uplinkStream, "frames.jsonl"))(1);
    second.send(welcomeFrame());
    await server.waitForMessage("login_state", 1);
    chrome.signIn("tab-2", "白泽工厂日记");
    await server.waitForMessage("login_state", 2);

    expect(server.messages.filter((message) => message.type === "login_state")).toEqual([
      {
        type: "login_state",
        accountId: "account-1",
        state: { login: "failed", reason: "window_failed", attempt: "try-1" },
      },
      { type: "login_state", accountId: "account-2", state: { login: "valid", handle: "白泽工厂日记" } },
    ]);
  });

  it.runIf(process.platform === "darwin")(
    "代理正常停机后，这个 profile 的 Chrome 不在了",
    async () => {
      const server = startControlPlane();
      servers.push(server);
      const directory = await tempDataDir();
      const connections: Promise<CdpConnection>[] = [];
      const agent = spawnAgent(await server.url(), {
        dataDir: directory,
        makeChrome: startAssistantChrome,
        makeRunner: (config) => {
          connections.push(config.browser.connection());
          return runnerOf(config, runnerCalls());
        },
      });
      const socket = await server.waitForSocket(1);
      socket.send(JSON.stringify(configMessage));
      await poll(() => connections[0], 3000, "运行器要管道连接");
      await connections[0];
      const running = await profileChromePids(chromeProfileDir(directory));
      expect(running, "前提：运行器要过连接之后这个 profile 有一个 Chrome").toHaveLength(1);

      await agent.stop();

      expect(await profileChromePids(chromeProfileDir(directory))).toEqual([]);
    },
    30_000,
  );

  it("prompt 等审批时仍派发后续 approval_result，让这次 run 收尾", async () => {
    const server = startControlPlane();
    servers.push(server);
    let started = false;
    let release: (() => void) | undefined;
    const decision = new Promise<void>((resolve) => {
      release = resolve;
    });
    const approvals: Array<{ runId: RunId; callId: string; outcome: ApprovalOutcome }> = [];
    agents.push(
      startAgent({
        url: await server.url(),
        computerId: ComputerId.parse("computer-1"),
        token: "dev-token",
        version: "0.1.0",
        log: () => {},
        makeRunner: (config) => ({
          prompt: async (message) => {
            started = true;
            await decision;
            config.send({
              type: "run_done",
              runId: message.runId,
              botId: message.botId,
              groupId: message.groupId,
              steps: 1,
              inputTokens: 1,
              outputTokens: 1,
            });
          },
          approve: (runId, callId, outcome) => {
            approvals.push({ runId, callId, outcome });
            if (runId === "run-1" && callId === "call-1" && outcome === "approved") release?.();
          },
          pokerResult: () => {},
          cancel: () => {},
          pause: async () => {},
          resume: async () => {},
          activeRuns: () => [],
          applyConfig: async () => {},
          stop: async () => {},
        }),
      }),
    );

    try {
      const socket = await server.waitForSocket(1);
      socket.send(JSON.stringify(configMessage));
      socket.send(JSON.stringify(promptMessage));
      await poll(() => (started ? true : undefined), 3000, "运行器开始等待审批");
      socket.send(JSON.stringify({ type: "approval_result", runId: "run-1", callId: "call-1", outcome: "approved" }));

      const done = await server.waitForMessage("run_done", 1, 3000);
      expect(done.runId).toBe("run-1");
      expect(approvals).toEqual([{ runId: "run-1", callId: "call-1", outcome: "approved" }]);
    } finally {
      release?.();
    }
  });

  it("resume 补跑时 inbox 不被堵住：紧跟的 approval_result 先送到运行器", async () => {
    const server = startControlPlane();
    servers.push(server);
    let runnerCreated = false;
    let resumeStarted = false;
    let releaseResume!: () => void;
    const resumeDone = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const approvals: Array<{ runId: RunId; callId: string; outcome: ApprovalOutcome }> = [];
    agents.push(
      startAgent({
        url: await server.url(),
        computerId: ComputerId.parse("computer-1"),
        token: "dev-token",
        version: "0.1.0",
        log: () => {},
        makeRunner: () => {
          runnerCreated = true;
          return {
            applyConfig: async () => {},
            prompt: async () => {},
            approve: (runId, callId, outcome) => approvals.push({ runId, callId, outcome }),
            pokerResult: () => {},
            cancel: () => {},
            pause: async () => {},
            resume: async () => {
              resumeStarted = true;
              await resumeDone;
            },
            activeRuns: () => [],
            stop: async () => {},
          };
        },
      }),
    );

    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await poll(() => (runnerCreated ? true : undefined), 3000, "运行器建好");
    socket.send(JSON.stringify({ type: "resume", botId: "bot-1" }));
    await poll(() => (resumeStarted ? true : undefined), 3000, "resume 开始补跑");
    socket.send(JSON.stringify({ type: "approval_result", runId: "run-1", callId: "call-1", outcome: "approved" }));

    await poll(() => (approvals.length === 1 ? true : undefined), 3000, "审批结论送到运行器");
    expect(approvals).toEqual([{ runId: "run-1", callId: "call-1", outcome: "approved" }]);
    releaseResume();
  });

  it("run 收尾对账期间来 config：后面的审批结论仍送达，两条 run 都 run_done", async () => {
    const server = startControlPlane();
    servers.push(server);
    let runnerCreated = false;
    let firstRunFinalizing = false;
    let configDuringFinalizing = false;
    let firstRunStarted = false;
    let releaseFirstRun!: () => void;
    const firstRunDone = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });
    let approveSecondRun!: () => void;
    const secondApproval = new Promise<void>((resolve) => {
      approveSecondRun = resolve;
    });
    const approved: Array<{ runId: RunId; callId: string; outcome: ApprovalOutcome }> = [];
    const appliedConfigs: RunnerConfig[] = [];
    agents.push(
      startAgent({
        url: await server.url(),
        computerId: ComputerId.parse("computer-1"),
        token: "dev-token",
        version: "0.1.0",
        log: () => {},
        makeRunner: (config) => {
          runnerCreated = true;
          return {
            async applyConfig(nextConfig) {
              appliedConfigs.push(nextConfig);
              configDuringFinalizing = firstRunFinalizing;
            },
            async prompt(message) {
              if (message.runId === "run-1") {
                firstRunStarted = true;
                firstRunFinalizing = true;
                await firstRunDone;
                config.send({
                  type: "run_done",
                  runId: message.runId,
                  botId: message.botId,
                  groupId: message.groupId,
                  steps: 1,
                  inputTokens: 1,
                  outputTokens: 1,
                });
                firstRunFinalizing = false;
                return;
              }
              config.send({
                type: "approval_request",
                runId: message.runId,
                botId: message.botId,
                groupId: message.groupId,
                callId: "call-2",
                tool: "send_email",
                action: "message_person",
                target: null,
                view: { kind: "mcp", server: "客服工具", tool: "send_email", params: [], raw: "发一封报价邮件" },
              });
              await secondApproval;
              config.send({
                type: "run_done",
                runId: message.runId,
                botId: message.botId,
                groupId: message.groupId,
                steps: 1,
                inputTokens: 1,
                outputTokens: 1,
              });
            },
            approve: (runId, callId, outcome) => {
              approved.push({ runId, callId, outcome });
              approveSecondRun();
            },
            pokerResult: () => {},
            cancel: () => {},
            pause: async () => {},
            resume: async () => {},
            activeRuns: () => [],
            stop: async () => {},
          };
        },
      }),
    );

    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await poll(() => (runnerCreated ? true : undefined), 3000, "运行器建好");
    socket.send(JSON.stringify({ ...promptMessage, runId: "run-1" }));
    await poll(() => (firstRunStarted ? true : undefined), 3000, "run-1 进入收尾对账");
    firstRunFinalizing = true;
    socket.send(
      JSON.stringify({
        ...configMessage,
        generation: 2,
        bots: [{ id: "bot-1", role: "member", preset: null, name: "小服", tags: [], description: "新版客服 Bot" }],
      }),
    );
    socket.send(JSON.stringify({ ...promptMessage, runId: "run-2", text: "发报价邮件" }));
    await server.waitForMessage("approval_request", 1, 3000);
    releaseFirstRun();
    await server.waitForMessage("run_done", 1, 3000);
    socket.send(JSON.stringify({ type: "approval_result", runId: "run-2", callId: "call-2", outcome: "approved" }));
    await poll(() => (approved.length === 1 ? true : undefined), 3000, "run-2 的审批结论送到运行器");
    await server.waitForMessage("run_done", 2, 3000);

    expect(configDuringFinalizing).toBe(true);
    expect(appliedConfigs).toHaveLength(1);
    expect(approved).toEqual([{ runId: "run-2", callId: "call-2", outcome: "approved" }]);
    expect(server.messages.filter((message) => message.type === "run_done").map((message) => message.runId)).toEqual([
      "run-1",
      "run-2",
    ]);
  });

  it("config 之前到的 approval_result 被丢弃，不会在建好运行器后补发", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify({ type: "approval_result", runId: "run-早了", callId: "call-1", outcome: "approved" }));
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));

    await server.waitForMessage("bot_text", 1, 3000);
    expect(runnerCalls().approvals).toEqual([]);
  });

  it("pause 和 resume 报文到达后按顺序调用运行器的 pause 和 resume", async () => {
    const server = await startPair();
    const socket = await server.waitForSocket(1);

    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify({ type: "pause", botId: "bot-1" }));
    socket.send(JSON.stringify({ type: "resume", botId: "bot-1" }));
    socket.send(JSON.stringify(promptMessage));

    await server.waitForMessage("bot_text", 1, 3000);
    expect(runnerCalls().paused).toEqual(["bot-1"]);
    expect(runnerCalls().resumed).toEqual(["bot-1"]);
  });

  it("停机时运行器的放弃审批和 run_done 先送到控制面再断开", async () => {
    const server = startControlPlane();
    servers.push(server);
    const order: string[] = [];
    server.onConnection((socket) => {
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as { type?: string; body?: { type?: string } };
        const type = frame.type === "uplink" || frame.body !== undefined ? frame.body?.type : frame.type;
        if (type !== undefined && type !== "hello") order.push(type);
      });
      socket.on("close", () => order.push("closed"));
    });
    const handle = startAgent({
      url: await server.url(),
      computerId: ComputerId.parse("computer-1"),
      token: "dev-token",
      version: "0.1.0",
      log: () => {},
      makeRunner: (config) => ({
        applyConfig: async () => {},
        async prompt(message) {
          config.send({
            type: "approval_request",
            runId: message.runId,
            botId: message.botId,
            groupId: message.groupId,
            callId: "call-1",
            tool: "send_email",
            action: "message_person",
            target: null,
            view: { kind: "mcp", server: "客服工具", tool: "send_email", params: [], raw: {} },
          });
        },
        approve: () => {},
        pokerResult: () => {},
        cancel: () => {},
        pause: async () => {},
        resume: async () => {},
        activeRuns: () => [RunId.parse("run-1")],
        async stop() {
          config.send({
            type: "approval_abandoned",
            runId: RunId.parse("run-1"),
            callId: "call-1",
            reason: "stopped",
          });
          config.send({
            type: "run_done",
            runId: RunId.parse("run-1"),
            botId: BotId.parse("bot-1"),
            groupId: GroupId.parse("group-1"),
            steps: 1,
            inputTokens: 10,
            outputTokens: 2,
          });
        },
      }),
    });
    agents.push(handle);
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    socket.send(JSON.stringify(promptMessage));
    await server.waitForMessage("approval_request", 1, 3000);

    await handle.stop();
    await poll(() => (order.includes("closed") ? true : undefined), 3000, "连接关闭");

    expect(server.messages.find((message) => message.type === "approval_abandoned")).toEqual({
      type: "approval_abandoned",
      runId: "run-1",
      callId: "call-1",
      reason: "stopped",
    });
    expect(server.messages.filter((message) => message.type === "run_done")).toEqual([
      {
        type: "run_done",
        runId: "run-1",
        botId: "bot-1",
        groupId: "group-1",
        steps: 1,
        inputTokens: 10,
        outputTokens: 2,
      },
    ]);
    expect(order).toEqual([
      "config_applied",
      "downlink_ack",
      "approval_request",
      "approval_abandoned",
      "run_done",
      "closed",
    ]);
  });

  it("运行器停不下来时，停机在上限内返回", async () => {
    const server = startControlPlane();
    servers.push(server);
    let runnerCreated = false;
    let closed = false;
    server.onConnection((socket) => socket.on("close", () => (closed = true)));
    const handle = startAgent({
      url: await server.url(),
      computerId: ComputerId.parse("computer-1"),
      token: "dev-token",
      version: "0.1.0",
      log: () => {},
      makeRunner: (config) => {
        runnerCreated = true;
        return {
          ...runnerOf(config, {
            approvals: [],
            pokerResults: [],
            activeRuns: [],
            paused: [],
            resumed: [],
            prompts: [],
            cancellations: [],
            promptLanes: [],
            promptContexts: [],
            configSkills: [],
            appliedConfigs: [],
            stopCount: { value: 0 },
          }),
          stop: () => new Promise<void>(() => {}),
        };
      },
      runnerStopTimeoutMs: 40,
    });
    const socket = await server.waitForSocket(1);
    socket.send(JSON.stringify(configMessage));
    await poll(() => (runnerCreated ? true : undefined), 3000, "运行器建好");

    const startedAt = Date.now();
    const result = await Promise.race([
      handle.stop().then(() => "stopped" as const),
      new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
    ]);
    const elapsedMs = Date.now() - startedAt;
    await poll(() => (closed ? true : undefined), 3000, "连接关闭");

    expect(result).toBe("stopped");
    expect(elapsedMs).toBeGreaterThanOrEqual(30);
    expect(elapsedMs).toBeLessThan(300);
    expect(closed).toBe(true);
  });

  it("连接断开后按默认退避重连，5 秒内重新 hello", async () => {
    const server = await startPair();
    const first = await server.waitForSocket(1);
    await server.waitForMessage("hello", 1, 3000);

    const brokenAt = Date.now();
    first.terminate();

    await server.waitForSocket(2, 5000);
    await server.waitForMessage("hello", 2, 5000);
    expect(Date.now() - brokenAt).toBeLessThan(5000);
  }, 15_000);

  it("控制面连上就踢且不发 welcome 时，重连间隔逐次拉大", async () => {
    const server = startControlPlane();
    servers.push(server);
    const closedAt: number[] = [];
    server.onConnection((socket) => {
      closedAt.push(Date.now());
      socket.close();
    });
    spawnAgent(await server.url(), { backoff: { initialMs: 100, maxMs: 5000, factor: 2 } });

    await poll(() => (closedAt.length >= 4 ? closedAt.length : undefined), 5000, "第 4 次连接");

    const gaps = closedAt.slice(1).map((at, index) => at - (closedAt[index] ?? 0));
    expect(gaps[1], `间隔应逐次拉大，实际 ${gaps.join("、")}`).toBeGreaterThan(gaps[0] ?? 0);
    expect(gaps[2], `间隔应逐次拉大，实际 ${gaps.join("、")}`).toBeGreaterThan(gaps[1] ?? 0);
  }, 15_000);

  it("收到 displaced 后输出一次状态并彻底停机", async () => {
    const server = startControlPlane();
    servers.push(server);
    const statusLines: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      statusLines.push(chunk.toString());
      return true;
    }) as typeof process.stdout.write;
    let chromeStops = 0;
    try {
      const handle = spawnAgent(await server.url(), {
        backoff: { initialMs: 40, maxMs: 40, factor: 1 },
        makeChrome: () => ({
          ...fakeChrome(),
          stop: async () => {
            chromeStops += 1;
          },
        }),
        makeRunner: (config) => {
          const calls = runnerCalls();
          calls.configSkills.push(config.skills);
          return {
            ...runnerOf(config, calls),
            stop: async () => {
              calls.stopCount.value += 1;
            },
          };
        },
      });
      const socket = await server.waitForSocket(1);
      await server.waitForMessage("hello", 1);
      socket.send(welcomeFrame());
      socket.send(JSON.stringify(configMessage));
      await server.waitForMessage("config_applied", 1);

      socket.close(AgentCloseCode.displaced);
      await poll(
        () => (statusLines.some((line) => line.includes('"displaced"')) ? true : undefined),
        3000,
        "displaced 状态",
      );
      await poll(
        () => (runnerCalls().stopCount.value === 1 && chromeStops === 1 ? true : undefined),
        3000,
        "运行器和 Chrome 停止",
      );
      await new Promise((resolve) => setTimeout(resolve, 180));

      const parsedStatuses = statusLines
        .flatMap((chunk) => chunk.split("\n"))
        .filter((line) => line.length > 0)
        .map((line) => AgentStatusLine.parse(JSON.parse(line)));
      expect(
        parsedStatuses.filter((status) => status.type === "displaced"),
        "displaced 状态只输出一次",
      ).toEqual([{ type: "displaced" }]);
      expect(server.sockets, "停机后经过多个退避周期仍只有原连接").toHaveLength(1);
      await Promise.all([handle.stop(), handle.stop()]);
      expect(runnerCalls().stopCount.value, "重复 stop 不会重复停止运行器").toBe(1);
      expect(chromeStops, "重复 stop 不会重复停止 Chrome").toBe(1);
    } finally {
      process.stdout.write = originalWrite;
    }
  }, 15_000);

  it.each([4000, 4001, 1011, 1012])(
    "关闭码 %i 按退避重连",
    async (code) => {
      const server = await startPair({ backoff: { initialMs: 40, maxMs: 40, factor: 1 } });
      const first = await server.waitForSocket(1);
      await server.waitForMessage("hello", 1);

      first.close(code);
      await server.waitForSocket(2, 3000);
      await server.waitForMessage("hello", 2, 3000);

      expect(server.sockets).toHaveLength(2);
    },
    10_000,
  );

  it.each([AgentCloseCode.accountDeleted, AgentCloseCode.upgradeRequired])("关闭码 %i 停止重连", async (code) => {
    const server = await startPair({ backoff: { initialMs: 40, maxMs: 40, factor: 1 } });
    const first = await server.waitForSocket(1);
    await server.waitForMessage("hello", 1);
    const lines: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(chunk.toString());
      return true;
    }) as typeof process.stdout.write;
    try {
      first.close(code);
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(server.sockets).toHaveLength(1);
      if (code === AgentCloseCode.upgradeRequired) {
        expect(lines.join("")).toContain('{"type":"upgrade_required"}');
      }
    } finally {
      process.stdout.write = originalWrite;
    }
  });
});

const welcomeFrame = () =>
  JSON.stringify({
    type: "welcome",
    ownerId: "owner-1",
    kind: "local",
    serverTime: new Date().toISOString(),
    conn: 1,
    upAcked: 0,
  });

describe("退避", () => {
  const options: BackoffOptions = { initialMs: 500, maxMs: 30_000, factor: 2 };

  it("第一次等 initialMs，之后按 factor 翻倍", () => {
    expect(backoffDelay(0, options)).toBe(500);
    expect(backoffDelay(1, options)).toBe(1000);
    expect(backoffDelay(2, options)).toBe(2000);
  });

  it("封顶在 maxMs", () => {
    expect(backoffDelay(20, options)).toBe(30_000);
  });
});
