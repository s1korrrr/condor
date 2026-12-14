import test from "node:test";
import assert from "node:assert/strict";
import { fetchWithDeadline, isTransient, MAX_TRANSIENT_RETRIES, RequestTimeoutError, shouldRetry } from "../src/v5/request-policy.ts";
import { buildReplaced, loadedBuildId } from "../src/v5/build-watch.ts";
import { createEscapeStack } from "../src/v5/escape-stack.ts";
import { executorUrl } from "../src/v5/evidence-api.ts";

const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));

test("a request past its deadline is aborted with a clear timeout error", async () => {
  await assert.rejects(fetchWithDeadline("/api/v5/x", {}, 20, hang), error => error instanceof RequestTimeoutError && /did not answer within/.test(error.message) && error.status === 0 && error.code === "request_timeout");
});

test("a caller's own cancel is not reported as a timeout", async () => {
  const controller = new AbortController();
  const pending = fetchWithDeadline("/api/v5/x", { signal: controller.signal }, 5_000, hang);
  controller.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
});

test("a request that answers in time is returned and its timer is cleared", async () => {
  const response = await fetchWithDeadline("/api/v5/x", {}, 50, async () => new Response("{}", { status: 200 }));
  assert.equal(response.status, 200);
});

test("retry only transient failures: never a typed 4xx owner refusal", () => {
  for (const status of [0, 408, 429, 502, 503, 504]) assert.equal(isTransient({ status }), true, String(status));
  for (const status of [400, 401, 403, 404, 409, 422]) assert.equal(isTransient({ status }), false, String(status));
  assert.equal(isTransient(new RequestTimeoutError(1000)), true);
  assert.equal(isTransient(Object.assign(new Error("x"), { name: "TimeoutError" })), true);
  assert.equal(isTransient(new TypeError("Failed to fetch")), true);
  assert.equal(isTransient(new TypeError("x is not a function")), false);
  assert.equal(isTransient(new Error("plain")), false);
  assert.equal(isTransient(null), false);
  assert.equal(shouldRetry(0, { status: 503 }), true);
  assert.equal(shouldRetry(MAX_TRANSIENT_RETRIES, { status: 503 }), false);
  assert.equal(shouldRetry(0, { status: 409, code: "refused" }), false);
});

test("a reload is asked for only when both build ids are known and differ", () => {
  assert.equal(buildReplaced("v5-aaa.js", "v5-bbb.js"), true);
  assert.equal(buildReplaced("v5-aaa.js", "v5-aaa.js"), false);
  assert.equal(buildReplaced(null, "v5-bbb.js"), false);
  assert.equal(buildReplaced("v5-aaa.js", null), false);
  const doc = { querySelectorAll: () => [{ getAttribute: () => "/assets/chunk-1.js" }, { getAttribute: () => "/assets/v5-Dv6fOZyq.js" }] };
  assert.equal(loadedBuildId(doc), "v5-Dv6fOZyq.js");
  assert.equal(loadedBuildId({ querySelectorAll: () => [] }), null);
});

test("Escape closes only the top-most overlay, then the next", () => {
  const stack = createEscapeStack();
  const closed = [];
  const removeA = stack.push(() => { closed.push("a"); removeA(); });
  const removeB = stack.push(() => { closed.push("b"); removeB(); });
  let prevented = 0;
  const press = key => stack.handle({ key, preventDefault: () => { prevented += 1; } });
  assert.equal(press("Enter"), false);
  assert.equal(press("Escape"), true);
  assert.deepEqual(closed, ["b"]);
  assert.equal(press("Escape"), true);
  assert.deepEqual(closed, ["b", "a"]);
  assert.equal(press("Escape"), false);
  assert.equal(prevented, 2);
  assert.equal(stack.size, 0);
  assert.equal(stack.handle({ key: "Escape", defaultPrevented: true }), false);
});

test("executor URL carries the cursor, window and format the backend expects", () => {
  assert.equal(executorUrl({}), "/api/v5/helm/executors?limit=200");
  const url = new URL(executorUrl({ cursor: "abc", since: 10, until: 20, format: "csv", limit: 5 }), "https://x.invalid");
  assert.deepEqual(Object.fromEntries(url.searchParams), { cursor: "abc", limit: "5", since: "10", until: "20", format: "csv" });
});
