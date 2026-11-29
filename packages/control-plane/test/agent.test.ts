import {
  ComputerId,
  ComputerListResponse,
  controlOriginFromAgentUrl,
  ComputerTokenResponse,
  CreateBotResponse,
  MessageListResponse,
  type UserId,
} from "@baize/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findComputerByOwner } from "../src/repo/computers.js";
import { AgentHub } from "../src/agent/hub.js";
import { DEFAULT_RUNTIME_CONFIG, startServer } from "../src/server.js";
import { gatedDb } from "./helpers/gated-db.js";
import { ApiClient, startTestServer, TEST_CREDENTIALS_KEY, type TestServer } from "./helpers/client.js";
import { createTestDb, type TestDb } from "./helpers/db.js";
import { PASSWORD, makeComputer, makeUser, waitFor, type TestComputer } from "./helpers/fixtures.js";
import { helloAgent, openAgent } from "./helpers/agent.js";

let database: TestDb;
let server: TestServer;

beforeAll(async () => {
  database = await createTestDb();
  server = await startTestServer(database.db);
});

afterAll(async () => {
  await server.close();
  await database.close();
});

type Owner = { readonly client: ApiClient; readonly computer: TestComputer; readonly userId: UserId };

async function ownerWithComputer(): Promise<Owner> {
  const user = await makeUser(database.db);
  // token 明文只在建电脑那一刻拿得到，所以要抢在第一次登录之前建。
  const computer = await makeComputer(database.db, user.id);
  const client = server.client();
  expect((await client.login(user.email, PASSWORD)).status).toBe(200);
  return { client, computer, userId: user.id };
}

function statusOf(userId: UserId): () => Promise<string> {
  return async () => {
    const rows = await database.sql<{ status: string }[]>`SELECT status FROM computers WHERE owner_id = ${userId}`;
    return rows[0]?.status ?? "";
  };
}

describe("握手", () => {
  it("token 不对就关连接，不发 welcome", async () => {
    const { computer } = await ownerWithComputer();
    const agent = await openAgent(server.server.port);
    agent.send({
      type: "hello",
      computerId: computer.computerId,
      token: "b".repeat(64),
      version: "test",
      protocol: 5,
      controlOrigin: controlOriginFromAgentUrl(agent.socket.url),
      installId: computer.computerId,
      piSessionVersion: 3,
      uplinkStream: computer.computerId,
      downApplied: 0,
      activeRuns: [],
    });

    expect(await agent.closed()).toBe(4004);
  });

  it("电脑号不存在也关连接", async () => {
    const agent = await openAgent(server.server.port);
    agent.send({
      type: "hello",
      computerId: ComputerId.parse("没有这台电脑"),
      token: "b".repeat(64),
      version: "test",
      protocol: 5,
      controlOrigin: controlOriginFromAgentUrl(agent.socket.url),
      installId: "f112ce55-14af-49b1-a419-18b2e213f288",
      piSessionVersion: 3,
      uplinkStream: ComputerId.parse("没有这台电脑"),
      downApplied: 0,
      activeRuns: [],
    });

    expect(await agent.closed()).toBe(4001);
  });

  it("token 对得上就依次收到 welcome 和 config", async () => {
    const { computer, userId } = await ownerWithComputer();
    const { agent, welcome, config } = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      expect(welcome.ownerId).toBe(userId);
      expect(Date.parse(welcome.serverTime)).not.toBeNaN();
      expect(
        config.bots.map(({ role, name }) => ({ role, name })),
        "新账号只有注册时建好的主助理",
      ).toEqual([{ role: "assistant", name: "主助理" }]);
      expect(config.tools, "工具连接是 M6 的事").toEqual([]);
      expect(config.modelGateway.baseUrl).toBe(`http://localhost:${server.server.port}/gateway/v1`);
      expect(config.modelGateway.apiKey, "网关 key 是 32 字节随机数的十六进制").toMatch(/^[0-9a-f]{64}$/);
    } finally {
      agent.close();
    }
  });

  it("四个数据面地址都拼在代理自报的 controlOrigin 上，不用控制面自己的地址", async () => {
    const { computer } = await ownerWithComputer();
    const origin = "http://computer-box.internal:3101";
    const { agent, config } = await helloAgent(server.server.port, computer.computerId, computer.token, [], {
      controlOrigin: origin,
    });

    try {
      expect({
        mcpProxy: config.mcpProxy.baseUrl,
        hub: config.hub.baseUrl,
        modelGateway: config.modelGateway.baseUrl,
        accountsProxy: config.accountsProxy.baseUrl,
      }).toEqual({
        mcpProxy: `${origin}/mcp-proxy`,
        hub: `${origin}/hub/v1`,
        modelGateway: `${origin}/gateway/v1`,
        accountsProxy: `${origin}/accounts-proxy`,
      });
    } finally {
      agent.close();
    }
  });

  it("本机和远程各报各的 controlOrigin，重发 config 时仍各用各的", async () => {
    const { client, computer } = await ownerWithComputer();
    const remoteResponse = await client.post("/api/computers/remote");
    expect(remoteResponse.status).toBe(200);
    const remote = ComputerTokenResponse.parse(await remoteResponse.json());
    const local = await helloAgent(server.server.port, computer.computerId, computer.token, [], {
      controlOrigin: "http://localhost:3101",
    });
    const box = await helloAgent(server.server.port, remote.computerId, remote.token, [], {
      controlOrigin: "https://baize.example.com",
    });

    try {
      await client.post("/api/bots", { name: "小服" });
      expect((await local.agent.expect("config")).modelGateway.baseUrl).toBe("http://localhost:3101/gateway/v1");
      expect((await box.agent.expect("config")).modelGateway.baseUrl).toBe("https://baize.example.com/gateway/v1");
    } finally {
      local.agent.close();
      box.agent.close();
    }
  });

  it("协议 5 的 hello 缺 controlOrigin 按坏 hello 关连接，不发 welcome", async () => {
    const { computer } = await ownerWithComputer();
    const agent = await openAgent(server.server.port);
    agent.send({
      type: "hello",
      computerId: computer.computerId,
      token: computer.token,
      version: "test",
      protocol: 5,
      installId: computer.computerId,
      piSessionVersion: 3,
      uplinkStream: computer.computerId,
      downApplied: 0,
      activeRuns: [],
    });

    expect(await agent.closed()).toBe(4001);
    expect(agent.received(), "认身份之前就该关掉").toEqual([]);
  });

  it.each([
    ["带路径", "http://computer-box.internal:3101/agent"],
    ["带结尾斜杠", "http://computer-box.internal:3101/"],
    ["带凭据", "http://user:pass@computer-box.internal:3101"],
    ["不是 http(s)", "ws://computer-box.internal:3101"],
    ["不是 URL", "computer-box.internal:3101"],
  ])("controlOrigin %s 按坏 hello 关连接", async (_label, controlOrigin) => {
    const { computer } = await ownerWithComputer();
    const agent = await openAgent(server.server.port);
    agent.send({
      type: "hello",
      computerId: computer.computerId,
      token: computer.token,
      version: "test",
      protocol: 5,
      controlOrigin,
      installId: computer.computerId,
      piSessionVersion: 3,
      uplinkStream: computer.computerId,
      downApplied: 0,
      activeRuns: [],
    });

    expect(await agent.closed()).toBe(4001);
    expect(agent.received()).toEqual([]);
  });

  it("握上手就算在线，断开变休眠", async () => {
    const { computer, userId } = await ownerWithComputer();
    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);

    await waitFor(async () => (await statusOf(userId)()) === "online", "电脑变在线");
    const online = await findComputerByOwner(database.db, userId);
    expect(online?.lastSeenAt, "在线时要留下最后一次见面时间").not.toBeNull();
    expect(online?.idleSince).toBeNull();

    agent.close();
    await waitFor(async () => (await statusOf(userId)()) === "sleeping", "电脑变休眠");
    expect((await findComputerByOwner(database.db, userId))?.idleSince).not.toBeNull();
  });

  it("hello 还在查库时就断开，电脑不会挂在在线上", async () => {
    const { computer, userId } = await ownerWithComputer();
    const agent = await openAgent(server.server.port);
    agent.send({
      type: "hello",
      computerId: computer.computerId,
      token: computer.token,
      version: "test",
      protocol: 5,
      controlOrigin: controlOriginFromAgentUrl(agent.socket.url),
      installId: computer.computerId,
      piSessionVersion: 3,
      uplinkStream: computer.computerId,
      downApplied: 0,
      activeRuns: [],
    });
    // 不等 welcome 就关。认身份那一段是异步的，关闭要排在它后面才看得见这条连接。
    agent.close();

    await waitFor(async () => (await statusOf(userId)()) === "sleeping", "电脑变休眠");
  });

  it("每次 hello 换一把新的网关 key", async () => {
    const { computer } = await ownerWithComputer();
    const first = await helloAgent(server.server.port, computer.computerId, computer.token);
    first.agent.close();
    await first.agent.closed();
    const second = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      expect(second.config.modelGateway.apiKey).not.toBe(first.config.modelGateway.apiKey);
    } finally {
      second.agent.close();
    }
  });

  it("同一台电脑的新连接仍然顶掉旧连接", async () => {
    const { computer, userId } = await ownerWithComputer();
    const first = await helloAgent(server.server.port, computer.computerId, computer.token);
    const second = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      expect(await first.agent.closed()).toBe(4000);
      // 旧连接关掉时表里挂的已经是新连接，不能把这台写成休眠。
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await statusOf(userId)()).toBe("online");
    } finally {
      second.agent.close();
    }
  });

  it("本机和远程同时在线互不顶掉", async () => {
    const { client, computer } = await ownerWithComputer();
    const remoteResponse = await client.post("/api/computers/remote");
    expect(remoteResponse.status).toBe(200);
    const remote = ComputerTokenResponse.parse(await remoteResponse.json());
    const localConnection = await helloAgent(server.server.port, computer.computerId, computer.token);
    const remoteConnection = await helloAgent(server.server.port, remote.computerId, remote.token);

    try {
      expect(localConnection.welcome.kind).toBe("local");
      expect(remoteConnection.welcome.kind).toBe("remote");
      expect(remoteConnection.config.modelGateway.apiKey).not.toBe(localConnection.config.modelGateway.apiKey);
      await client.post("/api/bots", { name: "小服" });
      expect((await localConnection.agent.expect("config")).bots.map((bot) => bot.name)).toEqual(["主助理", "小服"]);
      expect((await remoteConnection.agent.expect("config")).bots.map((bot) => bot.name)).toEqual(["主助理", "小服"]);
      const listed = ComputerListResponse.parse(await (await client.get("/api/computers")).json());
      expect(listed.computers.map(({ kind, status }) => ({ kind, status }))).toEqual([
        { kind: "local", status: "online" },
        { kind: "remote", status: "online" },
      ]);
    } finally {
      localConnection.agent.close();
      remoteConnection.agent.close();
    }
  });
});

describe("心跳", () => {
  it("刷新最后一次见面时间", async () => {
    const { computer, userId } = await ownerWithComputer();
    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      const before = (await findComputerByOwner(database.db, userId))?.lastSeenAt ?? "";
      await new Promise((resolve) => setTimeout(resolve, 20));
      agent.send({ type: "heartbeat", at: new Date().toISOString() });

      await waitFor(
        async () => ((await findComputerByOwner(database.db, userId))?.lastSeenAt ?? "") > before,
        "心跳刷新见面时间",
      );
    } finally {
      agent.close();
    }
  });
});

describe("agent_error", () => {
  it("网关返回 413 时在群里说明内容超过 20 MiB", async () => {
    const { client, computer } = await ownerWithComputer();
    const created = CreateBotResponse.parse(await (await client.post("/api/bots", { name: "小服" })).json());
    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      expect((await client.post(`/api/groups/${created.group.id}/messages`, { text: "发起一次超大请求" })).status).toBe(
        201,
      );
      await agent.expect("prompt");
      agent.send({
        type: "agent_error",
        code: "model_failed",
        detail: "413: 请求体超过 20 MiB 上限",
        groupId: created.group.id,
      });

      let text = "";
      await waitFor(async () => {
        const page = MessageListResponse.parse(
          await (await client.get(`/api/groups/${created.group.id}/messages`)).json(),
        );
        const message = page.messages.at(-1);
        text = message?.body.kind === "system" ? message.body.text : "";
        return text === "这次带的内容太大（超过 20 MiB）";
      }, "413 群消息");
      expect(text).toBe("这次带的内容太大（超过 20 MiB）");
    } finally {
      agent.close();
    }
  });
  it.each([
    ["网关限速的 429", "429 这台电脑请求模型太频繁，网关先挡一下，稍后再试", "模型请求太频繁，被限速了，稍后再试。"],
    [
      "网关首字节超时的 504",
      '504 "[baize:gateway_deadline] 模型上游 120 秒还没开始回话，网关等不及先断开了。"',
      "模型上游太久没回话或者一次说得太久，网关先断开了，稍后再试。",
    ],
    [
      "流到一半网关补的超时事件，秒数不当状态码",
      "[baize:gateway_deadline] 模型上游这次回话超过 450 秒还没说完，网关等不及先断开了。稍后再试，或者把要做的事拆小一点。",
      "模型上游太久没回话或者一次说得太久，网关先断开了，稍后再试。",
    ],
    [
      "上游自己回的 504，网关照转",
      '504 "[baize:upstream_deadline] 模型上游自己处理超时，返回了 504。"',
      "模型上游自己处理超时了，网关没有断它，稍后再试；一直这样就找管理员看看上游。",
    ],
    ["不带网关标签的 504，不说是谁断的", "504 Gateway Time-out", "模型请求超时了（504），稍后再试。"],
    [
      "只有措辞没有标签，不当网关超时",
      "模型上游这次回话还没说完，网关等不及先断开了。",
      "模型没回话。检查控制面的上游地址、key 和模型映射（.env 里的 UPSTREAM_BASE_URL、UPSTREAM_API_KEY、GATEWAY_MODELS）。",
    ],
    ["电脑那头断流，Pi 只报 terminated", "terminated", "电脑到网关的连接中途断了，模型这次没说完，稍后再试。"],
  ])("%s，在群里说人话", async (_name, detail, expected) => {
    const { client, computer } = await ownerWithComputer();
    const created = CreateBotResponse.parse(await (await client.post("/api/bots", { name: "小服" })).json());
    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      expect((await client.post(`/api/groups/${created.group.id}/messages`, { text: "发起一次请求" })).status).toBe(
        201,
      );
      await agent.expect("prompt");
      agent.send({ type: "agent_error", code: "model_failed", detail, groupId: created.group.id });

      let text = "";
      await waitFor(async () => {
        const page = MessageListResponse.parse(
          await (await client.get(`/api/groups/${created.group.id}/messages`)).json(),
        );
        const message = page.messages.at(-1);
        text = message?.body.kind === "system" ? message.body.text : "";
        return text !== "";
      }, "模型失败的群消息");
      expect(text).toBe(expected);
    } finally {
      agent.close();
    }
  });
});

describe("Bot 变动重发 config", () => {
  it("新建、改名、删除各重发一次", async () => {
    const { client, computer } = await ownerWithComputer();
    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);

    try {
      const created = CreateBotResponse.parse(await (await client.post("/api/bots", { name: "小服" })).json());
      const afterCreate = await agent.expect("config");
      expect(afterCreate.bots.filter((bot) => bot.role === "member")).toEqual([
        {
          id: created.bot.id,
          role: "member",
          name: "小服",
          tags: [],
          description: created.bot.description,
          preset: null,
        },
      ]);

      expect((await client.patch(`/api/bots/${created.bot.id}`, { name: "小采", description: "买东西" })).status).toBe(
        200,
      );
      const afterRename = await agent.expect("config");
      expect(afterRename.bots.filter((bot) => bot.role === "member")).toEqual([
        { id: created.bot.id, role: "member", name: "小采", tags: [], description: "买东西", preset: null },
      ]);

      expect((await client.delete(`/api/bots/${created.bot.id}`)).status).toBe(204);
      const afterDelete = await agent.expect("config");
      expect(
        afterDelete.bots.map((bot) => bot.role),
        "删完只剩主助理",
      ).toEqual(["assistant"]);
    } finally {
      agent.close();
    }
  });

  it("不发给别人的电脑", async () => {
    const mine = await ownerWithComputer();
    const other = await ownerWithComputer();
    const listener = await helloAgent(server.server.port, other.computer.computerId, other.computer.token);

    try {
      await mine.client.post("/api/bots", { name: "我的" });
      await other.client.post("/api/bots", { name: "他的" });

      // 后建的「他的」先到，说明「我的」那次根本没进这条连接，不靠超时。
      const config = await listener.agent.expect("config");
      expect(config.bots.map((b) => b.name)).toEqual(["主助理", "他的"]);
    } finally {
      listener.agent.close();
    }
  });
});

describe("状态", () => {
  it("GET /api/computers 跟着握手一起变", async () => {
    const { client, computer } = await ownerWithComputer();
    expect(ComputerListResponse.parse(await (await client.get("/api/computers")).json()).computers[0]?.status).toBe(
      "creating",
    );

    const { agent } = await helloAgent(server.server.port, computer.computerId, computer.token);
    try {
      await waitFor(
        async () =>
          ComputerListResponse.parse(await (await client.get("/api/computers")).json()).computers[0]?.status ===
          "online",
        "接口上看到在线",
      );
    } finally {
      agent.close();
    }
  });
});

it("断线缩租查询挂起时停机，查询放行后不再留下宽限收尾计时器", async () => {
  const isolated = await createTestDb();
  const controlled = gatedDb(isolated.sql);
  const live = await startServer({
    db: controlled.db,
    port: 0,
    hostname: "127.0.0.1",
    config: DEFAULT_RUNTIME_CONFIG,
    toolSecretKey: "a".repeat(64),
    credentialsKey: TEST_CREDENTIALS_KEY,
  });
  let shutdown: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let restore: (() => void) | undefined;
  try {
    const user = await makeUser(isolated.db);
    const computer = await makeComputer(isolated.db, user.id);
    const { agent } = await helloAgent(live.port, computer.computerId, computer.token);
    const gate = controlled.arm(/update "computers" set "lease_until"/i, "after", computer.computerId);
    release = gate.release;
    agent.close();
    await gate.reached;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let entered!: () => void;
    const closing = new Promise<void>((resolve) => (entered = resolve));
    const closeAll = AgentHub.prototype.closeAll;
    const observed = vi.spyOn(AgentHub.prototype, "closeAll").mockImplementation(function (this: AgentHub) {
      const pending = closeAll.call(this);
      entered();
      return pending;
    });
    restore = () => observed.mockRestore();
    shutdown = live.close();
    await closing;
    gate.release();
    await shutdown;
    expect(vi.getTimerCount(), "停机不能留下会在关库后继续收尾的宽限计时器").toBe(0);
  } finally {
    release?.();
    vi.useRealTimers();
    await (shutdown ?? live.close());
    restore?.();
    await isolated.close();
  }
});
