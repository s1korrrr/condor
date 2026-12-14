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
 * fetch with a deadline that covers the whole exchange, body included: the request is aborted when it passes `ms`, and the
 * caller's own signal still cancels it. The timer and the cancellation stay in force until the body has been read to its
 * end (or errors, or is cancelled), so a server that sends headers and then stalls cannot hang the reader. A timeout throws
 * RequestTimeoutError, from the fetch itself or from a body read; a cancel by the caller rethrows the abort untouched.
 */
export async function fetchWithDeadline(url: string, init: RequestInit = {}, ms: number = REQUEST_DEADLINE_MS, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let interrupt: (error: unknown) => void = () => {};
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  interrupted.catch(() => {}); // only a body read waits on it; an unread rejection must not surface
  const timer = setTimeout(() => { timedOut = true; controller.abort(); interrupt(new RequestTimeoutError(ms)); }, ms);
  const outer = init.signal;
  const relay = () => { controller.abort(); interrupt(outer?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })); };
  if (outer) { if (outer.aborted) relay(); else outer.addEventListener("abort", relay, { once: true }); }
  const release = () => { clearTimeout(timer); outer?.removeEventListener("abort", relay); };
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    release();
    if (timedOut) throw new RequestTimeoutError(ms);
    throw error;
  }
  if (!response.body) { release(); return response; }
  const reader = response.body.getReader();
  const guarded = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const chunk = await Promise.race([reader.read(), interrupted]);
        if (chunk.done) { release(); stream.close(); } else stream.enqueue(chunk.value);
      } catch (error) {
        release();
        controller.abort();
        reader.cancel().catch(() => {});
        stream.error(timedOut ? new RequestTimeoutError(ms) : error);
      }
    },
    cancel(reason) { release(); controller.abort(); return reader.cancel(reason); },
  });
  return new Response(guarded, { status: response.status, statusText: response.statusText, headers: response.headers });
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
