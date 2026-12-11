import type { V5TaskReport, V5Workspace } from "./contracts";

/** A last good read shown after a failed one: when the read failed, and why. */
export interface Retention { failedAt: number | null; message: string }

export interface WorkspaceRead {
  data?: V5Workspace;
  isPending?: boolean;
  isError?: boolean;
  error?: Error | null;
  /** Set when the whole workspace request failed and `data` is the earlier good read (every task is retained). */
  retention?: Retention;
}

/** Why this task's report is an earlier one: the whole read failed, or only this task's latest report could not be read. */
export function retentionFor(read: WorkspaceRead, taskId: string): Retention | null {
  if (read.retention) return read.retention;
  const entry = read.data?.retained?.[taskId];
  return entry ? { failedAt: publishedTimestamp(entry.failed_at_ms) ? entry.failed_at_ms : null, message: entry.error } : null;
}

/**
 * A 200 workspace can still carry `source_error: "latest_<task>:<code>"` with an empty record for that task (the owner
 * timed out). That is a failed read of the task, not "the owner published no report": the last good report of the
 * previous read is kept in its place and `retained` names the task, so no page shows it as current.
 */
export function retainGoodReports(previous: V5Workspace | null | undefined, next: V5Workspace, readAtMs: number): V5Workspace {
  const stamped: V5Workspace = { ...next, read_at_ms: readAtMs };
  const latest = next.advisor?.latest_by_task;
  if (!previous || !isRecord(latest) || typeof next.source_error !== "string") return stamped;
  const before = previous.advisor?.latest_by_task;
  const retained: NonNullable<V5Workspace["retained"]> = {};
  const merged = { ...latest };
  for (const taskId of Object.keys(latest)) {
    const code = next.source_error.split(";").find(value => value.startsWith(`latest_${taskId}:`))?.slice(`latest_${taskId}:`.length);
    const record = latest[taskId]?.record;
    const good = isRecord(before) ? before[taskId] : undefined;
    if (code === undefined || (record !== null && record !== undefined) || !good || !isRecord(good.record)) continue;
    merged[taskId] = good;
    retained[taskId] = { failed_at_ms: readAtMs, last_good_read_ms: previous.retained?.[taskId]?.last_good_read_ms ?? previous.read_at_ms ?? null, error: code };
  }
  if (!Object.keys(retained).length) return stamped;
  return { ...stamped, advisor: { ...next.advisor, latest_by_task: merged }, retained };
}

export function sourceFailure(read: WorkspaceRead, source: string): string | undefined {
  const errors = read.data?.source_error;
  return typeof errors === "string" ? errors.split(";").find(value => value.startsWith(`${source}:`))?.slice(source.length + 1) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function advisorUnread(reason: string) {
  return { state: "unavailable", message: `Advisor state not read: ${reason}` } as const;
}

export function advisorTaskProfile(read: WorkspaceRead, taskId: string | null | undefined) {
  if (taskId == null) return undefined;
  const profiles = read.data?.advisor?.task_profiles;
  return Array.isArray(profiles) ? profiles.find(profile => isRecord(profile) && profile.task_id === taskId) : undefined;
}

export function advisorAvailability(read: WorkspaceRead) {
  if (read.isPending) return { state: "loading", message: "Advisor state not read: loading advisor evidence." } as const;
  if (read.isError) return { state: "upstream_error", message: `Advisor state not read: upstream error: ${read.error?.message || "Workspace read failed"} · Source: /api/v5/workspace` } as const;
  const failure = sourceFailure(read, "advisor");
  if (failure) return { state: "upstream_error", message: `Advisor state not read: upstream error: ${failure} · Source: /v1/advice/status` } as const;
  const advisor = read.data?.advisor;
  if (!isRecord(advisor)) return advisorUnread("advisor is not published as an object · Source: /v1/advice/status");
  if (advisor.task_profiles !== undefined) {
    if (!Array.isArray(advisor.task_profiles)) return advisorUnread("task_profiles is not an array · Source: /api/v5/workspace");
    if (advisor.task_profiles.some(profile => !isRecord(profile))) return advisorUnread("task_profiles contains an invalid profile · Source: /api/v5/workspace");
    if (advisor.task_profiles.some(profile => profile.enabled !== undefined && typeof profile.enabled !== "boolean")) return advisorUnread("task_profiles.enabled is invalid · Source: /api/v5/workspace");
  }
  if (advisor.scheduler !== undefined && !isRecord(advisor.scheduler)) return advisorUnread("scheduler is not an object · Source: /api/v5/workspace");
  if (advisor.latest_by_task !== undefined && !isRecord(advisor.latest_by_task)) return advisorUnread("latest_by_task is not an object · Source: /api/v5/workspace");
  if (advisor.enabled === false) return { state: "disabled", message: "Advisor is disabled by the owner service." } as const;
  if (advisor.enabled === true) return { state: "enabled", message: "Advisor is enabled by the owner service." } as const;
  return advisorUnread("advisor.enabled is not published · Source: /v1/advice/status");
}

const scheduledRoles = [
  { id: "market_analyst", taskId: "market_context", name: "Market analyst" },
  { id: "source_auditor", taskId: "source_quality", name: "Source auditor" },
  { id: "decision_reviewer", taskId: "decision_review", name: "Decision reviewer" },
] as const;

const failedReports = new Set(["REJECTED", "NOT_SENT", "UNKNOWN_CHARGE", "CANCELLED_UNKNOWN_CHARGE", "LATE_OR_CLOCK_INVALID"]);

function publishedTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
}

/**
 * Why this role's report was not read, or undefined when it was. A failed read shows nothing from an earlier one:
 * the page says it did not read, never that the owner published no report.
 */
export function reportNotRead(read: WorkspaceRead, taskId: string): string | undefined {
  if (retentionFor(read, taskId)) return undefined; // the last good report is shown, labelled, instead
  if (read.isError) return `${read.error?.message || "the workspace read failed"} · Source: /api/v5/workspace`;
  if (!read.data) return "the workspace read has not finished";
  const failure = sourceFailure(read, `latest_${taskId}`);
  return failure ? `${failure} · Source: /v1/advice/status` : undefined;
}

/** The owner's list leaves the decision review out when the dashboard has no paper status file to ask about. */
export function reportNotRequested(read: WorkspaceRead, taskId: string): string | undefined {
  const latest = read.data?.advisor?.latest_by_task;
  return taskId === "decision_review" && isRecord(latest) && latest[taskId] === undefined ? "not requested: no paper status file" : undefined;
}

function elapsedTime(durationMs: number) {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function reportAge(timestamp: number | null, nowMs: number) {
  if (timestamp === null) return "age not published";
  if (!Number.isFinite(nowMs) || nowMs < timestamp) return "age unavailable (clock mismatch)";
  return `${elapsedTime(nowMs - timestamp)} ago`;
}

/** "12:20:01 UTC", with the date only when it is not today (UTC). */
function clock(timestamp: number, nowMs: number) {
  const iso = new Date(timestamp).toISOString();
  const time = `${iso.slice(11, 19)} UTC`;
  return Number.isFinite(nowMs) && iso.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10) ? time : `${iso.slice(0, 10)} ${time}`;
}

/**
 * The advisor's one-line display text for a report, or null. It is the advisor's own words; no bot reads it.
 */
export function reportConclusion(report: V5TaskReport | undefined): string | null {
  const advice = report?.record?.result?.advice;
  const text = [advice?.assessment, advice?.summary].filter((part): part is string => typeof part === "string" && part.trim() !== "").map(part => part.trim());
  if (!text.length) return null;
  const line = text.join(" — ").replace(/\s+/g, " ");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * What the owner's validity cutoff means: the owner rejects a report requested at or before it. The owner moves the cutoff
 * for several reasons (a source change, an observation gap, a source outage), so `reason` is its own code, not a guess.
 * It is not the time a report stopped being current, and it says nothing about a report requested after it.
 */
export function watermarkNote(report: V5TaskReport | undefined, nowMs: number) {
  const watermark = report?.validity_watermark;
  if (!watermark || report?.status === "CURRENT_REPORT" || !publishedTimestamp(watermark.watermark_ms)) return null;
  const requested = report?.record?.result?.requested_at_ms;
  const at = clock(watermark.watermark_ms, nowMs);
  const applies = publishedTimestamp(requested) ? requested <= watermark.watermark_ms : null;
  return {
    label: "Owner validity cutoff",
    value: `${at} · ${watermark.reason} · reports requested at or before this time cannot be current`
      + (applies === false ? ". This report was requested after it, so the cutoff is not why it is not current" : applies === null ? ". The request time of this report is not published" : ""),
  };
}

/**
 * What the owner's scheduler published about its last attempt, in plain words, or null. Only the two exact published
 * forms are recognised (hummingbot-api services/strategies/v5_advisory/service.py): `REFUSED` (the owner answered an
 * HTTP 409: busy, budget refused or disabled; it does not publish which) and `SCHEDULER_ERROR:<ExceptionType>` (an
 * unexpected exception). Anything else, including a status that merely contains "refus", is not reworded here.
 * No cause and no resume time are ever inferred.
 */
export function advisorAttemptNote(read: WorkspaceRead, nowMs = Date.now()): { kind: "refused" | "error"; text: string } | null {
  if (read.isError) return null;
  const scheduler = read.data?.advisor?.scheduler;
  const status = scheduler?.last_status;
  if (typeof status !== "string") return null;
  const error = /^SCHEDULER_ERROR:(.+)$/.exec(status)?.[1];
  if (status !== "REFUSED" && error === undefined) return null;
  // The owner sets last_attempt_ms and task_id when an attempt STARTS and last_status only when it returns, so the status
  // can describe an earlier attempt than the time shown. They are two facts and are never joined into one event.
  const attempt = scheduler?.last_attempt_ms;
  const task = typeof scheduler?.task_id === "string" && scheduler.task_id ? ` (task ${scheduler.task_id})` : "";
  const started = publishedTimestamp(attempt) && attempt <= nowMs ? ` Last attempt started ${clock(attempt, nowMs)}${task}; its result may not be published yet.` : "";
  const reason = refusalReason(scheduler);
  return error !== undefined
    ? { kind: "error", text: `Latest advisor scheduler result: an error, ${error} (owner status ${status}; the time of that result is not published, only the error type).${started}` }
    : reason !== null
      ? { kind: "refused", text: `Latest advisor result: refused (owner status ${status}; last refusal: ${reason}${boundTask(scheduler) ? ` for task ${boundTask(scheduler)}` : ", task not published"}; the time of that result is not published).${started}` }
      : { kind: "refused", text: `Latest advisor result: refused (owner status ${status}; the time and reason of that result are not published).${started}` };
}

/**
 * The task the owner binds its latest result to (`last_task_id`, a finished-task id), or null. `task_id` is NOT that: the
 * owner sets it when an attempt starts, so after one task finishes REFUSED and another starts, `task_id` names the
 * newer task while `last_status` and `last_reason` still describe the older one.
 */
function boundTask(scheduler: { last_task_id?: unknown } | undefined): string | null {
  const task = scheduler?.last_task_id;
  return typeof task === "string" && task ? task : null;
}

/** The owner's own reason for its latest refusal, or null when it publishes none. */
function refusalReason(scheduler: { last_reason?: unknown } | undefined): string | null {
  const reason = scheduler?.last_reason;
  return typeof reason === "string" && reason.trim() ? reason.trim() : null;
}

/**
 * "Silent: <reason>" for the agent whose task the owner binds the latest refusal to (`last_task_id`). The owner's
 * `task_id` only names the attempt that started last, so it never attributes a refusal; without a bound task no agent is
 * marked silent, and the page-level note says "last refusal: <reason>, task not published".
 */
export function silentBecauseRefused(read: WorkspaceRead, nowMs = Date.now(), taskId?: string | null): string | null {
  if (advisorAttemptNote(read, nowMs)?.kind !== "refused") return null;
  const scheduler = read.data?.advisor?.scheduler;
  if (!taskId || boundTask(scheduler) !== taskId) return null;
  return `Silent: ${refusalReason(scheduler) ?? "refused, reason not published"}`;
}

export function scheduledAgentLines(read: WorkspaceRead, nowMs = Date.now()) {
  const availability = advisorAvailability(read);
  // A failed read shows nothing from an earlier one: the line says the advisor was not read.
  const advisor = read.isError ? undefined : read.data?.advisor;
  const scheduler = advisor?.scheduler;
  const refusal = availability.state === "enabled" && scheduler?.enabled !== false ? advisorAttemptNote(read, nowMs)?.text ?? null : null;
  return scheduledRoles.map(role => {
    const agent = Array.isArray(read.data?.agents) ? read.data.agents.find(value => isRecord(value) && value.id === role.id) : undefined;
    const profile = advisorTaskProfile(read, role.taskId);
    const latest = advisor?.latest_by_task?.[role.taskId];
    const result = latest?.record?.result;
    const malformedReport = latest != null && (!isRecord(latest) || (latest.record != null && !isRecord(result)) || (latest.status === "CURRENT_REPORT" && !isRecord(result)));
    const report = isRecord(result) && latest?.task_id === role.taskId && result.task_id === role.taskId ? result : undefined;
    const received = publishedTimestamp(report?.received_at_ms) ? report.received_at_ms : null;
    const expiry = publishedTimestamp(report?.expires_at_ms) ? report.expires_at_ms : null;
    const expired = expiry !== null && Number.isFinite(nowMs) && nowMs >= expiry;
    const kept = retentionFor(read, role.taskId);
    const failure = (kept ? undefined : sourceFailure(read, `latest_${role.taskId}`)) || sourceFailure(read, "task_profiles");
    const nextRun = scheduler?.next_run_by_task?.[role.taskId];
    const schedule = publishedTimestamp(nextRun) ? (nextRun > nowMs ? `next run ~${clock(nextRun, nowMs)}` : `next run was due ${clock(nextRun, nowMs)}`) : "schedule not published";
    let state = "State not published";
    let reason = "Owner scheduling state is not published.";
    if (availability.state !== "enabled") {
      state = availability.state === "disabled" ? "Disabled" : availability.state === "loading" ? "Loading" : availability.state === "upstream_error" ? "Upstream error" : "Unavailable";
      reason = availability.message;
    } else if (kept && report?.status === "ACCEPTED" && received !== null) {
      // A read failed after this report was read: it is the last good report, never "current".
      state = `Last good report from ${clock(received, nowMs)}; read failed at ${kept.failedAt === null ? "an unknown time" : clock(kept.failedAt, nowMs)}`;
      reason = `The latest read of this report failed (${kept.message}), so the last good report is shown. Its published expiry is shown separately; whether it is still the owner's current report is not known.`;
    } else if (failure) {
      state = "Upstream error";
      reason = `${failure} · Source: /api/v5/workspace`;
    } else if (malformedReport) {
      state = "Unavailable";
      reason = advisorUnread(`latest_${role.taskId}.record.result is not an object · Source: /api/v5/workspace`).message;
    } else if (profile?.enabled === false) {
      state = "Disabled";
      reason = profile.reason || "Owner task enabled: false";
    } else if (scheduler?.enabled === false) {
      state = "Not scheduled";
      reason = `Owner scheduler enabled: false · ${scheduler.last_status ?? "scheduler status not published"}`;
    } else if (report?.status && failedReports.has(report.status)) {
      state = "Last run failed";
      reason = [report.status, report.reason, report.rejection].filter(Boolean).join(" · ");
    } else if (latest?.status === "HISTORICAL_REPORT") {
      state = "Historical · not current";
      reason = "The owner published this report as HISTORICAL_REPORT: it is not the current report. Its published expiry is shown separately.";
    } else if (report?.status === "ACCEPTED" && expired) {
      state = `Expired ${elapsedTime(nowMs - expiry)} ago · ${schedule}`;
      reason = "The owner's published report expiry has passed. Expiry alone is not a run failure.";
    } else if (scheduler?.enabled === true) {
      reason = "Owner shared scheduler enabled: true.";
      if (profile?.enabled === true && report?.status === "ACCEPTED" && latest?.status === "CURRENT_REPORT" && received !== null && expiry !== null && Number.isFinite(nowMs) && nowMs >= received) {
        state = `Current until ${clock(expiry, nowMs)}`;
      }
      if (scheduler.task_id === role.taskId && scheduler.last_status) reason += ` Last scheduler status: ${scheduler.last_status}.`;
    }
    // A report that is not from a read that worked now (a failed request, a failed source, a retained earlier report) is
    // historical on every path, whatever state line it ends up under.
    const fromEarlierRead = kept !== null || availability.state !== "enabled" || !!failure;
    const refused = refusal !== null && !state.startsWith("Current until") && !failure && !malformedReport && profile?.enabled !== false;
    return {
      ...role, name: agent?.name || role.name, state, reason: refused ? `${reason} ${refusal}` : reason, attemptNote: refused ? refusal : null,
      silent: refused ? silentBecauseRefused(read, nowMs, role.taskId) : null,
      retained: kept && state.startsWith("Last good report") ? kept : null,
      reportTime: received === null ? null : new Date(received).toISOString(),
      reportAge: reportAge(received, nowMs),
      reportStatus: typeof report?.status === "string" ? report.status : "not published",
      reportState: latest?.status === "CURRENT_REPORT" && fromEarlierRead ? "was CURRENT_REPORT when last read" : expired && latest?.status === "CURRENT_REPORT" ? "was CURRENT_REPORT" : typeof latest?.status === "string" ? latest.status : "not published",
      expiry: expiry === null ? "expiry not published" : !Number.isFinite(nowMs) ? "expiry unavailable (clock mismatch)" : nowMs >= expiry ? "expired" : "not expired",
      expiryTime: expiry === null ? null : new Date(expiry).toISOString(),
      expiryRelative: expiry === null ? "expiry not published" : !Number.isFinite(nowMs) ? "relative time unavailable (clock mismatch)" : expired ? reportAge(expiry, nowMs) : `in ${elapsedTime(expiry - nowMs)}`,
      overdue: "overdue rule not published",
      schedule,
      conclusion: reportConclusion(latest),
    };
  });
}


/** A react-query result as far as the workspace read is concerned. */
export interface WorkspaceQuery extends WorkspaceRead {
  dataUpdatedAt?: number;
  errorUpdatedAt?: number;
}

/**
 * The read a page shows when its latest refresh failed. A failed refresh that still has an earlier good read keeps that
 * read on screen with `failure` saying when the refresh failed and when the good read was made; the page prints
 * "read failed at <time>" beside it. With no earlier good read the failed read is returned unchanged (the page then shows
 * the error, as before).
 */
export function retainLastGood(query: WorkspaceQuery): { read: WorkspaceRead; failure: { at: number | null; message: string; lastGoodAt: number | null } | null } {
  if (query.isError && query.data) {
    const failure = {
      at: publishedTimestamp(query.errorUpdatedAt) ? query.errorUpdatedAt : null,
      message: query.error?.message || "the workspace read failed",
      lastGoodAt: publishedTimestamp(query.dataUpdatedAt) ? query.dataUpdatedAt : null,
    };
    return { read: { data: query.data, retention: { failedAt: failure.at, message: failure.message } }, failure };
  }
  const retained = query.data?.retained;
  const entries = retained ? Object.entries(retained) : [];
  if (entries.length) {
    // The request worked but some reports could not be read: the page says so, naming the tasks.
    const failedAt = Math.max(...entries.map(([, entry]) => (publishedTimestamp(entry.failed_at_ms) ? entry.failed_at_ms : 0)));
    const goods = entries.map(([, entry]) => entry.last_good_read_ms).filter(publishedTimestamp);
    return { read: query, failure: {
      at: failedAt > 0 ? failedAt : null,
      message: entries.map(([task, entry]) => `${task}: ${entry.error}`).join(", "),
      lastGoodAt: goods.length ? Math.min(...goods) : null,
    } };
  }
  return { read: query, failure: null };
}

/** "Read failed at 12:20:01 UTC (message) · showing the last good read from 12:19:31 UTC". */
export function readFailedText(failure: NonNullable<ReturnType<typeof retainLastGood>["failure"]>, nowMs = Date.now()): string {
  const at = failure.at === null ? "an unknown time" : clock(failure.at, nowMs);
  const good = failure.lastGoodAt === null ? "an unknown time" : clock(failure.lastGoodAt, nowMs);
  return `Read failed at ${at} (${failure.message}) · showing the last good read from ${good}, not the current state.`;
}

/**
 * What replaces "Ready" for an agent while the advisor's scheduler is refusing: its role's `silent` line, or for an agent
 * that has no scheduled role the same gate on the shared scheduler. Null when the agent is not silent because of a refusal.
 */
export function agentSilence(read: WorkspaceRead, taskId: string | null | undefined, nowMs = Date.now()): string | null {
  const line = scheduledAgentLines(read, nowMs).find(row => row.taskId === taskId);
  if (line) return line.silent;
  const scheduler = read.isError ? undefined : read.data?.advisor?.scheduler;
  return advisorAvailability(read).state === "enabled" && scheduler?.enabled !== false ? silentBecauseRefused(read, nowMs, taskId) : null;
}
