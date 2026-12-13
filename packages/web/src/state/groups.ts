import type { BotId, Group, GroupId, GroupListItem, Message, MessageId, TaskId, TopicTask } from "@baize/shared";
import { newer, shelfLoad, shelfPrepend, shelfRow, shelfWrite, type Seq } from "./stamped.js";
import type {
  Action,
  Conversation,
  Delta,
  LiveMessageWindow,
  MessageEdge,
  MessageGap,
  PendingCounts,
  PendingLivePush,
  ReadyState,
  TeamOfferOutcome,
} from "./types.js";

// 消息那一架按 revision 取号，不按客户端收到的先后：同一条消息经推送、历史几条路到，谁先到都只认服务端写得更晚的那份。
// 加一是因为新建的消息 revision 为 0，而没见过的条目号按 0 算，要严格更大才写得进。
const messageStamp = (message: Message): Seq => (message.revision + 1) as Seq;

const signerOf = (conversation: Conversation | undefined, known: Message | undefined): BotId | null => {
  if (known?.body.kind === "bot") return known.body.botId;
  if (conversation === undefined) return null;
  return conversation.kind === "solo" ? conversation.botId : conversation.task.currentBotId;
};

// 没有空壳的 delta 没有服务端时间可用。取群里已知最新一条的时间，配合稳定排序落在已知消息之后，不受本地时钟快慢影响；
// 群里一条都没有才退回本地时间。同 id 的完整消息到了会整条覆盖，以服务端时间为准。
const latestKnownAt = (state: ReadyState, groupId: GroupId): string | undefined =>
  (state.messages.rows[groupId] ?? state.messages.early[groupId] ?? []).reduce<string | undefined>(
    (latest, message) =>
      latest === undefined || Date.parse(message.createdAt) > Date.parse(latest) ? message.createdAt : latest,
    undefined,
  );

const streamedInto = (previous: Message | undefined, botId: BotId, delta: Delta, fallbackAt: string): Message => {
  const grown = previous?.body.kind === "bot" ? previous.body : null;
  return {
    id: delta.messageId,
    groupId: delta.groupId,
    body: { kind: "bot", botId, text: (grown?.text ?? "") + delta.delta, streaming: !delta.done },
    createdAt: previous?.createdAt ?? fallbackAt,
    revision: delta.revision,
    visibleTo: delta.visibleTo,
  };
};

// 晚到的旧消息不顶掉 lastMessage：同 id 的要 revision 比现在这份新，不同 id 的看时间不早于现在这条。
const supersedes = (current: Message | null, candidate: Message): boolean =>
  current === null ||
  (current.id === candidate.id
    ? candidate.revision > current.revision
    : Date.parse(candidate.createdAt) >= Date.parse(current.createdAt));

const touchGroup = (conversations: Conversation[], groupId: GroupId, rows: readonly Message[]): Conversation[] =>
  conversations.map((c) => {
    if (c.groupId !== groupId) return c;
    const lastMessage = rows.reduce((current, row) => (supersedes(current, row) ? row : current), c.lastMessage);
    return lastMessage === c.lastMessage ? c : { ...c, lastMessage };
  });

// 漏档的消息拿到了不旧于漏档那一版的完整消息，这条就补齐了。
const closeGaps = (gaps: Gaps, rows: readonly Message[]): Gaps => {
  const satisfied = rows.filter((row) => (gaps[row.id]?.revision ?? Infinity) <= row.revision);
  if (satisfied.length === 0) return gaps;
  const next = { ...gaps };
  for (const row of satisfied) delete next[row.id];
  return next;
};

type Gaps = ReadyState["messageGaps"];

// 补不齐的漏档：消息没了、群没了或群里没有 Bot 了，单拉只会回 404，留着只会被别的漏档带着反复去拉。
const dropGaps = (gaps: Gaps, doomed: (gap: MessageGap, messageId: MessageId) => boolean): Gaps => {
  const entries = Object.entries(gaps) as [MessageId, MessageGap][];
  if (!entries.some(([id, gap]) => doomed(gap, id))) return gaps;
  return Object.fromEntries(entries.filter(([id, gap]) => !doomed(gap, id))) as Gaps;
};

// 单拉失败到了上限的漏档，在重连或重拉历史时重新给一轮机会。每轮都要外部事件触发，不会自己无限重拉。
export const rearmGaps = (gaps: Gaps, groupId?: GroupId): Gaps => {
  const entries = Object.entries(gaps) as [MessageId, MessageGap][];
  const rearmed = (gap: MessageGap) => gap.attempts > 0 && (groupId === undefined || gap.groupId === groupId);
  if (!entries.some(([, gap]) => rearmed(gap))) return gaps;
  return Object.fromEntries(entries.map(([id, gap]) => [id, rearmed(gap) ? { ...gap, attempts: 0 } : gap])) as Gaps;
};

const EMPTY_LIVE_WINDOW: LiveMessageWindow = { ids: [], oldestAt: null, pendingPushes: [] };

const isOlderThanWindow = (msgAt: number, revision: number, oldestAt: number | null, hasMore: boolean): boolean =>
  hasMore && oldestAt !== null && (msgAt < oldestAt || (msgAt === oldestAt && revision > 0));

const upsertPendingPush = (pending: readonly PendingLivePush[], entry: PendingLivePush): readonly PendingLivePush[] => {
  const existing = pending.find((item) => item.id === entry.id);
  if (existing === undefined) return [...pending, entry];
  return pending.map((item) =>
    item.id === entry.id
      ? {
          id: entry.id,
          seq: entry.seq > item.seq ? entry.seq : item.seq,
          createdAt: entry.createdAt,
          revision: entry.revision > item.revision ? entry.revision : item.revision,
        }
      : item,
  );
};

// 没拉过历史的群，推送先记进 messages.early，历史到了再合并，见 stamped.ts 的 Shelf。
// 群有没有拉过历史只看 messagesLoadedAt，推送不算。shelfWrite 比不过时也回新对象，写没写进去看架上是不是这一份。
const written = (state: ReadyState, groupId: GroupId, message: Message, seq: Seq): ReadyState => {
  const messages = shelfWrite(state.messages, groupId, messageStamp(message), message);
  if (shelfRow(messages, groupId, message.id) !== message) return state;

  const prev = state.liveMessageWindows?.[groupId] ?? EMPTY_LIVE_WINDOW;
  let liveWindow = prev;
  if (!prev.ids.includes(message.id)) {
    const msgAt = Date.parse(message.createdAt);
    const edge = state.messageEdges[groupId];
    const synced = (state.messagesLoadedAt[groupId] ?? 0) > (state.reconnectedAt ?? 0);
    const older = isOlderThanWindow(msgAt, message.revision, prev.oldestAt, edge?.hasMore === true);
    if (!synced) {
      liveWindow = {
        ...prev,
        pendingPushes: upsertPendingPush(prev.pendingPushes, {
          id: message.id,
          seq,
          createdAt: msgAt,
          revision: message.revision,
        }),
      };
    } else if (!older) {
      liveWindow = {
        ids: [...prev.ids, message.id],
        oldestAt: prev.oldestAt ?? msgAt,
        pendingPushes: upsertPendingPush(prev.pendingPushes, {
          id: message.id,
          seq,
          createdAt: msgAt,
          revision: message.revision,
        }),
      };
    }
  }

  return {
    ...state,
    messages,
    liveMessageWindows: {
      ...state.liveMessageWindows,
      [groupId]: liveWindow,
    },
    conversations: touchGroup(state.conversations, groupId, [message]),
    messageGaps: closeGaps(state.messageGaps, [message]),
  };
};

// 重拉的最近一页接得上已经翻出来的更早几页，翻到哪还算数；接不上的话中间缺了一段，从这一页的头重新往上翻。
const latestEdge = (
  edge: MessageEdge | undefined,
  knownIds: readonly MessageId[] | undefined,
  page: readonly Message[],
  hasMore: boolean,
): MessageEdge => {
  const head = page[0];
  if (edge !== undefined && head !== undefined && hasMore && knownIds?.includes(head.id) === true) return edge;
  return { oldest: head?.id ?? null, hasMore };
};

export const teamOf = (item: GroupListItem): Conversation => ({
  kind: "team",
  groupId: item.group.id,
  botIds: item.group.botIds,
  chiefBotId: item.group.chiefBotId,
  task: item.task,
  lastMessage: item.lastMessage,
  pendingApprovals: item.pendingApprovals,
  pendingHandoffs: item.pendingHandoffs,
  poker: item.poker,
});

// 建队卡的终态只往前走，不会退回 offered 或 deferred。回包、推送、历史哪个先带来都记下，不比号。
const withOutcomes = (state: ReadyState, messages: readonly Message[]): ReadyState => {
  let outcomes: Record<MessageId, TeamOfferOutcome> | null = null;
  for (const { id, body } of messages) {
    if (body.kind !== "team_offer" || state.offerOutcomes[id] !== undefined) continue;
    if (body.status !== "confirmed" && body.status !== "dismissed") continue;
    outcomes ??= { ...state.offerOutcomes };
    outcomes[id] = body.status;
  }
  return outcomes === null ? state : { ...state, offerOutcomes: outcomes };
};

// 名单快照按群对账：快照里有的写成员和角标、本地没有的补进来，本地有、快照里没有的团队群移掉。
// 成员每个群各自比号，快照发出之后推送写过的群不动；移掉的群也记号，比它旧的建群消息不再把它带回来。
// 角标只认这份快照和 pending_counts_loaded 两个来源，按群记各自最后写入的请求号，更早发出的请求回包不写。
const reconciled = (state: ReadyState, items: readonly GroupListItem[], seq: Seq): ReadyState => {
  const listed = new Map(items.map((item) => [item.group.id, item]));
  const groupStamps = { ...state.groupStamps };
  const countStamps = { ...state.countStamps };
  const conversations = state.conversations.flatMap((c): Conversation[] => {
    if (c.kind !== "team") return [c];
    const item = listed.get(c.groupId);
    const fresh = newer(state.groupStamps, c.groupId, seq);
    if (fresh) groupStamps[c.groupId] = seq;
    if (item === undefined) {
      if (!fresh) return [c];
      // 移掉的群也给计数盖号：这之前发出的计数晚到，不能再把它的数记进 unlistedCounts。
      if (newer(state.countStamps, c.groupId, seq)) countStamps[c.groupId] = seq;
      return [];
    }
    // 是不是牌桌建群时就定了、不会变，所以不看号，名单说是就是。建桌的推送比名单先到时这里补上。
    let next = c.poker === item.poker ? c : { ...c, poker: item.poker };
    if (fresh) next = { ...next, botIds: item.group.botIds, chiefBotId: item.group.chiefBotId };
    if (newer(state.countStamps, c.groupId, seq)) {
      countStamps[c.groupId] = seq;
      next = { ...next, pendingApprovals: item.pendingApprovals, pendingHandoffs: item.pendingHandoffs };
    }
    return [next];
  });
  const known = new Set(state.conversations.map((c) => c.groupId));
  const unlistedCounts = { ...state.unlistedCounts };
  for (const item of items) {
    const id = item.group.id;
    if (known.has(id) || !newer(state.groupStamps, id, seq)) continue;
    groupStamps[id] = seq;
    const ahead = unlistedCounts[id];
    delete unlistedCounts[id];
    if (newer(state.countStamps, id, seq) || ahead === undefined) {
      countStamps[id] = seq;
      conversations.push(teamOf(item));
    } else conversations.push({ ...teamOf(item), ...ahead });
  }
  return { ...state, groupStamps, countStamps, unlistedCounts, conversations };
};

// 推送建出来的群没有计数，先到的计数有就用它。
const admitted = (state: ReadyState, conversation: Conversation): ReadyState => {
  const ahead = state.unlistedCounts[conversation.groupId];
  if (ahead === undefined) return { ...state, conversations: [...state.conversations, conversation] };
  const unlistedCounts = { ...state.unlistedCounts };
  delete unlistedCounts[conversation.groupId];
  return { ...state, unlistedCounts, conversations: [...state.conversations, { ...conversation, ...ahead }] };
};

const conversationOf = (group: Group, task: TopicTask): Conversation => {
  const base = { groupId: group.id, lastMessage: null, pendingApprovals: 0, pendingHandoffs: 0 };
  if (group.kind === "solo") return { kind: "solo", botId: group.botIds[0], ...base };
  return { kind: "team", botIds: group.botIds, chiefBotId: group.chiefBotId, task, poker: false, ...base };
};

const clearMetricsSync = (current: ReadyState["metricsSync"], taskId: TaskId): ReadyState["metricsSync"] => {
  if (current[taskId] === undefined) return current;
  const next = { ...current };
  delete next[taskId];
  return next;
};

export const reduceGroups = (state: ReadyState, action: Action): ReadyState => {
  switch (action.type) {
    case "bot_created": {
      // 删除推送比建 Bot 的回包先到，这个 Bot 已经没了，不能再加回来。
      if (state.deletedBotIds.includes(action.bot.id)) return state;
      const bots = { ...state.bots, [action.bot.id]: action.bot };
      if (state.conversations.some((c) => c.groupId === action.groupId)) return { ...state, bots };
      return admitted(
        { ...state, bots },
        {
          kind: "solo",
          groupId: action.groupId,
          botId: action.bot.id,
          lastMessage: null,
          pendingApprovals: 0,
          pendingHandoffs: 0,
        },
      );
    }
    case "bot_updated":
      return { ...state, bots: { ...state.bots, [action.bot.id]: action.bot } };
    case "bot_removed": {
      const bots = { ...state.bots };
      delete bots[action.botId];
      const conversations = state.conversations.filter((c) => !(c.kind === "solo" && c.botId === action.botId));
      const deletedBotIds = [...state.deletedBotIds, action.botId];
      // 单聊跟着 Bot 一起删了；团队群的 botIds 不随删 Bot 更新，成员都确认删了才是空群，服务端也不再给它的消息。
      const gone = new Set(
        state.conversations
          .filter((c) =>
            c.kind === "solo" ? c.botId === action.botId : c.botIds.every((id) => deletedBotIds.includes(id)),
          )
          .map((c) => c.groupId),
      );
      return {
        ...state,
        bots,
        conversations,
        deletedBotIds,
        // 删掉的 Bot 不再是任何插件的分配对象，否则改分配会把它的 id 原样提交回去，服务端拒收。
        tools: state.tools.map((tool) =>
          tool.assignedBotIds.includes(action.botId)
            ? { ...tool, assignedBotIds: tool.assignedBotIds.filter((id) => id !== action.botId) }
            : tool,
        ),
        messageGaps: dropGaps(state.messageGaps, (gap) => gone.has(gap.groupId)),
      };
    }
    case "group_created": {
      if (!newer(state.groupStamps, action.group.id, action.seq)) return state;
      const groupStamps = { ...state.groupStamps, [action.group.id]: action.seq };
      if (state.conversations.some((c) => c.groupId === action.group.id)) return { ...state, groupStamps };
      return admitted({ ...state, groupStamps }, conversationOf(action.group, action.task));
    }
    case "group_updated":
      // 号旧不代表内容旧：先发出的请求可能被服务端后处理。挡下来的这份不写，换一次补拉。
      if (!newer(state.groupStamps, action.group.id, action.seq))
        return { ...state, groupsVersion: state.groupsVersion + 1 };
      return {
        ...state,
        groupStamps: { ...state.groupStamps, [action.group.id]: action.seq },
        conversations: state.conversations.map((c) =>
          c.kind === "team" && c.groupId === action.group.id
            ? { ...c, botIds: action.group.botIds, chiefBotId: action.group.chiefBotId }
            : c,
        ),
      };
    case "group_archived": {
      // 解散是终态，不比号就移掉；记下号，比它早发出的名单快照和建群推送不再把它带回来。
      const groupStamps = newer(state.groupStamps, action.groupId, action.seq)
        ? { ...state.groupStamps, [action.groupId]: action.seq }
        : state.groupStamps;
      const groupTurns = { ...state.groupTurns };
      delete groupTurns[action.groupId];
      const stoppingGroups = { ...state.stoppingGroups };
      delete stoppingGroups[action.groupId];
      return {
        ...state,
        groupStamps,
        groupTurns,
        stoppingGroups,
        conversations: state.conversations.filter((c) => c.groupId !== action.groupId),
        messageGaps: dropGaps(state.messageGaps, (gap) => gap.groupId === action.groupId),
      };
    }
    case "group_stop_started":
      return { ...state, stoppingGroups: { ...state.stoppingGroups, [action.groupId]: true } };
    case "group_stop_finished": {
      if (state.stoppingGroups[action.groupId] === undefined) return state;
      const stoppingGroups = { ...state.stoppingGroups };
      delete stoppingGroups[action.groupId];
      return { ...state, stoppingGroups };
    }
    case "group_turn": {
      const { turn } = action;
      if (turn.epoch < (state.turnEpochs[turn.groupId] ?? -1)) return state;
      const groupTurns = { ...state.groupTurns };
      if (turn.current === null && turn.next.length === 0) delete groupTurns[turn.groupId];
      else groupTurns[turn.groupId] = turn;
      return {
        ...state,
        groupTurns,
        turnEpochs: { ...state.turnEpochs, [turn.groupId]: turn.epoch },
      };
    }
    case "turns_cleared":
      return { ...state, groupTurns: {}, turnEpochs: {} };
    case "task_updated": {
      const current = state.metricsSync[action.task.id];
      const metricsSync =
        current?.status === "unsynced" && action.authoritative === true
          ? clearMetricsSync(state.metricsSync, action.task.id)
          : state.metricsSync;
      return {
        ...state,
        metricsSync,
        conversations: state.conversations.map((c) =>
          c.kind === "team" && c.task.id === action.task.id ? { ...c, task: action.task } : c,
        ),
      };
    }
    case "task_metrics_sync_start": {
      const current = state.metricsSync[action.taskId];
      if (current !== undefined && current.epoch >= action.epoch) return state;
      return {
        ...state,
        metricsSync: {
          ...state.metricsSync,
          [action.taskId]: { status: "syncing", epoch: action.epoch, phase: "patching" },
        },
      };
    }
    case "task_metrics_sync_confirming": {
      const current = state.metricsSync[action.taskId];
      if (current?.status !== "syncing" || current.epoch !== action.epoch) return state;
      return {
        ...state,
        metricsSync: {
          ...state.metricsSync,
          [action.taskId]: { ...current, phase: "confirming" },
        },
      };
    }
    case "task_metrics_unsynced": {
      const current = state.metricsSync[action.taskId];
      if (current?.status !== "syncing" || current.epoch !== action.epoch) return state;
      return {
        ...state,
        metricsSync: {
          ...state.metricsSync,
          [action.taskId]: { status: "unsynced", epoch: action.epoch, reason: action.reason },
        },
      };
    }
    case "task_metrics_synced": {
      const current = state.metricsSync[action.taskId];
      if (current === undefined || current.epoch !== action.epoch) return state;
      return {
        ...state,
        metricsSync: clearMetricsSync(state.metricsSync, action.taskId),
      };
    }
    case "task_metrics_retry_start": {
      const current = state.metricsSync[action.taskId];
      if (current?.status !== "unsynced" || current.epoch >= action.epoch) return state;
      return {
        ...state,
        metricsSync: {
          ...state.metricsSync,
          [action.taskId]: {
            status: "syncing",
            epoch: action.epoch,
            phase: "confirming",
            retryReason: current.reason,
          },
        },
      };
    }
    case "task_metrics_retry_failed": {
      const current = state.metricsSync[action.taskId];
      if (current?.status !== "syncing" || current.epoch !== action.epoch || current.retryReason === undefined) {
        return state;
      }
      return {
        ...state,
        metricsSync: {
          ...state.metricsSync,
          [action.taskId]: { status: "unsynced", epoch: action.epoch, reason: current.retryReason },
        },
      };
    }
    case "messages_set": {
      // 历史不是全量，本地有它没有的消息照留。侧栏的最近一条和漏档记录跟着这份历史一起刷新。
      const prevWindow = state.liveMessageWindows?.[action.groupId];
      const knownIds = prevWindow?.ids ?? state.messages.rows[action.groupId]?.map((m) => m.id);
      const messages = shelfLoad(state.messages, action.groupId, messageStamp, action.messages, "kept");
      const rows = messages.rows[action.groupId] ?? [];
      const head = action.messages[0];
      const joined =
        prevWindow !== undefined &&
        state.messageEdges[action.groupId] !== undefined &&
        head !== undefined &&
        action.hasMore &&
        prevWindow.ids.includes(head.id);
      const pageIds = action.messages.map((m) => m.id);
      const pageIdSet = new Set(pageIds);
      const headAt = head !== undefined ? Date.parse(head.createdAt) : null;
      const newOldestAt = joined ? (prevWindow.oldestAt ?? headAt) : headAt;
      let base: MessageId[];
      if (joined) {
        const headIdx = prevWindow.ids.indexOf(head.id);
        const leading = prevWindow.ids.slice(0, headIdx);
        const leadingSet = new Set(leading);
        const trailing = prevWindow.ids.slice(headIdx).filter((id) => !pageIdSet.has(id) && !leadingSet.has(id));
        base = [...leading, ...pageIds, ...trailing];
      } else {
        base = [...pageIds];
      }
      const baseSet = new Set(base);
      const survivingPushes = (prevWindow?.pendingPushes ?? []).filter(
        (entry) =>
          entry.seq > action.seq &&
          !baseSet.has(entry.id) &&
          !isOlderThanWindow(entry.createdAt, entry.revision, newOldestAt, action.hasMore),
      );
      const nextWindow: LiveMessageWindow = {
        ids: [...base, ...survivingPushes.map((entry) => entry.id)],
        oldestAt: newOldestAt ?? survivingPushes[0]?.createdAt ?? null,
        pendingPushes: survivingPushes,
      };
      return withOutcomes(
        {
          ...state,
          messages,
          messagesLoadedAt: { ...state.messagesLoadedAt, [action.groupId]: action.seq },
          messageEdges: {
            ...state.messageEdges,
            [action.groupId]: latestEdge(state.messageEdges[action.groupId], knownIds, action.messages, action.hasMore),
          },
          liveMessageWindows: {
            ...state.liveMessageWindows,
            [action.groupId]: nextWindow,
          },
          conversations: touchGroup(state.conversations, action.groupId, rows),
          messageGaps: rearmGaps(closeGaps(state.messageGaps, rows), action.groupId),
        },
        action.messages,
      );
    }
    case "older_messages_loaded": {
      // 翻页只从最近一页的头往上接，这个群还没拉过最近一页就整页不落。
      if (state.messages.rows[action.groupId] === undefined) return state;
      const messages = shelfPrepend(state.messages, action.groupId, messageStamp, action.messages, action.before);
      // 在途时最近一页重拉过、从别处重新起翻，这一页照样落进列表，翻到哪以重新起翻的为准。
      const edge = state.messageEdges[action.groupId];
      const matchedEdge = edge?.oldest === action.before;
      const messageEdges = matchedEdge
        ? {
            ...state.messageEdges,
            [action.groupId]: { oldest: action.messages[0]?.id ?? action.before, hasMore: action.hasMore },
          }
        : state.messageEdges;
      const prevWindow = state.liveMessageWindows?.[action.groupId];
      let liveMessageWindows = state.liveMessageWindows;
      if (matchedEdge && prevWindow !== undefined) {
        const seen = new Set<MessageId>();
        const prependedIds: MessageId[] = [];
        for (const msg of action.messages) {
          if (!seen.has(msg.id)) {
            seen.add(msg.id);
            prependedIds.push(msg.id);
          }
        }
        liveMessageWindows = {
          ...state.liveMessageWindows,
          [action.groupId]: {
            ...prevWindow,
            ids: [...prependedIds, ...prevWindow.ids.filter((id) => !seen.has(id))],
            oldestAt: action.messages[0] !== undefined ? Date.parse(action.messages[0].createdAt) : prevWindow.oldestAt,
          },
        };
      }
      return withOutcomes(
        {
          ...state,
          messages,
          messageEdges,
          liveMessageWindows,
          conversations: touchGroup(state.conversations, action.groupId, action.messages),
          messageGaps: closeGaps(state.messageGaps, action.messages),
        },
        action.messages,
      );
    }
    case "message_upserted":
      return withOutcomes(written(state, action.message.groupId, action.message, action.seq), [action.message]);
    case "message_delta": {
      const conversation = state.conversations.find((c) => c.groupId === action.groupId);
      // 这条消息手上最新的一份：架上的和侧栏的取 revision 大的。都没有就是没见过，按 0 版空壳算，第一段 delta 是 1 版。
      const shelved = shelfRow(state.messages, action.groupId, action.messageId);
      const summary = conversation?.lastMessage?.id === action.messageId ? conversation.lastMessage : undefined;
      const base = summary !== undefined && summary.revision > (shelved?.revision ?? -1) ? summary : shelved;
      const known = base?.revision ?? 0;
      // delta 只接在紧挨着的上一版上。不比手上的新，是晚到的旧帧或重复帧，丢掉；比它大不止一，中间漏了，
      // 接上去正文就缺一段，不接，记下这一条要单独拉回来：它可能早已落出历史最近的那一页。
      if (action.revision <= known) return state;
      if (action.revision > known + 1) {
        const known = state.messageGaps[action.messageId];
        const revision = Math.max(action.revision, known?.revision ?? 0);
        const gap = { groupId: action.groupId, revision, seq: action.seq, attempts: known?.attempts ?? 0 };
        return { ...state, messageGaps: { ...state.messageGaps, [action.messageId]: gap } };
      }
      const botId = signerOf(conversation, base);
      if (botId === null) return state;
      const fallbackAt = latestKnownAt(state, action.groupId) ?? new Date().toISOString();
      return written(state, action.groupId, streamedInto(base, botId, action, fallbackAt), action.seq);
    }
    case "message_gap_failed": {
      const gap = state.messageGaps[action.messageId];
      if (gap === undefined) return state;
      return {
        ...state,
        messageGaps: { ...state.messageGaps, [action.messageId]: { ...gap, attempts: gap.attempts + 1 } },
      };
    }
    case "message_gone":
      return { ...state, messageGaps: dropGaps(state.messageGaps, (_, id) => id === action.messageId) };
    case "groups_loaded":
      return reconciled(state, action.groups, action.seq);
    case "pending_counts_loaded": {
      const countStamps = { ...state.countStamps };
      const fresh = new Map<GroupId, PendingCounts>();
      const listed = new Set<GroupId>();
      for (const item of [...action.bots, ...action.groups]) {
        const groupId = "bot" in item ? item.groupId : item.group.id;
        listed.add(groupId);
        if (!newer(state.countStamps, groupId, action.seq)) continue;
        countStamps[groupId] = action.seq;
        fresh.set(groupId, { pendingApprovals: item.pendingApprovals, pendingHandoffs: item.pendingHandoffs });
      }
      const conversations = state.conversations.map((conversation) => {
        const current = fresh.get(conversation.groupId);
        if (current === undefined) return conversation;
        fresh.delete(conversation.groupId);
        return { ...conversation, ...current };
      });
      const unlistedCounts: Record<GroupId, PendingCounts> = { ...state.unlistedCounts, ...Object.fromEntries(fresh) };
      // 这份是 Bot 和群两张完整列表，比缓存里某个群的号更晚而里面没有它，说明服务端已经不认这个群：回收，盖号当墓碑。
      // 名单只有团队群，分不出单聊，所以只有这里能回收。
      for (const groupId of Object.keys(state.unlistedCounts) as GroupId[]) {
        if (listed.has(groupId) || !newer(state.countStamps, groupId, action.seq)) continue;
        delete unlistedCounts[groupId];
        countStamps[groupId] = action.seq;
      }
      return { ...state, countStamps, unlistedCounts, conversations };
    }
    case "team_offer_sending":
      return { ...state, offersInFlight: { ...state.offersInFlight, [action.messageId]: true } };
    case "team_offer_sent": {
      const offersInFlight = { ...state.offersInFlight };
      delete offersInFlight[action.messageId];
      return { ...state, offersInFlight };
    }
    default:
      return state;
  }
};
