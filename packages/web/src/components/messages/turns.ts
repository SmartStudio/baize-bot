import type { BotId, Message } from "@baize/shared";
import { byCreatedAt } from "../../state/order.js";

export type Turn =
  | { kind: "user"; message: Message }
  | { kind: "bot"; botId: BotId; items: Message[] }
  | { kind: "system"; message: Message };

export const turnsOf = (messages: readonly Message[]): Turn[] => {
  const turns: Turn[] = [];

  for (const message of messages.toSorted(byCreatedAt)) {
    const body = message.body;
    const previous = turns.at(-1);

    switch (body.kind) {
      case "user":
        turns.push({ kind: "user", message });
        break;
      case "bot":
      case "tool_call":
      case "skill_offer":
      case "preference_offer":
        if (previous?.kind === "bot" && previous.botId === body.botId) previous.items.push(message);
        else turns.push({ kind: "bot", botId: body.botId, items: [message] });
        break;
      case "approval":
      case "handoff":
      case "project_offer":
      case "team_offer":
      case "routine_offer":
      case "draft":
      case "plan":
        if (previous?.kind === "bot") previous.items.push(message);
        else turns.push({ kind: "system", message });
        break;
      case "system":
        // 普通说明跟着前面那段 Bot 回答，不把一轮回答切成两截；出错的那条要醒目，单独成一行。
        if (body.tone !== "error" && previous?.kind === "bot") previous.items.push(message);
        else turns.push({ kind: "system", message });
        break;
      case "cost":
        break;
      default: {
        const unreachable: never = body;
        return unreachable;
      }
    }
  }

  return turns;
};
