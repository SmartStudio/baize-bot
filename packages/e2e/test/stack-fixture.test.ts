import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { databaseUrl } from "@baize/control-plane";
import { startStack } from "../src/stack.js";
import { startUpstream } from "../src/upstream.js";

const upstream = await startUpstream(() => ({ textChunks: ["好"], usage: { input: 1, output: 1 } }));
const stackOptions = { upstreamBaseUrl: upstream.baseUrl, priceInputPerM: 3, priceOutputPerM: 15 } as const;

describe.sequential("e2e 夹具", () => {
  let abandonedDatabase: string | undefined;
  afterAll(() => upstream.close());

  it.fails("超时的用例不跑自己的 finally", { timeout: 15_000 }, async () => {
    const stack = await startStack({ ...stackOptions, startComputer: false });
    const [row] = await stack.sql<{ name: string }[]>`SELECT current_database() AS name`;
    abandonedDatabase = row?.name;
    await new Promise(() => {});
  });

  it("上一条超时用例建的测试库已经被 afterEach 删掉", async () => {
    expect(abandonedDatabase, "前提：超时用例拿到了库名").toMatch(/^baize_e2e_[0-9a-f]{12}$/);
    const admin = postgres(databaseUrl(), { max: 1, onnotice: () => {} });
    try {
      const rows = await admin`SELECT 1 FROM pg_database WHERE datname = ${abandonedDatabase as string}`;
      expect(rows).toHaveLength(0);
    } finally {
      await admin.end();
    }
  });

  it("没掐断就接回 /agent 链路当场报错，不是一直断开等到用例超时", async () => {
    const stack = await startStack({ ...stackOptions, startComputer: false, cuttableAgentLink: true });
    try {
      expect(() => stack.restoreAgentLink()).toThrow("restoreAgentLink 之前没有 cutAgentLink");
      stack.cutAgentLink();
      expect(() => stack.restoreAgentLink()).not.toThrow();
      expect(() => stack.restoreAgentLink(), "接回过一次再接回同样是顺序错了").toThrow("之前没有 cutAgentLink");
    } finally {
      await stack.close();
    }
  });
});
