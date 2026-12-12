import { useSyncExternalStore } from "react";
import type { GroupId } from "@baize/shared";

const draftsUntilReload = new Map<GroupId, string>();
const draftVersions = new Map<GroupId, number>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// 发送的结果可能在输入框卸载之后才回来，清空或写回都得照样落到那个群上。
export const setDraft = (groupId: GroupId, text: string) => {
  draftVersions.set(groupId, (draftVersions.get(groupId) ?? 0) + 1);
  if (text === "") draftsUntilReload.delete(groupId);
  else draftsUntilReload.set(groupId, text);
  for (const listener of listeners) listener();
};

export const getDraftVersion = (groupId: GroupId): number => draftVersions.get(groupId) ?? 0;

export const useComposerDraft = (groupId: GroupId): string =>
  useSyncExternalStore(subscribe, () => draftsUntilReload.get(groupId) ?? "");
