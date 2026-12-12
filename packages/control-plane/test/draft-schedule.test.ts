import {
  CalendarDraftsResponse,
  CreateBotResponse,
  DecideDraftResponse,
  DraftId,
  RescheduleDraftResponse,
  TodayResponse,
  type NonSchedulableDraftStatus,
} from "@baize/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drafts } from "../src/db/schema.js";
import { claimDueDrafts, contentHash } from "../src/repo/drafts.js";
import { startTestServer, type TestServer } from "./helpers/client.js";
import {
  contentJob,
  createDraft,
  issuePost,
  newDraftId,
  nextOf,
  specOf,
  tweet,
  type ContentJob,
} from "./helpers/content.js";
import { createTestDb, type TestDb } from "./helpers/db.js";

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

const GITHUB = { platform: "github", handle: "baize-dev", token: "ghp_unit" } as const;
const X = { platform: "x", handle: "baize_x", token: "x-unit" } as const;

async function withJob(test: (job: ContentJob) => Promise<void>): Promise<void> {
  const job = await contentJob(server, database.db, [GITHUB, X]);
  try {
    await test(job);
  } finally {
    job.close();
  }
}

async function draftRowOf(id: DraftId) {
  const [row] = await database.db.select().from(drafts).where(eq(drafts.id, id)).limit(1);
  if (row === undefined) throw new Error(`找不到草稿行 ${id}`);
  return row;
}

describe("PATCH /api/drafts/:id/schedule", () => {
  it("调整 pending 草稿排期并推送 draft_updated，不破坏未批状态与指纹", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");
      const spec = specOf(x, tweet("待批草稿改期"), "2030-01-10T10:00:00.000Z");
      await createDraft(job, spec);
      const before = await draftRowOf(spec.draftId);

      const nextTime = "2030-01-12T12:00:00.000Z";
      const res = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, { scheduledAt: nextTime });
      expect(res.status).toBe(200);
      const parsed = RescheduleDraftResponse.parse(await res.json());
      expect(parsed.draft.scheduledAt).toBe(nextTime);
      expect(parsed.draft.status).toBe("pending");

      const pushed = await nextOf(job.push, "draft_updated");
      expect(pushed.draft.id).toBe(spec.draftId);
      expect(pushed.draft.scheduledAt).toBe(nextTime);

      const after = await draftRowOf(spec.draftId);
      expect(after.status).toBe("pending");
      expect(after.contentHash).toBe(before.contentHash);
      expect(after.approvedHash).toBeNull();
      expect(after.decidedAt).toBeNull();
      expect(after.scheduledAt?.toISOString()).toBe(nextTime);
    });
  });

  it("调整 approved 草稿排期保留 contentHash、approvedHash 和已批状态，且按新时间被发布循环认领", async () => {
    await withJob(async (job) => {
      const github = job.accounts.find((account) => account.platform === "github");
      if (github === undefined) throw new Error("没挂上账号");
      const initialTime = "2030-05-01T08:00:00.000Z";
      const spec = specOf(github, issuePost("周报草稿", "发布排期"), initialTime);
      await createDraft(job, spec);

      const approved = await job.client.post(`/api/drafts/${spec.draftId}`, { decision: "approve" });
      expect(approved.status).toBe(200);
      expect(DecideDraftResponse.parse(await approved.json()).draft.status).toBe("approved");
      await nextOf(job.push, "draft_updated");

      const before = await draftRowOf(spec.draftId);
      expect(before.approvedHash).toBe(before.contentHash);
      expect(before.decidedAt).not.toBeNull();

      const rescheduledTime = "2030-05-03T12:00:00.000Z";
      const res = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, { scheduledAt: rescheduledTime });
      expect(res.status).toBe(200);
      const body = RescheduleDraftResponse.parse(await res.json());
      expect(body.draft.status).toBe("approved");
      expect(body.draft.scheduledAt).toBe(rescheduledTime);

      const pushed = await nextOf(job.push, "draft_updated");
      expect(pushed.draft.status).toBe("approved");
      expect(pushed.draft.scheduledAt).toBe(rescheduledTime);

      const after = await draftRowOf(spec.draftId);
      expect(after.status).toBe("approved");
      expect(after.contentHash).toBe(before.contentHash);
      expect(after.approvedHash).toBe(before.approvedHash);
      expect(after.decidedAt?.toISOString()).toBe(before.decidedAt?.toISOString());
      expect(after.scheduledAt?.toISOString()).toBe(rescheduledTime);

      const today = TodayResponse.parse(await (await job.client.get("/api/today")).json());
      const nextDraft = today.next.find((item) => item.kind === "draft" && item.draft.id === spec.draftId);
      expect(nextDraft).toBeDefined();
      expect(nextDraft?.at).toBe(rescheduledTime);

      const beforeDue = await claimDueDrafts(database.db, new Date("2030-05-02T00:00:00.000Z"), []);
      expect(beforeDue.some((item) => item.draft.id === spec.draftId)).toBe(false);
      const afterDue = await claimDueDrafts(database.db, new Date("2030-05-03T12:00:00.000Z"), []);
      expect(afterDue.some((item) => item.draft.id === spec.draftId)).toBe(true);
    });
  });

  it("pending 草稿可传 scheduledAt: null 取消定时；approved 草稿取消定时返回 409 且不会被提前认领发布", async () => {
    await withJob(async (job) => {
      const github = job.accounts.find((account) => account.platform === "github");
      const x = job.accounts.find((account) => account.platform === "x");
      if (github === undefined || x === undefined) throw new Error("没挂上账号");
      const pendingSpec = specOf(x, tweet("取消定时 pending"), "2030-06-01T10:00:00.000Z");
      const approvedTime = "2030-06-02T10:00:00.000Z";
      const approvedSpec = specOf(github, issuePost("取消定时 approved", "标题"), approvedTime);
      await createDraft(job, pendingSpec);
      await createDraft(job, approvedSpec);

      expect((await job.client.post(`/api/drafts/${approvedSpec.draftId}`, { decision: "approve" })).status).toBe(200);
      await nextOf(job.push, "draft_updated");

      const beforeApproved = await draftRowOf(approvedSpec.draftId);

      const resPending = await job.client.patch(`/api/drafts/${pendingSpec.draftId}/schedule`, { scheduledAt: null });
      expect(resPending.status).toBe(200);
      expect(RescheduleDraftResponse.parse(await resPending.json()).draft.scheduledAt).toBeNull();
      expect((await nextOf(job.push, "draft_updated")).draft.scheduledAt).toBeNull();
      expect((await draftRowOf(pendingSpec.draftId)).status).toBe("pending");

      const resApproved = await job.client.patch(`/api/drafts/${approvedSpec.draftId}/schedule`, { scheduledAt: null });
      expect(resApproved.status).toBe(409);
      const errBody = (await resApproved.json()) as { error: string };
      expect(errBody.error).toContain("已批准草稿不能取消定时");

      const afterApproved = await draftRowOf(approvedSpec.draftId);
      expect(afterApproved.status).toBe("approved");
      expect(afterApproved.contentHash).toBe(beforeApproved.contentHash);
      expect(afterApproved.approvedHash).toBe(beforeApproved.approvedHash);
      expect(afterApproved.scheduledAt?.toISOString()).toBe(approvedTime);

      const claimed = await claimDueDrafts(database.db, new Date("2030-06-01T00:00:00.000Z"), []);
      expect(claimed.some((item) => item.draft.id === approvedSpec.draftId)).toBe(false);
    });
  });

  it("带 expectedScheduledAt 时校验并发冲突：匹配则更新，陈旧快照返回 409 且不覆盖数据库", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");
      const t1 = "2030-06-10T10:00:00.000Z";
      const t2 = "2030-06-10T11:00:00.000Z";
      const t3 = "2030-06-11T10:00:00.000Z";

      const spec = specOf(x, tweet("并发改期"), t1);
      await createDraft(job, spec);
      expect((await job.client.post(`/api/drafts/${spec.draftId}`, { decision: "approve" })).status).toBe(200);
      await nextOf(job.push, "draft_updated");

      const firstUpdate = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, {
        scheduledAt: t2,
        expectedScheduledAt: "2030-06-10T10:00:00Z",
      });
      expect(firstUpdate.status).toBe(200);
      await nextOf(job.push, "draft_updated");

      const staleUpdate = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, {
        scheduledAt: t3,
        expectedScheduledAt: t1,
      });
      expect(staleUpdate.status).toBe(409);
      const staleErr = (await staleUpdate.json()) as { error: string };
      expect(staleErr.error).toBe("草稿排期已被更新，请确认最新排期后再改期");
      expect((await draftRowOf(spec.draftId)).scheduledAt?.toISOString()).toBe(t2);

      const pendingSpec = specOf(x, tweet("未排期并发"), null);
      await createDraft(job, pendingSpec);

      const mismatchNull = await job.client.patch(`/api/drafts/${pendingSpec.draftId}/schedule`, {
        scheduledAt: t1,
        expectedScheduledAt: t2,
      });
      expect(mismatchNull.status).toBe(409);
      expect((await draftRowOf(pendingSpec.draftId)).scheduledAt).toBeNull();

      const matchNull = await job.client.patch(`/api/drafts/${pendingSpec.draftId}/schedule`, {
        scheduledAt: t1,
        expectedScheduledAt: null,
      });
      expect(matchNull.status).toBe(200);
      await nextOf(job.push, "draft_updated");
      expect((await draftRowOf(pendingSpec.draftId)).scheduledAt?.toISOString()).toBe(t1);
    });
  });

  it.each<NonSchedulableDraftStatus>(["publishing", "submitting", "unconfirmed", "published", "returned", "failed"])(
    "状态为 %s 的草稿拒绝改期并返回 409",
    async (status) => {
      await withJob(async (job) => {
        const x = job.accounts.find((account) => account.platform === "x");
        if (x === undefined) throw new Error("没挂上账号");
        const initialTime = "2030-07-01T10:00:00.000Z";
        const spec = specOf(x, tweet(`不可改期 ${status}`), initialTime);
        await createDraft(job, spec);

        if (status === "returned") {
          expect((await job.client.post(`/api/drafts/${spec.draftId}`, { decision: "return" })).status).toBe(200);
          await nextOf(job.push, "draft_updated");
        } else if (status === "publishing") {
          await database.db
            .update(drafts)
            .set({ status: "approved", approvedHash: "h", decidedAt: new Date() })
            .where(eq(drafts.id, spec.draftId));
          await database.db
            .update(drafts)
            .set({ status: "publishing", claimedAt: new Date() })
            .where(eq(drafts.id, spec.draftId));
        } else {
          await database.db.update(drafts).set({ status }).where(eq(drafts.id, spec.draftId));
        }

        const res = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, {
          scheduledAt: "2030-07-02T10:00:00.000Z",
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error.length).toBeGreaterThan(0);
        expect((await draftRowOf(spec.draftId)).scheduledAt?.toISOString()).toBe(initialTime);
      });
    },
  );

  it("拒绝跨用户改期与不存在的草稿，返回 404", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");
      const initialTime = "2030-08-01T10:00:00.000Z";
      const spec = specOf(x, tweet("跨用户测试"), initialTime);
      await createDraft(job, spec);

      const other = await contentJob(server, database.db, []);
      try {
        const forbidden = await other.client.patch(`/api/drafts/${spec.draftId}/schedule`, {
          scheduledAt: "2030-08-02T10:00:00.000Z",
        });
        expect(forbidden.status).toBe(404);
      } finally {
        other.close();
      }
      expect((await draftRowOf(spec.draftId)).scheduledAt?.toISOString()).toBe(initialTime);

      const missing = await job.client.patch(`/api/drafts/${newDraftId()}/schedule`, {
        scheduledAt: "2030-08-02T10:00:00.000Z",
      });
      expect(missing.status).toBe(404);
    });
  });

  it("非法请求体或非法时间戳返回 400", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");
      const spec = specOf(x, tweet("参数校验"), "2030-09-01T10:00:00.000Z");
      await createDraft(job, spec);

      for (const payload of [
        { scheduledAt: "not-a-date" },
        {},
        { scheduledAt: null, status: "approved" },
        { scheduledAt: "2030-09-02T10:00:00+08:00" },
        { scheduledAt: "2030-09-02T10:00:00.000Z", expectedScheduledAt: "not-a-date" },
        { scheduledAt: "2030-09-02T10:00:00.000Z", expectedScheduledAt: "2030-09-01T10:00:00+08:00" },
      ]) {
        const res = await job.client.patch(`/api/drafts/${spec.draftId}/schedule`, payload);
        expect(res.status, JSON.stringify(payload)).toBe(400);
      }

      const malformed = await fetch(`${job.client.origin}/api/drafts/${spec.draftId}/schedule`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          ...(job.client.cookie === null ? {} : { cookie: job.client.cookie }),
        },
        body: "{not-json",
      });
      expect(malformed.status).toBe(400);
    });
  });
});

describe("GET /api/drafts/calendar", () => {
  it("返回指定时间范围内的全部排期草稿，不受 today.next 的 20 条上限限制并支持 groupId 与归属人隔离", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");

      const secondBot = CreateBotResponse.parse(await (await job.client.post("/api/bots", { name: "二号" })).json());
      const secondGroupId = secondBot.group.id;

      const rows = Array.from({ length: 26 }, (_, index) => {
        const id = newDraftId();
        const content = tweet(`日历第 ${index + 1} 条`);
        const hash = contentHash({ platform: x.platform, accountId: x.id, content });
        const day = String(1 + Math.floor(index / 2)).padStart(2, "0");
        const hour = index % 2 === 0 ? "09" : "18";
        return {
          id,
          ownerId: job.user.id,
          groupId: index >= 23 ? secondGroupId : job.groupId,
          botId: index >= 23 ? secondBot.bot.id : job.botId,
          runId: null,
          planId: null,
          accountId: x.id,
          platform: x.platform,
          content,
          contentHash: hash,
          approvedHash: hash,
          status: index === 25 ? ("pending" as const) : ("approved" as const),
          scheduledAt: new Date(`2031-03-${day}T${hour}:00:00.000Z`),
          decidedAt: index === 25 ? null : new Date("2031-02-01T00:00:00.000Z"),
        };
      });

      const returnedId = newDraftId();
      const returnedContent = tweet("已退回不应出现");
      const returnedHash = contentHash({ platform: x.platform, accountId: x.id, content: returnedContent });

      const unscheduledId = newDraftId();
      const unscheduledContent = tweet("未定时间不应出现");
      const unscheduledHash = contentHash({ platform: x.platform, accountId: x.id, content: unscheduledContent });

      const outOfRangeId = newDraftId();
      const outContent = tweet("范围外草稿");
      const outHash = contentHash({ platform: x.platform, accountId: x.id, content: outContent });

      await database.db.insert(drafts).values([
        ...rows,
        {
          id: returnedId,
          ownerId: job.user.id,
          groupId: job.groupId,
          botId: job.botId,
          runId: null,
          planId: null,
          accountId: x.id,
          platform: x.platform,
          content: returnedContent,
          contentHash: returnedHash,
          approvedHash: null,
          status: "returned",
          scheduledAt: new Date("2031-03-05T12:00:00.000Z"),
          decidedAt: new Date("2031-02-01T00:00:00.000Z"),
        },
        {
          id: unscheduledId,
          ownerId: job.user.id,
          groupId: job.groupId,
          botId: job.botId,
          runId: null,
          planId: null,
          accountId: x.id,
          platform: x.platform,
          content: unscheduledContent,
          contentHash: unscheduledHash,
          approvedHash: unscheduledHash,
          status: "approved",
          scheduledAt: null,
          decidedAt: new Date("2031-02-01T00:00:00.000Z"),
        },
        {
          id: outOfRangeId,
          ownerId: job.user.id,
          groupId: job.groupId,
          botId: job.botId,
          runId: null,
          planId: null,
          accountId: x.id,
          platform: x.platform,
          content: outContent,
          contentHash: outHash,
          approvedHash: outHash,
          status: "approved",
          scheduledAt: new Date("2031-04-05T12:00:00.000Z"),
          decidedAt: new Date("2031-02-01T00:00:00.000Z"),
        },
      ]);

      const other = await contentJob(server, database.db, [X]);
      try {
        const otherX = other.accounts[0];
        if (otherX === undefined) throw new Error("没挂上别人账号");
        await createDraft(other, specOf(otherX, tweet("别人的日历草稿"), "2031-03-04T12:00:00.000Z"));

        const today = TodayResponse.parse(await (await job.client.get("/api/today")).json());
        expect(today.next.length).toBe(20);
        const beyond20Id = rows[24]?.id;
        expect(beyond20Id).toBeDefined();
        expect(today.next.some((item) => item.kind === "draft" && item.draft.id === beyond20Id)).toBe(false);

        const from = "2031-03-01T00:00:00.000Z";
        const to = "2031-03-31T23:59:59.999Z";
        const allRes = await job.client.get(
          `/api/drafts/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        );
        expect(allRes.status).toBe(200);
        const allParsed = CalendarDraftsResponse.parse(await allRes.json());
        expect(allParsed.truncated).toBe(false);
        expect(allParsed.drafts).toHaveLength(26);
        expect(allParsed.drafts.map((item) => item.id)).toEqual(rows.map((item) => item.id));
        expect(allParsed.drafts.some((item) => item.id === beyond20Id)).toBe(true);
        expect(allParsed.drafts.some((item) => item.id === returnedId)).toBe(false);
        expect(allParsed.drafts.some((item) => item.id === unscheduledId)).toBe(false);
        expect(allParsed.drafts.some((item) => item.id === outOfRangeId)).toBe(false);

        const groupRes = await job.client.get(
          `/api/drafts/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&groupId=${encodeURIComponent(secondGroupId)}`,
        );
        expect(groupRes.status).toBe(200);
        const groupParsed = CalendarDraftsResponse.parse(await groupRes.json());
        expect(groupParsed.drafts.map((item) => item.id)).toEqual(rows.slice(23).map((item) => item.id));
      } finally {
        other.close();
      }
    });
  });

  it("日历查询参数不合法或跨度超过 93 天时返回 400", async () => {
    await withJob(async (job) => {
      for (const qs of [
        "",
        "from=2031-03-01T00:00:00.000Z",
        "from=bad&to=2031-03-10T00:00:00.000Z",
        "from=2031-03-10T00:00:00.000Z&to=2031-03-01T00:00:00.000Z",
        "from=2031-01-01T00:00:00.000Z&to=2031-06-01T00:00:00.000Z",
        "from=2031-03-01T00:00:00.000Z&to=2031-03-10T00:00:00.000Z&extra=1",
      ]) {
        const res = await job.client.get(`/api/drafts/calendar${qs === "" ? "" : `?${qs}`}`);
        expect(res.status, qs).toBe(400);
      }
    });
  });
});
