import { MessageId } from "@baize/shared";
import { describe, expect, it } from "vitest";
import { messageJumpOf, messageJumpState } from "./messageJump.js";

describe("messageJump", () => {
  it("序列化并校验跳往单条消息的路由状态", () => {
    const id = MessageId.parse("msg_42");
    const state = messageJumpState(id);
    expect(messageJumpOf(state)).toBe(id);
  });

  it("缺少字段、类型不对或非法消息 ID 一律返回 null", () => {
    expect(messageJumpOf(null)).toBeNull();
    expect(messageJumpOf(undefined)).toBeNull();
    expect(messageJumpOf("msg_1")).toBeNull();
    expect(messageJumpOf({})).toBeNull();
    expect(messageJumpOf({ jumpToMessageId: 123 })).toBeNull();
    expect(messageJumpOf({ jumpToMessageId: "" })).toBeNull();
  });
});
