import { BotId, Message, MessageId, PokerPersona, Timestamp } from "@baize/shared";
import { z } from "zod";
import { readBody, send, type Route } from "../routes/http.js";
import { assignMessageSeq } from "./messages.js";
import { messagesByGroupId, nextSuffix } from "./store.js";
import { pokerTableOf } from "./poker.js";

// 往牌桌群里塞任意几条话的口子（顺序、溢出、署名这几类用例要造本体不会自己产生的话）。
// 牌桌消息历史统一走 routes/groups.ts，避免重复实现并共用 around/after 分页和 visibleTo 过滤。

const Line = z
  .object({
    speaker: z.union([PokerPersona, z.literal("user")]),
    text: z.string().min(1),
    at: Timestamp.optional(),
    private: z.boolean().optional(),
  })
  .strict();
const SayRequest = z.object({ groupId: z.string().min(1), lines: z.array(Line).min(1) }).strict();

// 和 state/poker.ts 的 botIdOf 同一个写法：牌友的 botId 是 bot_poker_ 加人设名。
const botIdOf = (persona: PokerPersona): BotId => BotId.parse(`bot_poker_${persona}`);

export const tableSideRoutes: Route = async ({ req, res, path, method, push }) => {
  if (path === "/api/poker/test/side/say" && method === "POST") {
    const parsed = SayRequest.safeParse(await readBody(req));
    if (!parsed.success) {
      send(res, 400, { error: parsed.error.issues[0]?.message ?? "请求格式不对" });
      return true;
    }
    const { groupId, lines } = parsed.data;
    if (pokerTableOf(groupId) === null) {
      send(res, 404, { error: "没有这张桌" });
      return true;
    }
    const list = messagesByGroupId.get(groupId) ?? [];
    messagesByGroupId.set(groupId, list);
    for (const line of lines) {
      const message = Message.parse({
        id: MessageId.parse(`msg_side_${nextSuffix()}`),
        groupId,
        body:
          line.speaker === "user"
            ? { kind: "user", text: line.text }
            : { kind: "bot", botId: botIdOf(line.speaker), text: line.text, streaming: false },
        createdAt: line.at ?? new Date().toISOString(),
        revision: 0,
        visibleTo: line.private === true ? [{ kind: "user" }] : null,
      });
      list.push(message);
      assignMessageSeq(message.id);
      push({ type: "message", message });
    }
    send(res, 200, { said: lines.length });
    return true;
  }
  return false;
};
