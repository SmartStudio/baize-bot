import { z } from "zod";
import { BotId, GroupId, MessageId, Timestamp } from "./domain.js";

export const MESSAGE_SEARCH_DEFAULT_LIMIT = 20;
export const MESSAGE_SEARCH_MAX_LIMIT = 50;
export const MESSAGE_SEARCH_MAX_QUERY = 100;
export const MESSAGE_SEARCH_SNIPPET_MAX = 200;

export const MessageSearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(MESSAGE_SEARCH_MAX_QUERY)
    .refine((value) => !value.includes("\u0000"), "搜索词不能包含空字符"),
  limit: z.preprocess((value) => {
    if (value === undefined) return undefined;
    if (typeof value === "number") return value;
    if (typeof value === "string") return /^\d+$/.test(value) ? Number(value) : Number.NaN;
    return value;
  }, z.number().int().min(1).max(MESSAGE_SEARCH_MAX_LIMIT).default(MESSAGE_SEARCH_DEFAULT_LIMIT)),
});
export type MessageSearchQuery = z.infer<typeof MessageSearchQuery>;

export const MessageSearchSender = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }).strict(),
  z.object({ kind: z.literal("bot"), botId: BotId, name: z.string().min(1).nullable() }).strict(),
  z.object({ kind: z.literal("system") }).strict(),
]);
export type MessageSearchSender = z.infer<typeof MessageSearchSender>;

export const MessageSearchHit = z
  .object({
    messageId: MessageId,
    seq: z.number().int().nonnegative(),
    groupId: GroupId,
    groupKind: z.enum(["solo", "team"]),
    groupName: z.string().min(1),
    sender: MessageSearchSender,
    snippet: z.string().min(1).max(MESSAGE_SEARCH_SNIPPET_MAX),
    createdAt: Timestamp,
  })
  .strict();
export type MessageSearchHit = z.infer<typeof MessageSearchHit>;

export const MessageSearchResponse = z
  .object({
    items: z.array(MessageSearchHit).max(MESSAGE_SEARCH_MAX_LIMIT),
  })
  .strict();
export type MessageSearchResponse = z.infer<typeof MessageSearchResponse>;

export function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function alignSliceStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index < text.length && isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

function alignSliceEnd(text: string, index: number): number {
  if (index >= text.length) return text.length;
  if (index > 0 && isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index - 1;
  }
  return index;
}

export function buildSearchSnippet(text: string, query: string, maxLength = MESSAGE_SEARCH_SNIPPET_MAX): string {
  const normalized = text.replace(/[\r\n]+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 1) return normalized.slice(0, maxLength);

  const needle = query.trim().toLowerCase();
  const matchAt = needle.length > 0 ? normalized.toLowerCase().indexOf(needle) : -1;
  if (matchAt === -1) {
    const end = alignSliceEnd(normalized, maxLength - 1);
    return `${normalized.slice(0, end)}…`;
  }

  const targetLen = Math.min(needle.length, Math.max(1, maxLength - 2));
  const halfBefore = Math.floor((maxLength - 2 - targetLen) / 2);
  let start = Math.max(0, matchAt - halfBefore);

  if (start === 0) {
    const end = alignSliceEnd(normalized, maxLength - 1);
    return `${normalized.slice(0, end)}…`;
  }

  if (start + (maxLength - 1) >= normalized.length) {
    start = alignSliceStart(normalized, Math.max(1, normalized.length - (maxLength - 1)));
    return `…${normalized.slice(start)}`;
  }

  start = alignSliceStart(normalized, start);
  const end = alignSliceEnd(normalized, Math.min(normalized.length, start + (maxLength - 2)));
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}
