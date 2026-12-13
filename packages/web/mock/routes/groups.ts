import { z } from "zod";
import {
  BotId,
  CreateGroupRequest,
  DecideApprovalRequest,
  GroupId,
  MessageSearchHit,
  MessageSearchQuery,
  MessageSearchResponse,
  buildSearchSnippet,
  metricKeyOf,
  SendMessageRequest,
  UpdateTaskRequest,
  type MessageSearchSender,
  type ProjectGoal,
  type TopicTask,
} from "@baize/shared";
import {
  appendMessage,
  approvals,
  approvalsIn,
  assignTask,
  bots,
  createGroup,
  groups,
  grants,
  handoffsIn,
  isTeamGroup,
  learnFrom,
  lastMessageOf,
  mentionsIn,
  withMetrics,
  messageFetchFaults,
  messagesByGroupId,
  pendingApprovalsOf,
  pendingHandoffsOf,
  pokerBotName,
  pokerTables,
  respondersOf,
  canGrant,
  contentIn,
  currentGeneration,
  groupGeneration,
  seqOfMessage,
  settleApproval,
  settleLatestPending,
  stopGroupRun,
  streamBotReply,
  tasks,
  voidLatestPendingForBot,
  writeTask,
  type ApprovalDecision,
} from "../state.js";
import { defined, readBody, send, type Route } from "./http.js";
import { clearActiveTurn } from "./test.js";

const DECISION_WORDS = new Map<string, ApprovalDecision>([
  ["批准", "approved"],
  ["同意", "approved"],
  ["拒绝", "rejected"],
  ["不行", "rejected"],
]);

type TaskPatch = Omit<z.infer<typeof UpdateTaskRequest>, "goal" | "goalMetricRebind"> & { goal?: ProjectGoal | null };

// goal 不带 metric 保留原来对的那个，和控制面一样；goalMetricRebind 只在目标存在且仍追踪 from 时更新 metric。
const patchOf = (
  task: TopicTask,
  { goal, goalMetricRebind, ...rest }: z.infer<typeof UpdateTaskRequest>,
): TaskPatch => {
  if (goal !== undefined) {
    return {
      ...rest,
      goal:
        goal === null
          ? null
          : { ...goal, metric: goal.metric === undefined ? (task.goal?.metric ?? null) : goal.metric },
    };
  }
  if (goalMetricRebind !== undefined && task.goal !== null && task.goal.metric === goalMetricRebind.from) {
    return { ...rest, goal: { ...task.goal, metric: goalMetricRebind.to } };
  }
  return rest;
};

const goalMetricAttached = (task: TopicTask, patch: TaskPatch): boolean => {
  const metric = (patch.goal === undefined ? task.goal : patch.goal)?.metric ?? null;
  return (
    metric === null || (patch.metricSources ?? task.metricSources).some((source) => metricKeyOf(source) === metric)
  );
};

const groupListItems = () =>
  [...groups.values()].filter(isTeamGroup).map((group) => {
    const task = tasks.get(group.taskId);
    if (task === undefined) throw new Error(`群 ${group.id} 没有主题任务，mock 状态坏了`);
    return {
      group,
      task: withMetrics(task, new Date()),
      lastMessage: lastMessageOf(group.id),
      pendingApprovals: pendingApprovalsOf(group.id),
      pendingHandoffs: pendingHandoffsOf(group.id),
      poker: pokerTables.has(group.id),
    };
  });

export const groupRoutes: Route = async ({ req, res, url, path, method, push }) => {
  if (path === "/api/groups") {
    if (method === "GET") send(res, 200, { items: groupListItems() });
    else if (method === "POST") {
      const parsed = CreateGroupRequest.safeParse(await readBody(req));
      if (!parsed.success) send(res, 400, { error: "建群字段不对" });
      else {
        const created = createGroup(parsed.data);
        push({ type: "group_created", group: created.group, task: created.task });
        send(res, 200, created);
      }
    } else return false;
    return true;
  }

  const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
  if (taskMatch !== null && method === "PATCH") {
    const rawTaskId = taskMatch[1];
    const taskId = rawTaskId === undefined ? "" : decodeURIComponent(rawTaskId);
    const parsed = UpdateTaskRequest.safeParse(await readBody(req));
    const current = tasks.get(taskId);
    if (current === undefined) send(res, 404, { error: "没有这个任务" });
    else if (!parsed.success) send(res, 400, { error: parsed.error.issues[0]?.message ?? "任务字段不对" });
    else {
      const patch = patchOf(current, parsed.data);
      const next = goalMetricAttached(current, patch) ? writeTask(taskId, defined(patch)) : "goal_metric_missing";
      if (next === "goal_metric_missing") send(res, 400, { error: "目标对的指标不在这个项目的指标里" });
      else if (next === null) send(res, 404, { error: "没有这个任务" });
      else {
        push({ type: "task_updated", task: next });
        send(res, 200, { task: next });
      }
    }
    return true;
  }

  if (path === "/api/messages/search" && method === "GET") {
    const parsed = MessageSearchQuery.safeParse({
      q: url.searchParams.get("q") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      send(res, 400, { error: "搜索参数不合法" });
      return true;
    }
    const { q, limit } = parsed.data;
    const needle = q.toLocaleLowerCase();
    const hits: MessageSearchHit[] = [];
    for (const group of groups.values()) {
      let groupName: string;
      if (group.kind === "solo") {
        const bot = bots.get(group.botIds[0]);
        if (bot === undefined || bot.role === "player" || bot.role === "host") continue;
        groupName = bot.name;
      } else {
        const hasLiveMember = pokerTables.has(group.id) || group.botIds.some((id) => bots.has(id));
        const task = tasks.get(group.taskId);
        if (!hasLiveMember || task === undefined) continue;
        groupName = task.title;
      }
      for (const message of messagesByGroupId.get(group.id) ?? []) {
        if (message.visibleTo !== null && !message.visibleTo.some((viewer) => viewer.kind === "user")) continue;
        const { body } = message;
        if (body.kind !== "user" && body.kind !== "bot" && body.kind !== "system") continue;
        if (!body.text.toLocaleLowerCase().includes(needle)) continue;
        const sender: MessageSearchSender =
          body.kind === "user"
            ? { kind: "user" }
            : body.kind === "system"
              ? { kind: "system" }
              : {
                  kind: "bot",
                  botId: body.botId,
                  name: bots.get(body.botId)?.name ?? pokerBotName(body.botId),
                };
        hits.push(
          MessageSearchHit.parse({
            messageId: message.id,
            seq: seqOfMessage(message.id),
            groupId: message.groupId,
            groupKind: group.kind,
            groupName,
            sender,
            snippet: buildSearchSnippet(body.text, q),
            createdAt: message.createdAt,
          }),
        );
      }
    }
    hits.sort((left, right) => right.seq - left.seq);
    send(res, 200, MessageSearchResponse.parse({ items: hits.slice(0, limit) }));
    return true;
  }

  const messageMatch = /^\/api\/messages\/([^/]+)$/.exec(path);
  if (messageMatch !== null && method === "GET") {
    const messageId = decodeURIComponent(messageMatch[1] ?? "");
    const message = [...messagesByGroupId.values()].flat().find((item) => item.id === messageId);
    const faults = messageFetchFaults.get(messageId) ?? 0;
    if (faults > 0) {
      messageFetchFaults.set(messageId, faults - 1);
      send(res, 503, { error: "单拉消息暂时失败" });
    } else if (message === undefined) send(res, 404, { error: "没有这条消息" });
    else send(res, 200, { message });
    return true;
  }

  // 解散群：单聊回 409。mock 直接把群删掉，别的路由自然都 404；真控制面对解散过的群再点一次回 204，这里回 404。
  const archiveMatch = /^\/api\/groups\/([^/]+)\/archive$/.exec(path);
  if (archiveMatch !== null && method === "POST") {
    const groupId = decodeURIComponent(archiveMatch[1] ?? "");
    const group = groups.get(groupId);
    if (group === undefined) send(res, 404, { error: "没有这个群" });
    else if (!isTeamGroup(group)) send(res, 409, { error: "单聊不能解散，不想要这个 Bot 就删掉它" });
    else {
      groups.delete(groupId);
      pokerTables.delete(groupId);
      push({ type: "group_archived", groupId: group.id });
      send(res, 204);
    }
    return true;
  }

  const stopMatch = /^\/api\/groups\/([^/]+)\/stop$/.exec(path);
  if (stopMatch !== null && method === "POST") {
    const rawGroupId = decodeURIComponent(stopMatch[1] ?? "");
    const parsedId = GroupId.safeParse(rawGroupId);
    const group = parsedId.success ? groups.get(parsedId.data) : undefined;
    if (group === undefined) send(res, 404, { error: "没有这个对象" });
    else if (pokerTables.has(group.id)) send(res, 409, { error: "牌桌里请用按钮出牌" });
    else send(res, 200, stopGroupRun(group.id, push, clearActiveTurn));
    return true;
  }

  const messagesMatch = /^\/api\/groups\/([^/]+)\/messages$/.exec(path);
  if (messagesMatch !== null) {
    const rawGroupId = messagesMatch[1];
    if (rawGroupId === undefined) send(res, 404, { error: "没有这个群" });
    else {
      const groupId = decodeURIComponent(rawGroupId);
      if (!groups.has(groupId) && !pokerTables.has(groupId)) send(res, 404, { error: "没有这个群" });
      else if (method === "GET") {
        const all = (messagesByGroupId.get(groupId) ?? []).filter(
          (message) => message.visibleTo === null || message.visibleTo.some((viewer) => viewer.kind === "user"),
        );
        const before = url.searchParams.get("before");
        const after = url.searchParams.get("after");
        const around = url.searchParams.get("around");
        if ([before, after, around].filter((cursor) => cursor !== null).length > 1) {
          send(res, 400, { error: "before、after 和 around 不能同时使用" });
          return true;
        }
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 50), 200));
        if (around !== null) {
          const at = all.findIndex((message) => message.id === around);
          if (at < 0) send(res, 404, { error: "没有这条消息" });
          else {
            const olderLimit = Math.max(1, Math.ceil(limit / 2));
            const start = Math.max(0, at - olderLimit + 1);
            const olderCount = at - start + 1;
            const newerLimit = Math.max(0, limit - olderCount);
            const end = Math.min(all.length, at + 1 + newerLimit);
            const page = all.slice(start, end);
            send(res, 200, {
              messages: page,
              hasMore: start > 0,
              hasNewer: end < all.length,
              approvals: approvalsIn(page),
              handoffs: handoffsIn(page),
              ...contentIn(page),
            });
          }
        } else if (after !== null) {
          const at = all.findIndex((message) => message.id === after);
          if (at < 0) send(res, 404, { error: "没有这条消息" });
          else {
            const start = at + 1;
            const end = Math.min(all.length, start + limit);
            const page = all.slice(start, end);
            send(res, 200, {
              messages: page,
              hasMore: true,
              hasNewer: end < all.length,
              approvals: approvalsIn(page),
              handoffs: handoffsIn(page),
              ...contentIn(page),
            });
          }
        } else {
          const end = before === null ? all.length : all.findIndex((message) => message.id === before);
          const start = Math.max(0, end - limit);
          const page = all.slice(start, end);
          if (end < 0) send(res, 404, { error: "没有这条消息" });
          else
            send(res, 200, {
              messages: page,
              hasMore: start > 0,
              approvals: approvalsIn(page),
              handoffs: handoffsIn(page),
              ...contentIn(page),
            });
        }
      } else if (method === "POST") {
        const parsed = SendMessageRequest.safeParse(await readBody(req));
        if (!parsed.success) send(res, 400, { error: "消息不能为空" });
        else {
          const text = parsed.data.text;
          const mentions = mentionsIn(groupId, text);
          const message = appendMessage(
            groupId,
            mentions.length > 0 ? { kind: "user", text, mentions } : { kind: "user", text },
          );
          const decision = DECISION_WORDS.get(text.trim());
          const settled = decision === undefined ? null : settleLatestPending(groupId, decision);
          if (settled !== null) {
            push({ type: "approval_updated", approval: settled });
            send(res, 200, { message });
          } else {
            const responders = respondersOf(groupId, mentions);
            for (const botId of responders) {
              const voided = voidLatestPendingForBot(groupId, botId);
              if (voided !== null) push({ type: "approval_updated", approval: voided });
            }
            const [responder] = responders;
            if (responder === undefined) {
              const note = appendMessage(groupId, { kind: "system", text: "没人接这句话。@ 一个 Bot 派活。" });
              push({ type: "message", message: note });
              send(res, 200, { message });
            } else {
              // 只有 @ 才换经手，和控制面 dispatch 一样；全员轮流答时一个说完下一个才开口。
              const assigned = mentions[0] === responder ? assignTask(groupId, responder) : null;
              if (assigned !== null) push({ type: "task_updated", task: assigned });
              const run = currentGeneration();
              const groupGen = groupGeneration(groupId);
              (async () => {
                for (const botId of responders) {
                  // 重置或手动停止之后还没轮到的 Bot 不再开口。
                  if (currentGeneration() !== run || groupGeneration(groupId) !== groupGen) return;
                  await streamBotReply(groupId, botId, text, push);
                }
              })().catch((cause: unknown) => {
                process.stderr.write(`mock 回复跑挂了：${String(cause)}\n`);
              });
              const group = groups.get(groupId);
              const learned = group !== undefined && !isTeamGroup(group) ? learnFrom(text) : null;
              if (learned !== null) {
                const card = appendMessage(groupId, {
                  kind: "preference_offer",
                  botId: BotId.parse(responder),
                  text: learned,
                  private: false,
                  sourceMessageId: message.id,
                  status: "offered",
                  preferenceId: null,
                });
                push({ type: "message", message: card });
              }
              send(res, 200, { message });
            }
          }
        }
      } else return false;
    }
    return true;
  }

  const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(path);
  if (approvalMatch === null || method !== "POST") return false;
  const rawApprovalId = approvalMatch[1];
  const id = rawApprovalId === undefined ? "" : decodeURIComponent(rawApprovalId);
  const parsed = DecideApprovalRequest.safeParse(await readBody(req));
  const approval = approvals.get(id);
  if (approval === undefined) send(res, 404, { error: "没有这条审批" });
  else if (!parsed.success) send(res, 400, { error: "结论只能是批准或拒绝" });
  else if (parsed.data.decision === "approved" && !canGrant(approval, parsed.data.scope)) {
    send(res, 400, { error: "这条审批只能批这一次" });
  } else {
    const next = settleApproval(
      id,
      parsed.data.decision,
      parsed.data.decision === "approved" ? parsed.data.scope : "once",
    );
    if (next === null) send(res, 409, { error: "这条审批已经有结论了" });
    else {
      push({ type: "approval_updated", approval: next });
      send(res, 200, { approval: next, grant: next.grantId === null ? null : (grants.get(next.grantId) ?? null) });
    }
  }
  return true;
};
