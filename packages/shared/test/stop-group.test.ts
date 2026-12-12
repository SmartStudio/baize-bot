import { describe, expect, it } from "vitest";
import { StopGroupResponse } from "../src/index.js";

describe("停止当前回合的响应", () => {
  it("接受合法的停跑统计", () => {
    expect(StopGroupResponse.parse({ stopped: true, cancelledRuns: 2, expiredApprovals: 1 })).toEqual({
      stopped: true,
      cancelledRuns: 2,
      expiredApprovals: 1,
    });
    expect(StopGroupResponse.parse({ stopped: false, cancelledRuns: 0, expiredApprovals: 0 })).toEqual({
      stopped: false,
      cancelledRuns: 0,
      expiredApprovals: 0,
    });
  });

  it("拒绝负数、非整数、缺字段和多余字段", () => {
    expect(StopGroupResponse.safeParse({ stopped: true, cancelledRuns: -1, expiredApprovals: 0 }).success).toBe(false);
    expect(StopGroupResponse.safeParse({ stopped: true, cancelledRuns: 0, expiredApprovals: -1 }).success).toBe(false);
    expect(StopGroupResponse.safeParse({ stopped: true, cancelledRuns: 1.5, expiredApprovals: 0 }).success).toBe(false);
    expect(StopGroupResponse.safeParse({ stopped: true, cancelledRuns: 0 }).success).toBe(false);
    expect(
      StopGroupResponse.safeParse({ stopped: true, cancelledRuns: 0, expiredApprovals: 0, extra: true }).success,
    ).toBe(false);
  });
});
