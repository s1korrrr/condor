import { v5Api } from "./api";
import { retainGoodReports } from "./agent-status";
import type { V5Workspace } from "./contracts";

/**
 * A workspace reader. A 200 can still say a task's latest report timed out (`source_error: "latest_<task>:<code>"`,
 * empty record); the report of the latest good read is then kept, marked `retained`. The earlier read is looked up AFTER
 * the request returns, never before: with overlapping reads, a slow one that times out must keep the good result a
 * faster one stored meanwhile. A read that finishes after a newer read already stored its result is returned but does
 * not replace it. A failed request throws and leaves the stored read as it was.
 */
export function createWorkspaceReader(fetchWorkspace: () => Promise<V5Workspace>, clock: () => number = Date.now) {
  let previous: V5Workspace | null = null;
  let started = 0;
  let stored = 0;
  return async function readWorkspace(): Promise<V5Workspace> {
    const sequence = ++started;
    const fetched = await fetchWorkspace();
    const next = retainGoodReports(previous, fetched, clock());
    if (sequence > stored) {
      stored = sequence;
      previous = next;
    }
    return next;
  };
}

export const readWorkspace = createWorkspaceReader(() => v5Api.workspace());
