import type { HelmExecutorPage } from "./helm-decisions";
import { fetchWithDeadline, RequestTimeoutError } from "./request-policy.ts";

export const EXECUTOR_PAGE_SIZE = 50;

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
