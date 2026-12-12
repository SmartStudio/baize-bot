import { randomUUID } from "node:crypto";
import {
  advanceWorkHead,
  ComputerTokenResponse,
  CreateBotResponse,
  CreateGroupResponse,
  EMPTY_WORK_HEAD,
  GroupId,
  MessageId,
  MessageListResponse,
  PokerTableResponse,
  RoutineListResponse,
  RoutineResponse,
  StopGroupResponse,
  UplinkAck,
  type AgentToControl,
  type Bot,
  type BotId,
  type ControlToAgent,
  type OnFailure,
  type ServerPush,
  type ToolView,
  type UserId,
  type WorkAppend,
} from "@baize/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { helloAgent, type AgentClient } from "./helpers/agent.js";
import { startTestServer, type ApiClient, type TestServer } from "./helpers/client.js";
import { createTestDb, type TestDb } from "./helpers/db.js";
import { PASSWORD, makeComputer, makeUser, type TestComputer } from "./helpers/fixtures.js";
import { gatedDb } from "./helpers/gated-db.js";
import { connectPush, type PushClient } from "./helpers/ws.js";

let database: TestDb;
let gated: ReturnType<typeof gatedDb>;
let server: TestServer;

type Prompt = Extract<ControlToAgent, { type: "prompt" }>;

const cleanups: (() => void | Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDb();
  gated = gatedDb(database.sql);
  server = await startTestServer(gated.db);
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

afterAll(async () => {
  await server.close();
  await database.close();
});

type Owner = {
  readonly ownerId: UserId;
  readonly computer: TestComputer;
  readonly client: ApiClient;
  readonly agent: AgentClient;
  readonly push: PushClient;
  readonly gatewayKey: string;
};

async function owner(): Promise<Owner> {
  const user = await makeUser(database.db);
  const computer = await makeComputer(database.db, user.id);
  const client = server.client();
  expect((await client.login(user.email, PASSWORD)).status).toBe(200);
  const push = await connectPush(server.server.port, client.cookie ?? "");
  const connected = await helloAgent(server.server.port, computer.computerId, computer.token);
  cleanups.push(async () => {
    connected.agent.close();
    await connected.agent.closed();
  });
  cleanups.push(() => push.close());
  return {
    ownerId: user.id,
    computer,
    client,
    agent: connected.agent,
    push,
    gatewayKey: connected.config.modelGateway.apiKey,
  };
}

async function expectControl<K extends ControlToAgent["type"]>(
  agent: AgentClient,
  type: K,
): Promise<Extract<ControlToAgent, { type: K }>> {
  for (;;) {
    const message = await agent.next();
    if (message.type === "config") continue;
    if (message.type !== type) throw new Error(`本应收到 ${type}，实际是 ${message.type}`);
    return message as Extract<ControlToAgent, { type: K }>;
  }
}

async function createBot(me: Owner, name: string): Promise<{ bot: Bot; groupId: GroupId }> {
  const created = CreateBotResponse.parse(await (await me.client.post("/api/bots", { name })).json());
  return { bot: created.bot, groupId: created.group.id };
}

async function page(client: ApiClient, groupId: GroupId) {
  const response = await client.get(`/api/groups/${groupId}/messages?limit=50`);
  expect(response.status).toBe(200);
  return MessageListResponse.parse(await response.json());
}

async function waitForPush<K extends ServerPush["type"]>(
  push: PushClient,
  match: (event: ServerPush) => event is Extract<ServerPush, { type: K }>,
): Promise<Extract<ServerPush, { type: K }>> {
  for (;;) {
    const event = await push.nextRaw();
    if (match(event)) return event;
  }
}

async function sendReliable(agent: AgentClient, body: AgentToControl | WorkAppend): Promise<UplinkAck> {
  const seq = agent.sendMalformedReliable(body);
  return new Promise<UplinkAck>((resolve, reject) => {
    const received = agent.uplinkAcks().find((entry) => entry.upTo >= seq);
    if (received !== undefined) return resolve(received);
    const onMessage = (raw: import("ws").RawData) => {
      const parsed = UplinkAck.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success || parsed.data.upTo < seq) return;
      clearTimeout(timer);
      agent.socket.off("message", onMessage);
      resolve(parsed.data);
    };
    const timer = setTimeout(() => {
      agent.socket.off("message", onMessage);
      reject(new Error(`等可靠帧 ack ${seq} 超时`));
    }, 5000);
    agent.socket.on("message", onMessage);
  });
}

async function barrier(agent: AgentClient, push: PushClient, beaconGroupId: GroupId): Promise<ServerPush[]> {
  const tag = `屏障 ${randomUUID()}`;
  agent.send({ type: "agent_error", code: "runner_failed", detail: tag, groupId: beaconGroupId });
  const before: ServerPush[] = [];
  for (;;) {
    const event = await push.nextRaw();
    if (event.type === "message" && event.message.body.kind === "system" && event.message.body.text.endsWith(tag)) {
      return before;
    }
    before.push(event);
  }
}

async function sendWorkAppend(
  agent: AgentClient,
  prompt: Prompt,
  lineId: string,
  epoch: number,
): Promise<{ code: string } | null> {
  const lines = [
    JSON.stringify({
      type: "message",
      id: lineId,
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text: `工作${lineId}` }] },
    }),
  ];
  const body: WorkAppend = {
    type: "work_append",
    lane: { botId: prompt.botId, groupId: prompt.groupId, stream: "chat", epoch },
    runId: prompt.runId,
    fromSeq: 0,
    lines,
    head: await advanceWorkHead(EMPTY_WORK_HEAD, lines),
    cause: "turn_end",
  };
  const ack = await sendReliable(agent, body);
  return ack.rejected[0] ?? null;
}

const SPEND_VIEW: ToolView = { kind: "mcp", server: "ERP", tool: "shop.refund", params: [], raw: "退款 120" };

async function startTrialRoutine(client: ApiClient, botId: BotId, onFailure: OnFailure): Promise<string> {
  const created = await client.post(`/api/bots/${botId}/routines`, {
    name: "停止测试例行",
    instruction: "巡检今日工单",
    triggers: [{ kind: "cron", expr: "0 9 * * 1" }],
    onFailure,
  });
  expect(created.status).toBe(201);
  const routine = RoutineResponse.parse(await created.json()).routine;
  expect((await client.post(`/api/routines/${routine.id}/run`)).status).toBe(202);
  return routine.id;
}

async function routineRunsOf(client: ApiClient, routineId: string) {
  const response = await client.get("/api/routines");
  expect(response.status).toBe(200);
  const routine = RoutineListResponse.parse(await response.json()).items.find((item) => item.id === routineId);
  if (routine === undefined) throw new Error(`例行 ${routineId} 不见了`);
  return routine.runs;
}

describe("POST /api/groups/:id/stop 一键停止当前回合与级联取消", () => {
  it("停掉单聊在途 run：发 cancel、推进 epoch 挡旧代际、失效审批/失败工具/定稿文字/落系统提示，停后可继续新回合", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "小止");

    expect((await me.client.post(`/api/groups/${groupId}/messages`, { text: "把退款单发出去" })).status).toBe(201);
    const prompt = await expectControl(me.agent, "prompt");
    const epoch = prompt.lane.epoch;

    const streamingId = MessageId.parse(randomUUID());
    me.agent.send({
      type: "bot_text",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      messageId: streamingId,
      delta: "正在处理退款，先发一段半截话",
      done: false,
    });
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "message_delta" }> =>
        e.type === "message_delta" && e.messageId === streamingId && !e.done,
    );

    me.agent.send({
      type: "bot_tool_call",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      callId: "call-running",
      tool: "shop.refund",
      view: SPEND_VIEW,
      status: "running",
      durationMs: null,
    });
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "message" }> =>
        e.type === "message" && e.message.body.kind === "tool_call" && e.message.body.runId === prompt.runId,
    );

    me.agent.send({
      type: "approval_request",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      callId: "call-approve",
      tool: "shop.refund",
      action: "spend",
      target: null,
      view: SPEND_VIEW,
    });
    const pendingApprovalPush = await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "approval_updated" }> =>
        e.type === "approval_updated" && e.approval.runId === prompt.runId && e.approval.status === "pending",
    );

    const stopRes = await me.client.post(`/api/groups/${groupId}/stop`);
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 1,
      expiredApprovals: 1,
    });

    const cancel = await expectControl(me.agent, "cancel");
    expect(cancel).toEqual({
      type: "cancel",
      lane: { botId: bot.id, groupId },
      epoch: epoch + 1,
    });

    const pushes: ServerPush[] = [];
    for (let i = 0; i < 20; i += 1) {
      const next = await me.push.nextRaw();
      pushes.push(next);
      if (
        next.type === "message" &&
        next.message.body.kind === "system" &&
        next.message.body.text === "已手动停止当前回合"
      ) {
        break;
      }
    }
    expect(pushes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "group_turn", groupId, current: null, next: [] }),
        expect.objectContaining({
          type: "approval_updated",
          approval: expect.objectContaining({ id: pendingApprovalPush.approval.id, status: "expired" }),
        }),
        expect.objectContaining({
          type: "message",
          message: expect.objectContaining({
            groupId,
            body: expect.objectContaining({ kind: "tool_call", runId: prompt.runId, status: "failed" }),
          }),
        }),
        expect.objectContaining({
          type: "message_delta",
          groupId,
          messageId: streamingId,
          delta: "",
          done: true,
        }),
        expect.objectContaining({
          type: "message",
          message: expect.objectContaining({
            groupId,
            body: { kind: "system", text: "已手动停止当前回合" },
          }),
        }),
      ]),
    );

    const [lease] = await database.sql<{ epoch: number }[]>`
      SELECT epoch FROM lane_leases WHERE bot_id = ${bot.id} AND group_id = ${groupId}
    `;
    expect(lease?.epoch).toBe(epoch + 1);

    const [runRow] = await database.sql<{ ended_at: Date | null; charged_at: Date | null }[]>`
      SELECT ended_at, charged_at FROM runs WHERE id = ${prompt.runId}
    `;
    expect(runRow?.ended_at).not.toBeNull();
    expect(runRow?.charged_at).not.toBeNull();

    const recallStale = await fetch(`${me.client.origin}/hub/v1/recall`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${me.gatewayKey}`,
        "x-baize-lane": `${bot.id}/${groupId}/${epoch}`,
      },
      body: JSON.stringify({ query: "退款" }),
    });
    expect(recallStale.status).toBe(409);
    expect(await recallStale.json()).toEqual({ error: "代际过时" });

    expect(await sendWorkAppend(me.agent, prompt, "stale-line", epoch)).toMatchObject({ code: "stale_epoch" });

    // 停后迟到的 run_done 不应再写系统消息，也不该改动已经推进的代际。
    me.agent.send({
      type: "run_done",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      steps: 1,
      inputTokens: 10,
      outputTokens: 5,
    });
    await me.agent.ack(prompt.runId);

    const afterStop = await page(me.client, groupId);
    expect(afterStop.approvals).toMatchObject([{ id: pendingApprovalPush.approval.id, status: "expired" }]);
    const streamedBot = afterStop.messages.find((m) => m.id === streamingId);
    expect(streamedBot?.body).toMatchObject({ kind: "bot", streaming: false });
    const stopNotes = afterStop.messages.filter(
      (m) => m.body.kind === "system" && m.body.text === "已手动停止当前回合",
    );
    expect(stopNotes).toHaveLength(1);

    // 再次发送新消息，应当按新的 epoch 正常派活并完成。
    expect((await me.client.post(`/api/groups/${groupId}/messages`, { text: "继续下一件事" })).status).toBe(201);
    const nextPrompt = await expectControl(me.agent, "prompt");
    expect(nextPrompt.lane.epoch).toBe(epoch + 1);
    me.agent.send({
      type: "bot_text",
      runId: nextPrompt.runId,
      botId: bot.id,
      groupId,
      messageId: MessageId.parse(randomUUID()),
      delta: "好的，继续。",
      done: true,
    });
    me.agent.send({
      type: "run_done",
      runId: nextPrompt.runId,
      botId: bot.id,
      groupId,
      steps: 1,
      inputTokens: 5,
      outputTokens: 5,
    });
    await me.agent.ack(nextPrompt.runId);
  });

  it("清理尚未被电脑消费的 outbox prompt，只留 cancel 控制帧", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "断线测试");
    // 先跑一次再断开电脑，制造“新发的消息还在 outbox 等投递”的场景。
    me.agent.close();
    await me.agent.closed();

    expect((await me.client.post(`/api/groups/${groupId}/messages`, { text: "排队等投递" })).status).toBe(201);
    const queuedRuns = await database.sql<{ id: string; ended_at: Date | null }[]>`
      SELECT id, ended_at FROM runs WHERE group_id = ${groupId}
    `;
    expect(queuedRuns).toHaveLength(1);
    const queuedRunId = queuedRuns[0]!.id;

    const beforeOutbox = await database.sql<{ run_id: string | null; body: ControlToAgent }[]>`
      SELECT run_id, body FROM agent_outbox WHERE computer_id = ${me.computer.computerId}
    `;
    expect(beforeOutbox.some((row) => row.run_id === queuedRunId && row.body.type === "prompt")).toBe(true);

    const stopRes = await me.client.post(`/api/groups/${groupId}/stop`);
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 1,
      expiredApprovals: 0,
    });

    const afterOutbox = await database.sql<{ run_id: string | null; body: ControlToAgent }[]>`
      SELECT run_id, body FROM agent_outbox WHERE computer_id = ${me.computer.computerId}
    `;
    expect(afterOutbox.some((row) => row.run_id === queuedRunId)).toBe(false);
    expect(afterOutbox.some((row) => row.body.type === "cancel" && row.body.lane?.botId === bot.id)).toBe(true);
  });

  it("停掉多 Bot 群当前回合：清掉后续排队发言与 queued 交接，不再派给下一位 Bot", async () => {
    const me = await owner();
    const a = await createBot(me, "小甲");
    const b = await createBot(me, "小乙");
    const team = CreateGroupResponse.parse(
      await (await me.client.post("/api/groups", { title: "协作停机测试", botIds: [a.bot.id, b.bot.id] })).json(),
    ).group;

    expect((await me.client.post(`/api/groups/${team.id}/messages`, { text: "@小甲 @小乙 依次处理" })).status).toBe(
      201,
    );
    const firstPrompt = await expectControl(me.agent, "prompt");
    expect(firstPrompt.botId).toBe(a.bot.id);

    me.agent.send({
      type: "handoff",
      runId: firstPrompt.runId,
      botId: a.bot.id,
      groupId: team.id,
      toBotId: b.bot.id,
      done: "第一步好了",
      notDone: "还差复核",
      next: "请小乙复核",
      checklistIndex: null,
    });
    const handoffPush = await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "handoff_updated" }> => e.type === "handoff_updated",
    );

    const [queuedBefore] = await database.sql<{ queued: boolean }[]>`
      SELECT queued FROM handoffs WHERE id = ${handoffPush.handoff.id}
    `;
    expect(queuedBefore?.queued).toBe(true);

    const stopRes = await me.client.post(`/api/groups/${team.id}/stop`);
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 1,
      expiredApprovals: 0,
    });

    await expectControl(me.agent, "cancel");

    const [queuedAfter] = await database.sql<{ queued: boolean }[]>`
      SELECT queued FROM handoffs WHERE id = ${handoffPush.handoff.id}
    `;
    expect(queuedAfter?.queued).toBe(false);

    // 即使小甲迟到回报 run_done，排着的小乙和 handoff 都不应该再被派起来。
    me.agent.send({
      type: "run_done",
      runId: firstPrompt.runId,
      botId: a.bot.id,
      groupId: team.id,
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await me.agent.ack(firstPrompt.runId);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const openRuns = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND ended_at IS NULL
    `;
    expect(openRuns).toHaveLength(0);
    const bRuns = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND bot_id = ${b.bot.id}
    `;
    expect(bRuns).toHaveLength(0);
  });

  it("清除 continueRequested 并把例行运行收成 stopped，sweepContinuations 不再补起接续", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "小巡");
    const remote = ComputerTokenResponse.parse(await (await me.client.post("/api/computers/remote")).json());
    const remoteConn = await helloAgent(server.server.port, remote.computerId, remote.token);
    cleanups.push(async () => {
      remoteConn.agent.close();
      await remoteConn.agent.closed();
    });

    const routineId = await startTrialRoutine(me.client, bot.id, "retry_next_time");
    const firstPrompt = await expectControl(me.agent, "prompt");
    expect(firstPrompt.groupId).toBe(groupId);

    const switched = await fetch(`${me.client.origin}/hub/v1/lane/computer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${me.gatewayKey}`,
        "x-baize-lane": `${firstPrompt.botId}/${firstPrompt.groupId}/${firstPrompt.lane.epoch}`,
      },
      body: JSON.stringify({ runId: firstPrompt.runId, kind: "remote" }),
    });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toEqual({ result: "switching" });

    const [beforeStop] = await database.sql<{ continue_requested: boolean }[]>`
      SELECT continue_requested FROM runs WHERE id = ${firstPrompt.runId}
    `;
    expect(beforeStop?.continue_requested).toBe(true);

    const stopRes = await me.client.post(`/api/groups/${groupId}/stop`);
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 1,
      expiredApprovals: 0,
    });

    await expectControl(me.agent, "cancel");
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "routine_updated" }> =>
        e.type === "routine_updated" && e.routine.id === routineId,
    );

    const [afterStop] = await database.sql<{ continue_requested: boolean; ended_at: Date | null }[]>`
      SELECT continue_requested, ended_at FROM runs WHERE id = ${firstPrompt.runId}
    `;
    expect(afterStop?.continue_requested).toBe(false);
    expect(afterStop?.ended_at).not.toBeNull();

    const runs = await routineRunsOf(me.client, routineId);
    expect(runs[0]).toMatchObject({ status: "stopped", note: "已手动停止当前回合" });

    expect(await server.server.sweepContinuations()).toBe(0);

    // 已经结束但还欠着接续标记的场景，/stop 同样清掉标记并收成 stopped。
    const routine2Id = await startTrialRoutine(me.client, bot.id, "retry_next_time");
    const prompt2 = await expectControl(remoteConn.agent, "prompt");
    const switch2 = await fetch(`${me.client.origin}/hub/v1/lane/computer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${remoteConn.config.modelGateway.apiKey}`,
        "x-baize-lane": `${prompt2.botId}/${prompt2.groupId}/${prompt2.lane.epoch}`,
      },
      body: JSON.stringify({ runId: prompt2.runId, kind: "local" }),
    });
    expect(switch2.status).toBe(200);
    await database.sql`
      UPDATE runs SET ended_at = now(), charged_at = now() WHERE id = ${prompt2.runId}
    `;

    const stopEndedRes = await me.client.post(`/api/groups/${groupId}/stop`);
    expect(stopEndedRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopEndedRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 0,
      expiredApprovals: 0,
    });
    const runs2 = await routineRunsOf(me.client, routine2Id);
    expect(runs2[0]).toMatchObject({ status: "stopped", note: "已手动停止当前回合" });
    expect(await server.server.sweepContinuations()).toBe(0);
  });

  it("空闲群幂等返回 stopped: false 且不写系统消息、不推进 epoch；不影响同账号其他群或他人的群", async () => {
    const me = await owner();
    const other = await owner();
    const a = await createBot(me, "一号");
    const b = await createBot(me, "二号");
    const victim = await createBot(other, "他人Bot");

    // 群 b 和他人的群各有在途审批和 run。
    expect((await me.client.post(`/api/groups/${b.groupId}/messages`, { text: "B群忙着" })).status).toBe(201);
    const bPrompt = await expectControl(me.agent, "prompt");
    me.agent.send({
      type: "approval_request",
      runId: bPrompt.runId,
      botId: b.bot.id,
      groupId: b.groupId,
      callId: "b-call",
      tool: "shop.refund",
      action: "spend",
      target: null,
      view: SPEND_VIEW,
    });
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "approval_updated" }> =>
        e.type === "approval_updated" && e.approval.runId === bPrompt.runId,
    );

    expect((await other.client.post(`/api/groups/${victim.groupId}/messages`, { text: "他人忙着" })).status).toBe(201);
    await expectControl(other.agent, "prompt");

    // 群 a 跑完一轮处于空闲，先记录它当前的 epoch。
    expect((await me.client.post(`/api/groups/${a.groupId}/messages`, { text: "A群先跑完" })).status).toBe(201);
    const aPrompt = await expectControl(me.agent, "prompt");
    me.agent.send({
      type: "run_done",
      runId: aPrompt.runId,
      botId: a.bot.id,
      groupId: a.groupId,
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await me.agent.ack(aPrompt.runId);

    const msgCountBefore = (await page(me.client, a.groupId)).messages.length;
    const idleStop = await me.client.post(`/api/groups/${a.groupId}/stop`);
    expect(idleStop.status).toBe(200);
    expect(StopGroupResponse.parse(await idleStop.json())).toEqual({
      stopped: false,
      cancelledRuns: 0,
      expiredApprovals: 0,
    });

    expect((await page(me.client, a.groupId)).messages).toHaveLength(msgCountBefore);
    const [aLease] = await database.sql<{ epoch: number }[]>`
      SELECT epoch FROM lane_leases WHERE bot_id = ${a.bot.id} AND group_id = ${a.groupId}
    `;
    expect(aLease?.epoch).toBe(aPrompt.lane.epoch);

    // 群 b 和他人群均未受影响。
    expect((await page(me.client, b.groupId)).approvals).toMatchObject([{ status: "pending" }]);
    const [bRun] = await database.sql<{ ended_at: Date | null }[]>`
      SELECT ended_at FROM runs WHERE id = ${bPrompt.runId}
    `;
    expect(bRun?.ended_at).toBeNull();
    const [otherRun] = await database.sql<{ ended_at: Date | null }[]>`
      SELECT ended_at FROM runs WHERE group_id = ${victim.groupId}
    `;
    expect(otherRun?.ended_at).toBeNull();
  });

  it("权限与边界状态码：未登录 401、越权/不存在/已解散 404、牌桌 409", async () => {
    const me = await owner();
    const other = await owner();
    const mine = await createBot(me, "我的");
    const peer = await createBot(me, "我的二号");
    const victim = await createBot(other, "别人");

    // 别人的群开一条 run，确认越权请求回 404 且不会停掉别人的 run。
    expect((await other.client.post(`/api/groups/${victim.groupId}/messages`, { text: "别人正在跑" })).status).toBe(
      201,
    );
    const victimPrompt = await expectControl(other.agent, "prompt");

    const anon = server.client();
    expect((await anon.post(`/api/groups/${mine.groupId}/stop`)).status).toBe(401);

    for (const badId of ["not-a-group-id", `grp_${randomUUID()}`, victim.groupId]) {
      const res = await me.client.post(`/api/groups/${badId}/stop`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "没有这个对象" });
    }

    const [victimRun] = await database.sql<{ ended_at: Date | null }[]>`
      SELECT ended_at FROM runs WHERE id = ${victimPrompt.runId}
    `;
    expect(victimRun?.ended_at).toBeNull();

    // 已解散的多 Bot 群回 404。
    const team = CreateGroupResponse.parse(
      await (await me.client.post("/api/groups", { title: "将解散", botIds: [mine.bot.id, peer.bot.id] })).json(),
    ).group;
    expect((await me.client.post(`/api/groups/${team.id}/archive`)).status).toBe(204);
    expect((await me.client.post(`/api/groups/${team.id}/stop`)).status).toBe(404);

    // 牌桌群回 409。
    const tableRes = await me.client.post("/api/poker/tables", { requestId: "stop-table-check" });
    expect(tableRes.status).toBe(201);
    const table = PokerTableResponse.parse(await tableRes.json()).table;
    const stopTableRes = await me.client.post(`/api/groups/${table.groupId}/stop`);
    expect(stopTableRes.status).toBe(409);
  });

  it("停止成功后已出队的下一位不会再建出 open run", async () => {
    const me = await owner();
    const a = await createBot(me, "先说");
    const b = await createBot(me, "后说");
    const team = CreateGroupResponse.parse(
      await (await me.client.post("/api/groups", { title: "出队并发停止测试", botIds: [a.bot.id, b.bot.id] })).json(),
    ).group;

    // 场景 1：下一位已经出队进入 placeSpeaker，停在事务前查 tasks 时收到 /stop。
    expect((await me.client.post(`/api/groups/${team.id}/messages`, { text: "@先说 @后说 接力处理" })).status).toBe(
      201,
    );
    const firstPrompt = await expectControl(me.agent, "prompt");
    expect(firstPrompt.botId).toBe(a.bot.id);

    const preTxGate = gated.arm(/from "tasks" where "tasks"\."group_id"/i, "before", team.id);
    me.agent.send({
      type: "run_done",
      runId: firstPrompt.runId,
      botId: a.bot.id,
      groupId: team.id,
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await preTxGate.reached;

    const stopPreTx = await me.client.post(`/api/groups/${team.id}/stop`);
    expect(stopPreTx.status).toBe(200);
    expect(StopGroupResponse.parse(await stopPreTx.json())).toEqual({
      stopped: true,
      cancelledRuns: 0,
      expiredApprovals: 0,
    });

    preTxGate.release();
    await preTxGate.finished;
    await new Promise((resolve) => setTimeout(resolve, 80));

    const openRunsAfterPreTx = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND ended_at IS NULL
    `;
    expect(openRunsAfterPreTx).toHaveLength(0);
    const bRunsAfterPreTx = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND bot_id = ${b.bot.id}
    `;
    expect(bRunsAfterPreTx).toHaveLength(0);

    // 场景 2：下一位已经拿了 shareBotRunsLock 进入 placeRun 事务，停在 member 查询时 /stop 并发撞上。
    expect((await me.client.post(`/api/groups/${team.id}/messages`, { text: "@先说 @后说 第二轮" })).status).toBe(201);
    const secondPrompt = await expectControl(me.agent, "prompt");
    expect(secondPrompt.botId).toBe(a.bot.id);

    const inTxGate = gated.arm(/from "group_members" inner join "groups"/i, "before", team.id);
    me.agent.send({
      type: "run_done",
      runId: secondPrompt.runId,
      botId: a.bot.id,
      groupId: team.id,
      steps: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    await inTxGate.reached;

    const concurrentStop = me.client.post(`/api/groups/${team.id}/stop`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    inTxGate.release();
    await inTxGate.finished;

    const stopInTx = await concurrentStop;
    expect(stopInTx.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const openRunsAfterInTx = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND ended_at IS NULL
    `;
    expect(openRunsAfterInTx).toHaveLength(0);
    const bRunsAfterInTx = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${team.id} AND bot_id = ${b.bot.id}
    `;
    expect(bRunsAfterInTx).toHaveLength(0);
  });

  it("停止后迟到的可靠 bot_text_done 与 bot_tool_call 不覆盖已定稿文字和 failed 工具卡，也不推给 Web", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "小稳");
    const beacon = await createBot(me, "屏障群");

    expect((await me.client.post(`/api/groups/${groupId}/messages`, { text: "开始执行并输出" })).status).toBe(201);
    const prompt = await expectControl(me.agent, "prompt");

    const streamingId = MessageId.parse(randomUUID());
    me.agent.send({
      type: "bot_text",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      messageId: streamingId,
      delta: "说到一半被停下了",
      done: false,
    });
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "message_delta" }> =>
        e.type === "message_delta" && e.messageId === streamingId && !e.done,
    );

    me.agent.send({
      type: "bot_tool_call",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      callId: "call-stop-race",
      tool: "shop.refund",
      view: SPEND_VIEW,
      status: "running",
      durationMs: null,
    });
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "message" }> =>
        e.type === "message" && e.message.body.kind === "tool_call" && e.message.body.runId === prompt.runId,
    );

    const stopRes = await me.client.post(`/api/groups/${groupId}/stop`);
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 1,
      expiredApprovals: 0,
    });
    await expectControl(me.agent, "cancel");
    await waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "message" }> =>
        e.type === "message" &&
        e.message.groupId === groupId &&
        e.message.body.kind === "system" &&
        e.message.body.text === "已手动停止当前回合",
    );

    // 清掉停止瞬间附带的剩余推送。
    await barrier(me.agent, me.push, beacon.groupId);

    const lateMessageId = MessageId.parse(randomUUID());
    await sendReliable(me.agent, {
      type: "bot_text_done",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      messageId: streamingId,
      text: "说到一半被停下了——迟到补全覆盖了定稿",
    });
    await sendReliable(me.agent, {
      type: "bot_text_done",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      messageId: lateMessageId,
      text: "停后迟到的新定稿",
    });
    await sendReliable(me.agent, {
      type: "bot_tool_call",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      callId: "call-stop-race",
      tool: "shop.refund",
      view: SPEND_VIEW,
      status: "ok",
      durationMs: 120,
    });
    const lastAck = await sendReliable(me.agent, {
      type: "bot_tool_call",
      runId: prompt.runId,
      botId: bot.id,
      groupId,
      callId: "call-late-new",
      tool: "shop.refund",
      view: SPEND_VIEW,
      status: "ok",
      durationMs: 50,
    });
    expect(lastAck.rejected).toEqual([]);

    const pushedAfterLate = await barrier(me.agent, me.push, beacon.groupId);
    const leaked = pushedAfterLate.filter(
      (push) =>
        (push.type === "message" && push.message.groupId === groupId) ||
        (push.type === "message_delta" && push.groupId === groupId),
    );
    expect(leaked, "已停止的 run 迟到帧不该推任何消息或 delta 给 Web").toEqual([]);

    const afterLate = await page(me.client, groupId);
    const finalizedMsg = afterLate.messages.find((m) => m.id === streamingId);
    expect(finalizedMsg?.body).toEqual({
      kind: "bot",
      botId: bot.id,
      text: "说到一半被停下了",
      streaming: false,
    });
    expect(afterLate.messages.find((m) => m.id === lateMessageId)).toBeUndefined();
    const toolMessages = afterLate.messages.filter((m) => m.body.kind === "tool_call" && m.body.runId === prompt.runId);
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.body).toMatchObject({ kind: "tool_call", runId: prompt.runId, status: "failed" });
  });

  it("例行在 startRun 建行前被 /stop 取消时，routine_runs 收成 stopped 而不卡在 running", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "例行停前");
    const created = await me.client.post(`/api/bots/${bot.id}/routines`, {
      name: "停前例行",
      instruction: "巡检状态",
      triggers: [{ kind: "cron", expr: "0 9 * * 1" }],
      onFailure: "retry_next_time",
    });
    expect(created.status).toBe(201);
    const routine = RoutineResponse.parse(await created.json()).routine;

    const inTxGate = gated.arm(/from "group_members" inner join "groups"/i, "before", groupId);
    const trialPromise = me.client.post(`/api/routines/${routine.id}/run`);
    await inTxGate.reached;

    const cancelledTurnPush = waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "group_turn" }> =>
        e.type === "group_turn" && e.groupId === groupId && e.current === null && e.next.length === 0,
    );
    const stopPromise = me.client.post(`/api/groups/${groupId}/stop`);
    await cancelledTurnPush;

    inTxGate.release();
    await inTxGate.finished;

    const stopRes = await stopPromise;
    expect(stopRes.status).toBe(200);
    expect(StopGroupResponse.parse(await stopRes.json())).toEqual({
      stopped: true,
      cancelledRuns: 0,
      expiredApprovals: 0,
    });

    const trialRes = await trialPromise;
    expect(trialRes.status).toBe(202);
    const trialRoutine = RoutineResponse.parse(await trialRes.json()).routine;
    expect(trialRoutine.runs[0]).toMatchObject({
      status: "stopped",
      note: "派活前回合已停止，没跑起来",
    });

    const dbRuns = await database.sql<{ status: string; note: string }[]>`
      SELECT status, note FROM routine_runs WHERE routine_id = ${routine.id}
    `;
    expect(dbRuns).toEqual([{ status: "stopped", note: "派活前回合已停止，没跑起来" }]);

    const runsRows = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${groupId}
    `;
    expect(runsRows).toHaveLength(0);

    expect((await routineRunsOf(me.client, routine.id))[0]).toMatchObject({
      status: "stopped",
      note: "派活前回合已停止，没跑起来",
    });
  });

  it("例行在 startRun 建行前被并发用户消息顶掉时，routine_runs 收成 stopped 且用户消息照常派发", async () => {
    const me = await owner();
    const { bot, groupId } = await createBot(me, "例行插话");
    const created = await me.client.post(`/api/bots/${bot.id}/routines`, {
      name: "插话例行",
      instruction: "例行巡检",
      triggers: [{ kind: "cron", expr: "0 9 * * 1" }],
      onFailure: "retry_next_time",
    });
    expect(created.status).toBe(201);
    const routine = RoutineResponse.parse(await created.json()).routine;

    const inTxGate = gated.arm(/from "group_members" inner join "groups"/i, "before", groupId);
    const trialPromise = me.client.post(`/api/routines/${routine.id}/run`);
    await inTxGate.reached;

    const cancelledTurnPush = waitForPush(
      me.push,
      (e): e is Extract<ServerPush, { type: "group_turn" }> =>
        e.type === "group_turn" && e.groupId === groupId && e.current === null && e.next.length === 0,
    );
    const msgPromise = me.client.post(`/api/groups/${groupId}/messages`, { text: "先停下，改为回答我这条" });
    await cancelledTurnPush;

    inTxGate.release();
    await inTxGate.finished;

    const [trialRes, msgRes] = await Promise.all([trialPromise, msgPromise]);
    expect(trialRes.status).toBe(202);
    expect(msgRes.status).toBe(201);

    const userPrompt = await expectControl(me.agent, "prompt");
    expect(userPrompt.text).toBe("先停下，改为回答我这条");

    const trialRoutine = RoutineResponse.parse(await trialRes.json()).routine;
    expect(trialRoutine.runs[0]).toMatchObject({
      status: "stopped",
      note: "派活前回合已停止，没跑起来",
    });

    const dbRuns = await database.sql<{ status: string; note: string }[]>`
      SELECT status, note FROM routine_runs WHERE routine_id = ${routine.id}
    `;
    expect(dbRuns).toEqual([{ status: "stopped", note: "派活前回合已停止，没跑起来" }]);

    const routineLinkedRuns = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${groupId} AND routine_run_id IS NOT NULL
    `;
    expect(routineLinkedRuns).toHaveLength(0);

    const openRuns = await database.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE group_id = ${groupId} AND ended_at IS NULL
    `;
    expect(openRuns).toHaveLength(1);
  });
});
