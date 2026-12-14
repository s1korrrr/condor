/**
 * Pure models for the V5/Helm evidence view. No React, no fetch, no clock reads: every function takes what the owner
 * published and returns what may be shown. The rule throughout: a field an owner does not publish becomes an explicit
 * gap cell naming what is missing, its owner and the gap id. It is never a zero, a blank or a "good" state, and a
 * nearby timestamp never joins two records.
 */
import { EVIDENCE_GAPS } from "./evidence-gaps.generated.ts";

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const epochMs = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
const epochSeconds = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8_640_000_000_000 ? value : null;
const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;

// ---------------------------------------------------------------------------------------------------------------------
// Gaps

export function gapLabel(id: string): string {
  const gap = EVIDENCE_GAPS[id];
  if (!gap) throw new Error(`gap ${id} is not in the registry`);
  return `${gap.text} (${gap.owner}, ${gap.id})`;
}

export type Cell = { kind: "value"; text: string; title?: string } | { kind: "gap"; id: string; label: string };

export const gapCell = (id: string): Cell => ({ kind: "gap", id, label: gapLabel(id) });
export const valueCell = (value: string, title?: string): Cell => ({ kind: "value", text: value, ...(title ? { title } : {}) });

/** A published value as a cell; null, undefined, empty text and non-finite numbers are the gap, never a blank or a zero. */
export function publishedOrGap(value: unknown, id: string, format: (value: unknown) => string = String): Cell {
  if (value === null || value === undefined || value === "" || (typeof value === "number" && !Number.isFinite(value))) return gapCell(id);
  return valueCell(format(value));
}

export const gapIds = (): string[] => Object.keys(EVIDENCE_GAPS);

// ---------------------------------------------------------------------------------------------------------------------
// Fill-evidence tier (mirror of condor/v5/evidence.py fill_tier)

export const FILL_TIERS = {
  candle_only: "candle-only",
  quote_depth_replay: "quote/depth replay",
  native_paper_receipt: "native paper-engine receipt",
  venue_confirmed: "venue-confirmed fill",
} as const;
export type FillTierKey = keyof typeof FILL_TIERS;
export const NATIVE_PAPER_SEMANTICS = "native_paper_simulation_event";
export const NO_VENUE_FILL = "No venue-confirmed fill exists in either lane: every fill is a paper-engine receipt.";

/** The tier of a fill, from the source that published it; unknown sources get gap U19 and never a default tier. */
export function fillTier(executionMode: unknown, timestampSemantics?: unknown): { tier: FillTierKey | null; label: string; gap: string | null } {
  if (executionMode === "paper" && (timestampSemantics === undefined || timestampSemantics === null || timestampSemantics === NATIVE_PAPER_SEMANTICS)) {
    return { tier: "native_paper_receipt", label: FILL_TIERS.native_paper_receipt, gap: null };
  }
  return { tier: null, label: gapLabel("U19"), gap: "U19" };
}

// ---------------------------------------------------------------------------------------------------------------------
// Four separate badges per lane

export type BadgeState = "ok" | "attention" | "unknown";
export interface Badge { key: "process" | "readiness" | "paper" | "authority"; title: string; state: BadgeState; text: string; reasons: string[] }
export const BADGE_KEYS = ["process", "readiness", "paper", "authority"] as const;

export interface LaneInput {
  lane: "V5" | "Helm";
  /** Owner process state: fresh/stale/unavailable status file, or null when no read exists. */
  ownerState: "FRESH" | "STALE" | "UNAVAILABLE" | "UNBOUND" | null;
  ownerReason?: string | null;
  statusAgeS?: number | null;
  ready: boolean | null;
  readinessReasons: readonly string[] | null;
  /** Incomplete or retained inputs make readiness incomplete whatever the owner flag says. */
  incomplete?: readonly string[];
  executionEnabled: boolean | null;
  mode: string | null;
  authorityNotes?: readonly string[];
  /** Why the latest refresh failed, when it did: the owner values below are then the last published ones, retained and not current. */
  retained?: string | null;
}

/**
 * The four badges, never one composite. Running is not ready, ready is not profitable, and a checked-in capability is not
 * authority. Paper verification and economic evidence is always "not established" here: no owner publishes an acceptance
 * record (U22) and no money series or fee/slippage basis qualifies it, so the badge says so rather than inferring it.
 */
export function laneBadges(input: LaneInput): Badge[] {
  const process: Badge = (() => {
    const { ownerState } = input;
    if (input.retained != null) return { key: "process", title: "Process / uptime", state: "attention", text: "Retained, not current: the latest status refresh failed", reasons: [input.retained] } as Badge;
    if (ownerState === "FRESH") return { key: "process", title: "Process / uptime", state: "ok", text: `Owner status fresh${input.statusAgeS != null ? ` (${Math.floor(input.statusAgeS)} s old)` : ""}`, reasons: [] } as Badge;
    if (ownerState === "STALE") return { key: "process", title: "Process / uptime", state: "attention", text: "Owner status stale: not a live heartbeat", reasons: [input.ownerReason ?? "status stale"] } as Badge;
    if (ownerState === "UNAVAILABLE") return { key: "process", title: "Process / uptime", state: "attention", text: "Owner status unavailable", reasons: [input.ownerReason ?? "status unreadable"] } as Badge;
    if (ownerState === "UNBOUND") return { key: "process", title: "Process / uptime", state: "unknown", text: "Owner status not bound to this dashboard", reasons: [input.ownerReason ?? "unbound"] } as Badge;
    return { key: "process", title: "Process / uptime", state: "unknown", text: "Not read", reasons: [] } as Badge;
  })();
  const incomplete = [...(input.incomplete ?? [])];
  if (input.retained != null) incomplete.push(`status refresh failed (${input.retained}): readiness is as last published, retained and not current`);
  const readiness: Badge = (() => {
    const base = { key: "readiness", title: "Data & execution readiness" } as const;
    if (input.ready === null) return { ...base, state: "unknown", text: "Readiness not published", reasons: incomplete } as Badge;
    // A ready flag from an owner status that is no longer fresh is a retained value, never a current positive.
    if (input.ready === true && input.ownerState && input.ownerState !== "FRESH") incomplete.push(`owner status is ${String(input.ownerState).toLowerCase()}: readiness is as last published`);
    const reasons = [...(input.readinessReasons ?? []), ...incomplete];
    if (input.ready === true && incomplete.length === 0) return { ...base, state: "ok", text: "Owner reports ready", reasons } as Badge;
    if (input.ready === true) return { ...base, state: "attention", text: "Owner reports ready, but inputs are incomplete or retained", reasons } as Badge;
    return { ...base, state: "attention", text: "Not ready", reasons } as Badge;
  })();
  const paper: Badge = {
    key: "paper", title: "Paper verification & economic evidence", state: "unknown",
    text: "Not established: paper verification and economic evidence are separate from readiness",
    reasons: [gapLabel("U22"), ...(input.lane === "Helm" ? [gapLabel("U11")] : []), gapLabel("U21")],
  };
  const authority: Badge = (() => {
    const base = { key: "authority", title: "Authority" } as const;
    const notes = [...(input.authorityNotes ?? [])];
    if (input.mode === null || input.executionEnabled === null) return { ...base, state: "unknown", text: "Authority not read", reasons: notes } as Badge;
    return { ...base, state: input.executionEnabled ? "attention" : "ok", text: `${input.mode}${input.executionEnabled ? " · execution enabled" : " · execution disabled"}`, reasons: notes } as Badge;
  })();
  return [process, readiness, paper, authority];
}

// ---------------------------------------------------------------------------------------------------------------------
// Clocks, each published clock separately

export interface ClockInput {
  /** Native decision time (ms). No owner publishes it for V5; Helm has symbols.<pair>.last_decision.at (seconds → pass ms). */
  decisionAtMs?: number | null;
  sourceAtMs?: number | null;
  observedAtMs?: number | null;
  /** The dashboard's own read of the owner, never a substitute for decision time. */
  readAtMs?: number | null;
  markAtMs?: number | null;
  advisor?: { requestedAtMs?: number | null; completedAtMs?: number | null; expiresAtMs?: number | null } | null;
}
export interface ClockRow { key: string; label: string; ms: number | null; cell: Cell }

const clockCell = (ms: number | null, id: string, format: (ms: number) => string): Cell => ms === null ? gapCell(id) : valueCell(format(ms), String(ms));

export function clockRows(input: ClockInput, format: (ms: number) => string = ms => Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z" : "time not a valid instant"): ClockRow[] {
  const take = (value: unknown) => epochMs(value);
  const rows: [string, string, number | null, string][] = [
    ["decision", "Decision time", take(input.decisionAtMs), "U18"],
    ["source", "Source time", take(input.sourceAtMs), "U3"],
    ["observed", "Owner observed time", take(input.observedAtMs), "U3"],
    ["read", "Dashboard read time", take(input.readAtMs), "U3"],
    ["mark", "Mark time", take(input.markAtMs), "U11"],
    ["advisor_requested", "Advisor requested", take(input.advisor?.requestedAtMs), "U8"],
    ["advisor_completed", "Advisor completed", take(input.advisor?.completedAtMs), "U8"],
    ["advisor_expires", "Advisor expires", take(input.advisor?.expiresAtMs), "U8"],
  ];
  return rows.map(([key, label, ms, id]) => ({
    key, label, ms,
    // Read time is the dashboard's own clock: if it is absent the dashboard has not read, which is not an owner gap.
    cell: key === "read" && ms === null ? valueCell("not read yet") : clockCell(ms, id, format),
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Retained, not current

export interface RetainedInput { currentReadFailed: boolean; lastGoodAtMs: number | null; failedAtMs: number | null; reason: string | null }
export interface RetainedState { retained: boolean; label: string; lastGoodAtMs: number | null; failedAtMs: number | null; reason: string | null; dependent: "current" | "stale" }

/** A failed current read may still show the last good record, but it is labelled and everything that depends on it goes stale. */
export function retainedState(input: RetainedInput): RetainedState {
  if (!input.currentReadFailed) return { retained: false, label: "current", lastGoodAtMs: input.lastGoodAtMs, failedAtMs: null, reason: null, dependent: "current" };
  return {
    retained: true, label: "retained, not current", lastGoodAtMs: epochMs(input.lastGoodAtMs), failedAtMs: epochMs(input.failedAtMs),
    reason: input.reason ?? "read failed; no reason published", dependent: "stale",
  };
}

/** A total or readiness that depends on a retained or partial input: null and "incomplete", never the last number as if current. */
export function dependentTotal<T>(value: T | null, state: Pick<RetainedState, "retained">, partial = false): { value: T | null; text: string | null } {
  if (state.retained || partial) return { value: null, text: state.retained ? "stale: depends on a retained read" : "incomplete: a part is missing" };
  return { value, text: null };
}

// ---------------------------------------------------------------------------------------------------------------------
// Returned N / owner published M

export function returnedOfPublished(returned: number, published: number | null, complete: boolean | null): string {
  const owner = published === null || !Number.isSafeInteger(published) ? "owner published unknown" : `owner published ${published}`;
  const coverage = complete === true && published !== null ? "" : " / coverage unknown";
  return `returned ${returned} / ${owner}${coverage}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// First divergence (benchmark section 2)

export const STAGES = [
  { key: "signal", label: "Signal eligibility" },
  { key: "advisor", label: "Advisor available or silent" },
  { key: "approval", label: "Controller approved or held" },
  { key: "order", label: "Order placed or not" },
  { key: "result", label: "Filled, expired or unknown" },
] as const;
export type StageKey = (typeof STAGES)[number]["key"];

export interface StageInput {
  /** Whether the owner published anything for this stage. */
  present: boolean;
  clockMs?: number | null;
  amount?: string | null;
  reason?: string | null;
  link?: string | null;
  /** The published key that joins this stage to the previous one (same value on both): never a time. */
  joinKey?: string | null;
  /** Stage does not exist in this lane (Helm has no advisor path). */
  noPath?: boolean;
}
export interface StageRow {
  key: StageKey; label: string; present: boolean; noPath: boolean; clockMs: number | null; amount: string | null; reason: string | null; link: string | null;
  join: "start" | "joined" | "missing"; joinGap: string | null; attributable: boolean;
}
const JOIN_GAP: Record<StageKey, string> = { signal: "U1", advisor: "U1", approval: "U1", order: "U1", result: "U1" };

/**
 * Walk the stages in order. A stage joins its predecessor only when both carry the same published join key; there is
 * never a join by nearby timestamp. The first stage whose join is missing is where the chain cannot be attributed.
 */
export function firstDivergence(stages: Partial<Record<StageKey, StageInput>>): { rows: StageRow[]; firstUnattributable: StageKey | null; text: string } {
  const rows: StageRow[] = [];
  let firstUnattributable: StageKey | null = null;
  let previous: StageInput | undefined;
  for (const [index, meta] of STAGES.entries()) {
    const input = stages[meta.key] ?? { present: false };
    const join: StageRow["join"] = index === 0 ? "start"
      : input.joinKey && previous?.joinKey && input.joinKey === previous.joinKey ? "joined" : "missing";
    const attributable = join !== "missing";
    if (!attributable && firstUnattributable === null && !input.noPath) firstUnattributable = meta.key;
    rows.push({
      key: meta.key, label: meta.label, present: input.present, noPath: input.noPath === true,
      clockMs: epochMs(input.clockMs), amount: input.amount ?? null, reason: input.reason ?? null, link: input.link ?? null,
      join, joinGap: join === "missing" ? (meta.key === "advisor" && input.noPath ? "U14" : JOIN_GAP[meta.key]) : null, attributable,
    });
    // A stage that does not exist in the lane breaks the chain on its own; the next join is judged against the gap.
    previous = input.noPath ? { present: false } : input;
  }
  const hit = rows.find(row => row.key === firstUnattributable);
  return { rows, firstUnattributable, text: hit ? `cannot attribute: ${hit.joinGap}` : "chain joined by published ids" };
}

/** An executor row: order → result joins by executor_id; nothing earlier joins (no decision ID is published). */
export function divergenceForExecutor(row: Row): ReturnType<typeof firstDivergence> {
  const id = text(row.id);
  const submitted = epochSeconds(row.submission_at);
  const closed = epochSeconds(row.closed_at);
  return firstDivergence({
    signal: { present: false },
    advisor: { present: false },
    approval: { present: false },
    order: { present: submitted !== null || row.submitted === true, clockMs: submitted === null ? null : Math.round(submitted * 1000), amount: text(row.amount), reason: text(row.lifecycle), link: id, joinKey: id },
    result: {
      present: row.close_type != null || closed !== null, clockMs: closed === null ? null : Math.round(closed * 1000),
      amount: text(row.filled_quote), reason: text(row.close_type) ?? text(row.stop_reason), link: id, joinKey: id,
    },
  });
}

/** A Helm symbol: signal and hold are published; there is no advisor path and no id ties them to an order. */
export function divergenceForSymbol(symbol: Row): ReturnType<typeof firstDivergence> {
  const signal = isRow(symbol.signal) ? symbol.signal : null;
  const decision = signal && isRow(signal.decision) ? signal.decision : null;
  const last = isRow(symbol.last_decision) ? symbol.last_decision : null;
  const at = epochSeconds(signal?.at);
  return firstDivergence({
    signal: { present: signal !== null, clockMs: at === null ? null : Math.round(at * 1000), reason: decision ? `${decision.enter === true ? "enter" : decision.enter === false ? "no entry" : "decision not published"}${text(decision.reason) ? `: ${text(decision.reason)}` : ""}` : null },
    advisor: { present: false, noPath: true },
    approval: { present: last !== null || text(symbol.status) !== null, reason: text(last?.reason) ?? text(symbol.status), clockMs: (() => { const t = epochSeconds(last?.at); return t === null ? null : Math.round(t * 1000); })() },
    order: { present: false },
    result: { present: false },
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Advisors: configured vs installed vs observed

/** deploy/rsibot-stack/v5/advisor.tasks.authorized.json as checked in (rsibot origin/main at D0): two tasks. */
export const CHECKED_IN_TASKS = ["market_context", "source_quality"] as const;
export const ADVISOR_TASKS = ["market_context", "source_quality", "decision_review"] as const;
const TASK_NAMES: Record<string, string> = { market_context: "Market analyst", source_quality: "Source auditor", decision_review: "Decision reviewer" };
const NOT_ACCEPTED = new Set(["REJECTED", "NOT_SENT", "UNKNOWN_CHARGE", "CANCELLED_UNKNOWN_CHARGE"]);

export interface AdvisorRoleRow {
  task: string; name: string;
  configured: boolean; installed: Cell; installedEnabled: boolean | null; requestedModel: Cell;
  observedModel: Cell; lastAttemptMs: number | null; lastAcceptedMs: number | null;
  counts: { read: number; accepted: number; late: number; notAccepted: number };
  abstentions: Cell; suppressed: Cell; conflicting: Cell;
  silence: Cell; attemptAttribution: "this_task" | "other_task" | "not_published";
}

/** Per role: configured (checked-in profile) vs installed (owner task profile) vs observed (latest result), with denominators. */
export function advisorMatrix(workspace: Row | null | undefined, history: Record<string, readonly Row[]>): AdvisorRoleRow[] {
  const advisor = workspace && isRow(workspace.advisor) ? workspace.advisor : null;
  const profiles = advisor && Array.isArray(advisor.task_profiles) ? advisor.task_profiles.filter(isRow) : null;
  const scheduler = advisor && isRow(advisor.scheduler) ? advisor.scheduler : null;
  return ADVISOR_TASKS.map(task => {
    const profile = profiles?.find(item => item.task_id === task) ?? null;
    const records = history[task] ?? [];
    const results = records.map(report => isRow(report.record) && isRow(report.record.result) ? report.record.result : null);
    const accepted = results.filter(result => result?.status === "ACCEPTED");
    const times = (rows: (Row | null)[]) => rows.map(result => epochMs(result?.received_at_ms) ?? epochMs(result?.requested_at_ms)).filter((value): value is number => value !== null);
    const newest = (rows: (Row | null)[]) => times(rows).reduce<number | null>((best, value) => best === null || value > best ? value : best, null);
    const latest = results.find(result => result?.model) ?? null;
    const lastTask = text(scheduler?.last_task_id);
    const startedTask = text(scheduler?.task_id);
    const attempt = epochMs(scheduler?.last_attempt_ms);
    const attribution: AdvisorRoleRow["attemptAttribution"] = lastTask !== null ? (lastTask === task ? "this_task" : "other_task") : "not_published";
    const reason = text(scheduler?.last_reason);
    const silence: Cell = attribution === "this_task" && reason ? valueCell(reason)
      : attribution === "other_task" ? valueCell(`latest scheduler result belongs to ${TASK_NAMES[lastTask ?? ""] ?? lastTask}`)
      : reason ? valueCell(`${reason} (scheduler-wide; ${startedTask === task ? "this task started the latest attempt" : "not attributable to this role"}: ${gapLabel("U7")})`)
      : gapCell("U7");
    return {
      task, name: TASK_NAMES[task],
      configured: (CHECKED_IN_TASKS as readonly string[]).includes(task),
      installed: profile ? valueCell(profile.enabled === true ? "installed, enabled" : profile.enabled === false ? "installed, disabled" : "installed, enablement not published") : profiles === null ? gapCell("U7") : valueCell("not installed"),
      installedEnabled: profile && typeof profile.enabled === "boolean" ? profile.enabled : null,
      requestedModel: publishedOrGap(profile?.model, "U8"),
      observedModel: publishedOrGap(latest?.model, "U8"),
      lastAttemptMs: attribution === "this_task" ? attempt : null,
      lastAcceptedMs: newest(accepted),
      counts: {
        read: records.length, accepted: accepted.length,
        late: results.filter(result => result?.status === "LATE_OR_CLOCK_INVALID").length,
        notAccepted: results.filter(result => typeof result?.status === "string" && NOT_ACCEPTED.has(result.status)).length,
      },
      abstentions: gapCell("U8"), suppressed: gapCell("U9"), conflicting: gapCell("U9"),
      silence, attemptAttribution: attribution,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Recorded-decision replay (read-only; never calls a model)

export interface ReplayView {
  selected: { task: string; requestId: string | null };
  recorded: { status: Cell; assessment: Cell; summary: Cell; reasonCodes: Cell; model: Cell };
  ids: { requestId: Cell; snapshotId: Cell; taskId: Cell; promptHash: Cell };
  clocks: ClockRow[];
  missing: Cell[];
  journalReplayable: false;
  replayGap: Cell;
}

/** What the advisor journal recorded for one report, and what the record lacks. */
export function replayView(report: Row, format?: (ms: number) => string): ReplayView {
  const record = isRow(report.record) ? report.record : null;
  const result = record && isRow(record.result) ? record.result : null;
  const advice = result && isRow(result.advice) ? result.advice : null;
  const codes = advice && Array.isArray(advice.reason_codes) ? advice.reason_codes.filter(code => typeof code === "string") : null;
  return {
    selected: { task: text(report.task_id) ?? "unknown", requestId: text(record?.request_id) },
    recorded: {
      status: publishedOrGap(result?.status, "U8"), assessment: publishedOrGap(advice?.assessment, "U8"),
      summary: publishedOrGap(advice?.summary ?? result?.reason, "U8"),
      reasonCodes: codes && codes.length ? valueCell(codes.join(", ")) : gapCell("U8"),
      model: publishedOrGap(result?.model, "U8"),
    },
    ids: {
      requestId: publishedOrGap(record?.request_id, "U20"), snapshotId: publishedOrGap(record?.snapshot_id, "U20"),
      taskId: publishedOrGap(report.task_id, "U20"), promptHash: gapCell("U20"),
    },
    clocks: clockRows({
      decisionAtMs: null, sourceAtMs: epochMs(result?.input_available_at_ms), observedAtMs: epochMs(result?.input_cutoff_ms),
      advisor: { requestedAtMs: epochMs(result?.requested_at_ms), completedAtMs: epochMs(result?.received_at_ms), expiresAtMs: epochMs(result?.expires_at_ms) },
    }, format),
    missing: [gapCell("U1"), gapCell("U18"), gapCell("U8"), gapCell("U9"), gapCell("U5")],
    journalReplayable: false,
    replayGap: gapCell("U20"),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Helm extras and V5 observation extras

const dec = (value: unknown): string | null => typeof value === "string" || typeof value === "number" ? String(value) : null;

/** Per-pair book freshness: a malformed (negative) age is flagged, never shown as a value. */
export function bookRows(pairs: readonly Row[] | null | undefined): { pair: string; age: Cell }[] | null {
  if (!Array.isArray(pairs)) return null;
  return pairs.map(row => ({
    pair: text(row.pair) ?? "unknown pair",
    age: row.age_malformed === true ? gapCell("U16") : typeof row.book_age_seconds === "number" ? valueCell(`${row.book_age_seconds.toFixed(2)} s`) : gapCell("U14"),
  }));
}

/** Helm positions: a mark Helm itself calls unavailable is not a mark, even when it publishes a price. */
export function markRows(marks: readonly Row[] | null | undefined): { pair: string; availability: string; price: Cell; observed: Cell }[] | null {
  if (!Array.isArray(marks)) return null;
  return marks.map(row => ({
    pair: text(row.pair) ?? "unknown pair",
    availability: text(row.availability) ?? "not published",
    price: row.contradiction === true ? valueCell("withheld: Helm flags this mark unavailable") : publishedOrGap(row.price, "U11"),
    observed: row.observed_at != null ? valueCell(String(row.observed_at)) : gapCell("U11"),
  }));
}

export interface V5Extras {
  observedAtMs: number | null;
  sections: { section: string; sourceAtMs: number | null; observedAtMs: number | null; completeness: string | null; staleReason: string | null }[];
  controllers: { id: string; dailyLossUse: Cell; drawdownUse: Cell; hardAccountLossCeiling: Cell; missingMarkPolicy: Cell; limits: Cell }[];
  markAtMs: number | null;
  marksIncomplete: boolean;
  recovery: { restored: Cell; startupReconciliation: Cell };
  fillTier: ReturnType<typeof fillTier>;
}

const flagCell = (value: unknown, yes: string, no: string, id: string): Cell => value === true ? valueCell(yes) : value === false ? valueCell(no) : gapCell(id);

/** The V5 observation reads (status, wallet, positions, executors, risk) as evidence cells. Absent sections are gaps, not zeros. */
export function v5Extras(reads: readonly Row[] | null | undefined): V5Extras {
  const list = (reads ?? []).filter(isRow);
  const by = (section: string) => list.find(read => read.section === section);
  const sections = list.map(read => ({
    section: text(read.section) ?? "unknown", sourceAtMs: epochMs(read.source_at_ms), observedAtMs: epochMs(read.observed_at_ms),
    completeness: text(read.completeness), staleReason: text(read.stale_reason),
  }));
  const risk = by("risk");
  const controllers = risk && isRow(risk.data) && isRow(risk.data.controllers) ? risk.data.controllers : null;
  const rows = controllers ? Object.entries(controllers).filter(([, value]) => isRow(value)).map(([id, value]) => {
    const native = isRow((value as Row).native) ? (value as Row).native as Row : {};
    const limits = isRow((value as Row).limits) ? (value as Row).limits as Row : isRow((value as Row).configured_limits) ? (value as Row).configured_limits as Row : null;
    return {
      id,
      dailyLossUse: publishedOrGap(dec(native.daily_loss_use), "U10"), drawdownUse: publishedOrGap(dec(native.drawdown_use), "U10"),
      hardAccountLossCeiling: flagCell(native.hard_account_loss_ceiling, "an account-level loss ceiling exists", "no account-level loss ceiling (owner states so)", "U14"),
      missingMarkPolicy: publishedOrGap(text(native.missing_mark_policy), "U14"),
      limits: limits ? valueCell(Object.entries(limits).filter(([, v]) => dec(v) !== null).map(([k, v]) => `${k}=${dec(v)}`).join(", ") || "none published") : gapCell("U10"),
    };
  }) : [];
  const wallet = by("wallet");
  const assets = wallet && isRow(wallet.data) && Array.isArray(wallet.data.assets) ? wallet.data.assets.filter(isRow) : null;
  const marks = assets ? assets.map(asset => epochMs(asset.mark_at_ms)) : [];
  const status = by("status");
  const statusData = status && isRow(status.data) ? status.data : {};
  return {
    observedAtMs: epochMs(status?.observed_at_ms ?? status?.generated_at_ms), sections, controllers: rows,
    markAtMs: marks.some(value => value === null) || marks.length === 0 ? null : Math.min(...(marks as number[])),
    marksIncomplete: assets === null || marks.some(value => value === null),
    recovery: {
      restored: flagCell(statusData.restored ?? status?.restored, "restored", "not restored", "U13"),
      startupReconciliation: flagCell(statusData.startup_reconciliation_complete ?? status?.startup_reconciliation_complete, "complete", "incomplete", "U13"),
    },
    fillTier: fillTier(status?.execution_mode ?? "paper"),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Timeline keyboard stepping

/** The index to focus after a key on a list of `count` rows, or null when the key is not a stepping key. */
export function stepIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown" || key === "ArrowRight") return Math.min(count - 1, index + 1);
  if (key === "ArrowUp" || key === "ArrowLeft") return Math.max(0, index - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
