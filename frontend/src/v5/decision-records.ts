/**
 * The decision-record stream: separate owner records on one inspection surface, never a manufactured chain. Each record
 * keeps its own clock and clock basis; ordering is (owner event clock, stable id) descending within the returned scope,
 * and records without an owner clock go to a separate "order not established" group. No record is keyed by pair, index
 * or time, and nothing joins by nearby timestamp. Only an executor id links an order to its own result.
 */
import { divergenceForExecutor, firstDivergence, fillTier, gapLabel, type StageKey, type StageRow } from "./evidence-model.ts";
import { helmBidEvidence, helmCloseWords, type HelmSubmittedBasis } from "./helm-decisions.ts";
import { reportPresentation } from "./agent-decisions-model.mjs";
import type { V5TaskReport } from "./contracts";

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const ms = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
const secToMs = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8_640_000_000_000 ? Math.round(value * 1000) : null;

let serial = 0;
/** A record built outside `buildRecords` has no stream position: a process-wide serial keeps its key distinct from every other such record. */
const nextSerial = () => { serial += 1; return -serial; };

/** A short stable fingerprint of a record's own content, for records the owner gave no id. */
function fingerprint(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(36);
}

export type Lane = "V5" | "Helm";
export type Family = "order" | "control" | "refusal" | "report";

export interface DecisionRecord {
  key: string;
  lane: Lane;
  family: Family;
  /** Stable owner id (executor id, command id, request id) or null; never a made-up decision id. */
  id: string | null;
  clockMs: number | null;
  clockBasis: string;
  /** For an advisor report, which published clock `clockMs` is: when it was requested or when it completed. */
  clockKind: "requested" | "completed" | null;
  /** Every clock an advisor report published, each on its own: requested, completed, expires. Null for other records and for withheld times. */
  advisorClocks: { requestedAtMs: number | null; completedAtMs: number | null; expiresAtMs: number | null } | null;
  outcome: string;
  /** For an expired-bid order: what the owner published behind the "bid expired" wording; otherwise absent or null. */
  bidEvidence?: string | null;
  reason: string | null;
  asset: string | null;
  source: string;
  /** Run binding: no owner publishes a decision session, so this is always unbound. */
  run: null;
  amount: string | null;
  stages: StageRow[] | null;
  firstDivergence: string;
  fillTier: ReturnType<typeof fillTier> | null;
  /** Why an order has no execution-receipt tier (nothing filled, or the fill is not published); null when it has one or is not an order. */
  fillNote: string | null;
  /** Why an advisor report's values are withheld (the rule Report History applies); null when shown. */
  withheld: string | null;
  detail: Row;
}

const UNBOUND_RUN = gapLabel("U1");
export const RUN_UNBOUND_TEXT = UNBOUND_RUN;

/** A published, strictly positive filled quote amount; zero, absent or unreadable is not a fill. */
function filledQuote(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  const number = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number > 0 : null;
}

export function executorRecord(row: Row, executionMode: unknown = "paper", occurrence: number = nextSerial()): DecisionRecord {
  const id = str(row.id);
  const chain = divergenceForExecutor(row);
  const opened = secToMs(row.opened_at);
  const submitted = row.submitted === true ? true : row.submitted === false ? false : null;
  // An execution receipt exists only for an executor that actually filled; a bid that was never placed or filled nothing has none.
  const filled = submitted === false ? false : filledQuote(row.filled_quote);
  const tier = filled === true ? fillTier(executionMode) : null;
  return {
    key: id ? `helm:order:id:${id}` : `helm:order:syn:${fingerprint(row)}:${occurrence}`, lane: "Helm", family: "order", id,
    clockMs: opened, clockBasis: "executor opened (owner clock)", clockKind: null, advisorClocks: null,
    outcome: helmCloseWords(str(row.close_type), typeof row.active === "boolean" ? row.active : null, submitted),
    bidEvidence: helmBidEvidence({ close_type: str(row.close_type), submitted, submitted_basis: row.submitted_basis as HelmSubmittedBasis | null | undefined }),
    reason: str(row.stop_reason) ?? str(row.lifecycle), asset: str(row.pair),
    source: "Helm status file · executors", run: null, amount: row.amount == null ? null : String(row.amount),
    stages: chain.rows, firstDivergence: chain.text, fillTier: tier,
    fillNote: filled === true ? null : filled === false ? "No fill, so no execution receipt" : "Fill amount not published, so no execution receipt",
    withheld: null, detail: row,
  };
}

export function helmRefusalRecord(row: Row, index: number): DecisionRecord {
  const at = ms(row.at_ms);
  const chain = firstDivergence({ approval: { present: true, clockMs: at, reason: str(row.reason) } });
  return {
    key: `helm:refusal:${at ?? "no-clock"}:${str(row.action) ?? "action"}:${index}`, lane: "Helm", family: "refusal", id: null,
    clockMs: at, clockBasis: "control refusal (owner clock)", clockKind: null, advisorClocks: null, outcome: `${(str(row.action) ?? "control command").replaceAll("_", " ")} refused`,
    reason: str(row.reason), asset: null, source: "Helm status file · control_rejections", run: null, amount: null,
    stages: chain.rows, firstDivergence: chain.text, fillTier: null, fillNote: null, withheld: null, detail: row,
  };
}

export function v5ControlRecord(ack: { id: string; atMs: number | null; timeBasis: string | null; action: string; commandId: string; status: string; error: string | null; controllers: number | null }): DecisionRecord {
  const applied = ack.status === "applied";
  const chain = firstDivergence({
    signal: { present: false, reason: "Signal not observable behind the operator pause · U2" },
    approval: { present: true, clockMs: ack.atMs, reason: ack.error ?? ack.status, joinKey: ack.commandId },
  });
  return {
    key: `v5:control:${ack.id}`, lane: "V5", family: "control", id: ack.commandId,
    clockMs: ack.atMs, clockBasis: ack.timeBasis === "effective" ? "command effective (owner clock)" : ack.timeBasis === "observed" ? "owner observed a rejected command" : "no owner clock", clockKind: null, advisorClocks: null,
    outcome: `${ack.action.replaceAll("_", " ")} ${applied ? "applied" : ack.status === "rejected" ? "rejected, not applied" : ack.status}`,
    reason: ack.error, asset: null, source: "V5 observation · risk acknowledgements", run: null, amount: null,
    stages: chain.rows, firstDivergence: chain.text, fillTier: null, fillNote: null, withheld: null, detail: ack as unknown as Row,
  };
}

const WITHHELD_WORDS = { future: "Future report withheld", expired: "Expired report · values withheld", withheld: "Report values withheld" } as const;

/**
 * An advisor report as one record. What may be shown is decided by the rule Report History uses (`reportPresentation`):
 * a future, expired or time-invalid report shows its withholding, never its advice, status or clock where Report History
 * hides them. `occurrence` separates identical reports that carry no request id.
 */
export function reportRecord(report: Row, now: number, occurrence: number = nextSerial()): DecisionRecord | null {
  const record = isRow(report.record) ? report.record : null;
  const result = record && isRow(record.result) ? record.result : null;
  const requestId = str(record?.request_id);
  // Without a usable dashboard clock the withholding rule cannot be applied, so nothing of the report is shown.
  const presentation = Number.isFinite(now) ? reportPresentation(report as unknown as V5TaskReport, now) : "withheld";
  const withheld = presentation === "historical" ? null : presentation;
  const completed = ms(result?.received_at_ms);
  const requested = ms(result?.requested_at_ms);
  const clockHidden = withheld === "future" || withheld === "withheld";
  const clockKind = clockHidden ? null : completed ? "completed" : requested ? "requested" : null;
  const clock = clockKind === "completed" ? completed : clockKind === "requested" ? requested : null;
  const advice = result && isRow(result.advice) ? result.advice : null;
  const status = str(result?.status);
  const chain = firstDivergence({ advisor: { present: true, clockMs: clock, reason: withheld ? "values withheld" : status } });
  const task = str(report.task_id);
  const outcome = withheld
    ? (withheld === "withheld" && !result ? `${str(report.status) ?? "status not published"} · result not published` : WITHHELD_WORDS[withheld])
    : `${status ?? "status not published"} · ${str(advice?.assessment) ?? "assessment not published"}`;
  return {
    key: requestId ? `v5:report:id:${requestId}` : `v5:report:syn:${encodeURIComponent(task ?? "task")}:${fingerprint(report)}:${occurrence}`, lane: "V5", family: "report", id: requestId,
    clockMs: clock, clockKind,
    advisorClocks: clockHidden ? null : { requestedAtMs: requested, completedAtMs: completed, expiresAtMs: ms(result?.expires_at_ms) },
    clockBasis: clockKind === "completed" ? "advisor completed" : clockKind === "requested" ? "advisor requested (completion not published)" : clockHidden ? "advisor time withheld" : "no advisor clock",
    outcome, reason: task, asset: null, source: "Advisor history (bounded, reports only)", run: null, amount: null,
    stages: chain.rows, firstDivergence: "Cannot attribute: report has snapshot scope, no decision link · U1", fillTier: null, fillNote: null,
    withheld, detail: withheld ? { task_id: task, withheld } : report,
  };
}

/** One record per key: the same request read twice (for instance under two task histories) is one record; distinct records never share a key. */
export function uniqueByKey(records: readonly DecisionRecord[]): DecisionRecord[] {
  const seen = new Set<string>();
  return records.filter(record => !seen.has(record.key) && (seen.add(record.key), true));
}

/** Counts how often a content fingerprint has been seen, so identical records without an id still get distinct stable keys. */
function occurrences(): (value: unknown) => number {
  const seen = new Map<string, number>();
  return value => { const key = fingerprint(value); const count = seen.get(key) ?? 0; seen.set(key, count + 1); return count; };
}

export interface RecordSources {
  helmRows: readonly Row[];
  refusals: readonly Row[];
  acknowledgements: readonly Parameters<typeof v5ControlRecord>[0][];
  reports: readonly Row[];
  /** The dashboard's clock: Report History's withholding rules are time-dependent. */
  now: number;
  executionMode?: unknown;
}

/** Every record of the stream. V5 orders and fills are not a source here: no read of them is made on this page. */
export function buildRecords(sources: RecordSources): DecisionRecord[] {
  const nthExecutor = occurrences();
  const nthReport = occurrences();
  return uniqueByKey([
    ...sources.helmRows.map(row => executorRecord(row, sources.executionMode ?? "paper", nthExecutor(row))),
    ...sources.refusals.map((row, index) => helmRefusalRecord(row, index)),
    ...sources.acknowledgements.map(row => v5ControlRecord(row)),
    ...sources.reports.map(report => reportRecord(report, sources.now, nthReport(report))).filter((record): record is DecisionRecord => record !== null),
  ]);
}

/** (clock, id) descending; the id breaks ties so equal clocks keep one stable order across reloads. */
export function orderRecords(records: readonly DecisionRecord[]): { ordered: DecisionRecord[]; notEstablished: DecisionRecord[] } {
  const clocked = records.filter(record => record.clockMs !== null);
  const ordered = [...clocked].sort((a, b) => (b.clockMs as number) - (a.clockMs as number) || (b.id ?? "").localeCompare(a.id ?? "") || b.key.localeCompare(a.key));
  return { ordered, notEstablished: records.filter(record => record.clockMs === null) };
}

export interface Filters { lane: "all" | Lane; family: "all" | Family; asset: string; query: string }
export const NO_FILTERS: Filters = { lane: "all", family: "all", asset: "all", query: "" };

export function filterRecords(records: readonly DecisionRecord[], filters: Filters): DecisionRecord[] {
  const needle = filters.query.trim().toLowerCase();
  return records.filter(record =>
    (filters.lane === "all" || record.lane === filters.lane)
    && (filters.family === "all" || record.family === filters.family)
    && (filters.asset === "all" || record.asset === filters.asset)
    && (!needle || [record.outcome, record.reason, record.id, record.asset].some(value => value?.toLowerCase().includes(needle))));
}

export interface Coverage { returned: number; published: number | null; complete: boolean | null; matching: number; text: string; exportText: string }

/** Coverage above the rows: what was returned of what the owner published, and what the filter matches in that returned scope only. */
export function coverage(input: { returned: number; published: number | null; complete: boolean | null; matching: number }): Coverage {
  const { returned, published, complete, matching } = input;
  const outside = published !== null && published > returned ? ` · ${published - returned} outside this read` : "";
  const head = published === null ? `Returned ${returned} / published total unknown` : `Returned ${returned} / published ${published}`;
  const text = complete === false ? `At least ${returned} readable · published total unknown${outside}` : `${head}${outside}`;
  return {
    returned, published, complete, matching, text,
    exportText: `${matching} match filters · local page · CSV: ${matching} matching returned rows`,
  };
}

export const FULL_WINDOW_UNAVAILABLE = "Full window unavailable · no owner cursor for this view";

/** A stage's display words; "Unlinked" is never a green state. */
export function stageWords(row: StageRow): string {
  if (row.noPath) return "No path in this lane";
  if (!row.present && row.reason) return row.reason;
  if (!row.present && row.join === "missing") return `Cannot attribute: no matched intent · ${row.joinGap ?? "U1"}`;
  if (!row.present) return row.reason ?? "Not published";
  return row.reason ?? "Published, reason not published";
}
export const STAGE_ORDER: StageKey[] = ["signal", "advisor", "approval", "order", "result"];

export const EXPORT_COLUMNS = ["lane", "family", "id", "clock_utc", "clock_basis", "outcome", "reason", "asset", "amount", "fill_tier", "first_divergence", "source", "run"] as const;

const csvCell = (value: unknown): string => {
  const text = value == null ? "" : String(value);
  const safe = /^[=+@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** The exact filtered returned rows with the scope they came from: lane, source, clock basis, tier, coverage and filters. Not a replay bundle. */
export function exportRecords(records: readonly DecisionRecord[], scope: { coverage: string; filters: Filters; cutoffMs: number | null }, format: "csv" | "json"): string {
  const rows = records.map(record => ({
    lane: record.lane, family: record.family, id: record.id, clock_utc: record.clockMs === null || !Number.isFinite(new Date(record.clockMs).getTime()) ? null : new Date(record.clockMs).toISOString(), clock_basis: record.clockBasis,
    outcome: record.outcome, reason: record.reason, asset: record.asset, amount: record.amount, fill_tier: record.fillTier?.tier ?? null,
    first_divergence: record.firstDivergence, source: record.source, run: "unbound (U1)",
  }));
  if (format === "json") return JSON.stringify({ scope: { ...scope, note: "Returned scope only; not a full window and not a replay bundle." }, columns: EXPORT_COLUMNS, rows });
  const head = [`# ${scope.coverage}`, `# filters ${JSON.stringify(scope.filters)} · read cutoff ${scope.cutoffMs === null || !Number.isFinite(new Date(scope.cutoffMs).getTime()) ? "unknown" : new Date(scope.cutoffMs).toISOString()}`];
  return [...head, EXPORT_COLUMNS.join(","), ...rows.map(row => EXPORT_COLUMNS.map(column => csvCell(row[column])).join(","))].join("\n");
}
