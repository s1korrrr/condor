/**
 * The V5 request policy: every request has a deadline, and only transient failures are retried. A typed owner refusal
 * (any 4xx other than a timeout or a rate limit) is an answer, never retried.
 */
export const REQUEST_DEADLINE_MS = 15_000;
export const MAX_TRANSIENT_RETRIES = 2;

export class RequestTimeoutError extends Error {
  status = 0;
  code = "request_timeout";
  constructor(ms: number) {
    super(`The V5 service did not answer within ${Math.round(ms / 1000)} s. Retry.`);
    this.name = "RequestTimeoutError";
  }
}

/**
 * fetch with a deadline: the request is aborted when it passes `ms`, and the caller's own signal still cancels it. A timeout
 * throws RequestTimeoutError; a cancel by the caller rethrows the abort untouched.
 */
export async function fetchWithDeadline(url: string, init: RequestInit = {}, ms: number = REQUEST_DEADLINE_MS, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
  const outer = init.signal;
  const relay = () => controller.abort();
  if (outer) { if (outer.aborted) controller.abort(); else outer.addEventListener("abort", relay, { once: true }); }
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new RequestTimeoutError(ms);
    throw error;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", relay);
  }
}

const TRANSIENT_STATUS = new Set([0, 408, 425, 429, 500, 502, 503, 504]);

/** Failures that may succeed on a second try: no answer, a timeout, a network error, or a gateway/overload status. Never a 4xx refusal. */
export function isTransient(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { status, name, message } = error as { status?: unknown; name?: unknown; message?: unknown };
  if (typeof status === "number") return TRANSIENT_STATUS.has(status);
  if (name === "TimeoutError" || name === "RequestTimeoutError") return true;
  return name === "TypeError" && typeof message === "string" && /fetch|network|load failed/i.test(message);
}

export function shouldRetry(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_TRANSIENT_RETRIES && isTransient(error);
}
