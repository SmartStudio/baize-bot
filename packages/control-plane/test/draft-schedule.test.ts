import {
  DecideDraftResponse,
  DraftId,
  RescheduleDraftResponse,
  TodayResponse,
  type NonSchedulableDraftStatus,
} from "@baize/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drafts } from "../src/db/schema.js";
import { claimDueDrafts } from "../src/repo/drafts.js";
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

  it("支持传入 scheduledAt: null 取消定时，且保留 pending 与 approved 的状态和指纹", async () => {
    await withJob(async (job) => {
      const x = job.accounts.find((account) => account.platform === "x");
      if (x === undefined) throw new Error("没挂上账号");
      const pendingSpec = specOf(x, tweet("取消定时 pending"), "2030-06-01T10:00:00.000Z");
      const approvedSpec = specOf(x, tweet("取消定时 approved"), "2030-06-02T10:00:00.000Z");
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
      expect(resApproved.status).toBe(200);
      expect(RescheduleDraftResponse.parse(await resApproved.json()).draft.scheduledAt).toBeNull();
      expect((await nextOf(job.push, "draft_updated")).draft.scheduledAt).toBeNull();

      const afterApproved = await draftRowOf(approvedSpec.draftId);
      expect(afterApproved.status).toBe("approved");
      expect(afterApproved.contentHash).toBe(beforeApproved.contentHash);
      expect(afterApproved.approvedHash).toBe(beforeApproved.approvedHash);
      expect(afterApproved.scheduledAt).toBeNull();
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
