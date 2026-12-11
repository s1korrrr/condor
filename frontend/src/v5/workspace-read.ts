import { v5Api } from "./api";
import { retainGoodReports } from "./agent-status";
import type { V5Workspace } from "./contracts";

let previous: V5Workspace | null = null;

/**
 * The one way the dashboard reads /api/v5/workspace. A 200 can still say a task's latest report timed out
 * (`source_error: "latest_<task>:<code>"`, empty record); the report of the previous read is then kept, marked
 * `retained`, instead of showing the task as having no report. A failed request throws and leaves `previous` as it was.
 */
export async function readWorkspace(): Promise<V5Workspace> {
  const next = retainGoodReports(previous, await v5Api.workspace(), Date.now());
  previous = next;
  return next;
}
