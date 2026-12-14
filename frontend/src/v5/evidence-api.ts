import type { HelmExecutorPage } from "./helm-decisions";
import { fetchWithDeadline, RequestTimeoutError } from "./request-policy.ts";

/** The server maximum (condor/v5/evidence.py MAX_PAGE): the whole published set (~90 rows today) comes from one status
 * snapshot in one read, so the snapshot-bound cursor is refused only when a set is larger than this and changes between reads. */
export const EXECUTOR_PAGE_SIZE = 200;

export function executorUrl(options: { cursor?: string | null; limit?: number; since?: number | null; until?: number | null; format?: "page" | "csv" | "json" }): string {
  const query = new URLSearchParams();
  if (options.cursor) query.set("cursor", options.cursor);
  query.set("limit", String(options.limit ?? EXECUTOR_PAGE_SIZE));
  if (options.since != null) query.set("since", String(options.since));
  if (options.until != null) query.set("until", String(options.until));
  if (options.format && options.format !== "page") query.set("format", options.format);
  return `/api/v5/helm/executors?${query}`;
}

/** One page of the Helm executors the owner published; a failed read throws with its HTTP status so retry policy can judge it. */
export async function readExecutorPage(cursor: string | null, since: number | null, until: number | null, signal?: AbortSignal): Promise<HelmExecutorPage> {
  let response: Response;
  try {
    response = await fetchWithDeadline(executorUrl({ cursor, since, until }), { credentials: "include", cache: "no-store", signal });
  } catch (error) {
    if (error instanceof RequestTimeoutError) throw error;
    throw Object.assign(new Error("Helm executors could not be read: the dashboard is unreachable."), { status: 0 });
  }
  if (response.status === 409) throw Object.assign(new Error("The Helm executor list changed while paging; reload to read it again from the newest row."), { status: 409 });
  if (!response.ok) throw Object.assign(new Error(`Helm executors read failed (HTTP ${response.status}).`), { status: response.status });
  return response.json() as Promise<HelmExecutorPage>;
}

/**
 * Why a page of the executor list cannot be read as rows: Helm published no list (state UNAVAILABLE, executors null) or the
 * rows are malformed. A later page like that is a failure of the history, never its end. Null when the page is usable.
 */
export function executorPageProblem(page: HelmExecutorPage | null | undefined): string | null {
  const executors = page?.executors;
  if (executors && typeof executors === "object" && Array.isArray(executors.rows)) return null;
  if (executors) return "the executor rows of this page are malformed";
  return `Helm published no executor list${page?.reason ? ` (${page.reason})` : ""}${page?.state ? `, state ${page.state}` : ""}`;
}

/**
 * The cursor to read next. After a usable page it is that page's own cursor; after an unusable page it is the cursor of the
 * last usable page before it, so a manual "load again" repeats the read that failed and nothing is skipped or assumed ended.
 */
export function nextExecutorCursor(last: HelmExecutorPage, all: readonly HelmExecutorPage[]): string | undefined {
  if (executorPageProblem(last) === null) return last.executors?.next_cursor ?? undefined;
  for (let index = all.length - 2; index >= 0; index -= 1) if (executorPageProblem(all[index]) === null) return all[index].executors?.next_cursor ?? undefined;
  return undefined;
}
