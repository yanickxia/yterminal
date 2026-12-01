// pane-runtime-store: the owner daemon's live per-pane title and agent status.
//
// Deliberately separate from the workspace store and never persisted: an agent
// spinner rewrites its title several times per second, and keeping it in the
// workspace tree re-rendered the whole app and rewrote the offline cache on
// every frame. Pane ids are globally unique, so entries are keyed by pane.

import { useMemo } from "react";
import { create } from "zustand";
import type { PaneRuntimeStatus } from "../lib/types";
import type { PaneRuntimeView } from "../lib/workspace-agents";
import { useSettingsStore } from "./settings-store";

export type { PaneRuntimeStatus };

export interface PaneRuntimeChange {
  paneId: string;
  /** `null` clears; `undefined` leaves the current value alone. */
  title?: string | null;
  status?: PaneRuntimeStatus | null;
}

interface PaneRuntimeState {
  titles: Readonly<Record<string, string>>;
  statuses: Readonly<Record<string, PaneRuntimeStatus>>;
  apply(changes: readonly PaneRuntimeChange[]): void;
  /** Drop entries for panes that no longer exist. */
  retain(paneIds: ReadonlySet<string>): void;
}

function patch<T>(
  current: Readonly<Record<string, T>>,
  changes: readonly PaneRuntimeChange[],
  pick: (change: PaneRuntimeChange) => T | null | undefined
): Readonly<Record<string, T>> {
  let next = current;
  for (const change of changes) {
    const value = pick(change);
    if (value === undefined) continue;
    const normalized = value === null || value === "" ? undefined : value;
    if (next[change.paneId] === normalized) continue;
    if (next === current) next = { ...current };
    if (normalized === undefined) delete (next as Record<string, T>)[change.paneId];
    else (next as Record<string, T>)[change.paneId] = normalized;
  }
  return next;
}

export const usePaneRuntimeStore = create<PaneRuntimeState>((set, get) => ({
  titles: {},
  statuses: {},
  apply(changes) {
    const { titles, statuses } = get();
    const nextTitles = patch(titles, changes, (change) => change.title);
    const nextStatuses = patch(statuses, changes, (change) => change.status);
    if (nextTitles !== titles || nextStatuses !== statuses) {
      set({ titles: nextTitles, statuses: nextStatuses });
    }
  },
  retain(paneIds) {
    const { titles, statuses } = get();
    const keep = <T,>(record: Readonly<Record<string, T>>) => {
      const stale = Object.keys(record).filter((id) => !paneIds.has(id));
      if (stale.length === 0) return record;
      const next = { ...record };
      for (const id of stale) delete next[id];
      return next;
    };
    const nextTitles = keep(titles);
    const nextStatuses = keep(statuses);
    if (nextTitles !== titles || nextStatuses !== statuses) {
      set({ titles: nextTitles, statuses: nextStatuses });
    }
  },
}));

/** Live titles + statuses for agent roll-ups, stable while nothing changes. */
export function usePaneRuntimeView(): PaneRuntimeView {
  const titles = usePaneRuntimeStore((s) => s.titles);
  const statuses = usePaneRuntimeStore((s) => s.statuses);
  const autoTabTitle = useSettingsStore((s) => s.autoTabTitle);
  return useMemo(
    () => ({ titles, statuses, autoTabTitle }),
    [titles, statuses, autoTabTitle]
  );
}
