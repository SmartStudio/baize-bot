import { MessageId } from "@baize/shared";

export type MessageJumpState = { readonly jumpToMessageId: MessageId };

export const messageJumpState = (messageId: MessageId): MessageJumpState => ({ jumpToMessageId: messageId });

export const messageJumpOf = (state: unknown): MessageId | null => {
  if (typeof state !== "object" || state === null || !("jumpToMessageId" in state)) return null;
  const parsed = MessageId.safeParse(state.jumpToMessageId);
  return parsed.success ? parsed.data : null;
};
