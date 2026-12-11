import { buyDecisionFromInfo } from "./last-decision.ts";
import { ownerCodeWords } from "./owner-codes.ts";
import { PAPER_SNAPSHOT_FRESH_MS, paperAge, paperTimestampIssue } from './snapshot-presentation.ts';
import { paperOpaqueClockNumber } from './paper-json.ts';
import { decimalPercentRatio, fixed, quantity, usdc } from './format.mjs';
import { receiptAmountFields, receiptDecimalParts } from './trades-model.mjs';

export interface ReportPermissionInput {
  agentReady: boolean;
  advisorEnabled: boolean;
  taskEnabled: boolean;
  modelAvailable: boolean;
  mode: string;
  executionEnabled: boolean;
  agentExecutionEnabled: boolean;
}

export async function paperBoundedRead<Result>(attempt: () => Promise<Result>, wait: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))): Promise<Result> {
  for (let index = 0; ; index++) {
    try { return await attempt(); }
    catch (error) {
      const status = error && typeof error === "object" && "status" in error ? error.status : null;
      if (index >= 1 || (status !== 409 && status !== 503)) throw error;
      if (status === 503) await wait(200);
    }
  }
}

export async function paperCoherentRead(statusPath: string, sections: { section: string; path: string; paginate?: boolean; maxPages?: number }[], read: (path: string, section: string, status?: import("./contracts").PaperRead) => Promise<import("./contracts").PaperRead>, wait?: (milliseconds: number) => Promise<void>, progress: (reads: import("./contracts").PaperRead[]) => void = () => {}) {
  return paperBoundedRead(async () => {
    progress([]);
    try {
      const status = await read(statusPath, "status");
      if (!status.snapshot_id) throw new Error("Owner snapshot is unavailable. No sections or totals are inferred.");
      const reads: import("./contracts").PaperRead[] = [retainValidatedSection(status)];
      progress([...reads]);
      let nextIndex = 0;
      let failure: { error: unknown } | undefined;
      async function worker() {
        while (!failure && nextIndex < sections.length) {
          const index = nextIndex++;
          const section = sections[index];
          const path = section.path + `${section.path.includes("?") ? "&" : "?"}snapshot_id=${encodeURIComponent(status.snapshot_id!)}`;
          try {
            const value = section.paginate ? await paperObservationPages(path, page => read(page, section.section, status), section.maxPages) : await read(path, section.section, status);
            if (!paperSnapshotsAgree([status, value]) || value.bot_id !== status.bot_id) throw new Error("Mixed owner snapshots were refused. Refresh; totals are not combined.");
            reads[index + 1] = retainValidatedSection(value);
            progress(reads.filter(Boolean));
          } catch (error) {
            if (!failure) failure = { error };
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, sections.length) }, () => worker()));
      if (failure) throw failure.error;
      return reads;
    } catch (error) {
      throw error;
    }
  }, wait);
}

export function paperWorkspaceReads(page: "capital" | "operations" | "tradepad", campaignId?: string) {
  if (page === "capital") return { presentation: "paper" as const, paperReadUrl: "/api/v1/servers/rsibot-v5/account-balances", paperHistoryReadUrl: "/api/v1/servers/rsibot-v5/controller-performance/history", paperAccountingReadUrl: "/api/v1/servers/rsibot-v5/fleet/accounting" };
  if (page === "operations") return { presentation: "paper" as const, paperReadUrl: "/api/v1/operations/workspace" };
  return campaignId ? { presentation: "paper" as const, paperReadUrl: `/api/v1/tradepad/campaigns/${encodeURIComponent(campaignId)}?delivery=deferred-assets-v1`, paperPublicationId: campaignId } : { presentation: "paper" as const };
}

export function paperObservationSummary(reads: import("./contracts").PaperRead[], bot: string, now: number) {
  const required = ["status", "wallet", "positions", "executors", "risk"];
  if (reads.length !== required.length || required.some(section => reads.filter(read => read.section === section && read.bot_id === bot).length !== 1) || reads.some(read => paperSectionError(read)) || !paperSnapshotsAgree(reads)) return { label: "Unavailable", reason: "A complete, validated set of paper reads from one owner snapshot is not available." };
  const states = reads.map(read => paperReadState(read, now));
  if (states.includes("stale")) return { label: "Stale", reason: "The retained paper report has expired. Process heartbeat does not refresh its data." };
  const partial = reads.filter(read => !paperCompleteRead(read, now));
  if (partial.length) {
    // Name each section and the owner's own reason, so a by-design recent window reads differently from a real gap.
    const named = partial.map(read => `${read.section} (${(typeof read.reason === "string" ? ownerCodeWords(read.reason)?.words : null) ?? String(read.reason ?? read.completeness ?? read.state)})`).join(", ");
    return { label: "Incomplete", reason: `Owner sections not complete: ${named}. No qualification pass is inferred.` };
  }
  return { label: "Available", reason: "Required paper sections passed their read contracts at one snapshot. This is not production qualification." };
}

export function canRequestReport(input: ReportPermissionInput): boolean {
  return input.agentReady &&
    input.advisorEnabled &&
    input.taskEnabled &&
    input.modelAvailable &&
    input.mode === "reports-only" &&
    input.executionEnabled === false &&
    input.agentExecutionEnabled === false;
}

export function boundedLoopParameters(frequencySec: number, maxTicks: number) {
  if (!Number.isFinite(frequencySec) || !Number.isFinite(maxTicks)) return null;
  return {
    frequency_sec: Math.max(900, Math.floor(frequencySec)),
    max_ticks: Math.min(96, Math.max(1, Math.floor(maxTicks))),
  };
}

const UNBOUND_BOTS_REASON = "The V5 native owner is unbound; bot registration, positions and performance are unavailable.";

/** The Bots page notice: none only for a fresh read-only paper owner; otherwise the owner's own reason. */
export function botsOwnerUnavailableReason(profile: { readiness?: { native_owner?: string; native_owner_reason?: string } } | undefined): string | undefined {
  const readiness = profile?.readiness;
  if (readiness?.native_owner === "PAPER_BOUND") return undefined;
  return readiness?.native_owner_reason || UNBOUND_BOTS_REASON;
}

export function paperWorkspaceLabel(profile: { readiness?: { paper_owner?: unknown } } | undefined): string | null {
  return profile?.readiness?.paper_owner ? "PAPER · simulated wallet · live disabled · advisor reports only" : null;
}

function paperNativeRecordValid(value: unknown, key = "", depth = 0, nativeFee = false, path: (string | number)[] = []): boolean {
  if (depth > 16) return false;
  if (value == null) return true;
  if (paperOpaqueClockNumber(path)) return typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && value.length <= 4096 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value);
  const object = (part: unknown): part is Record<string, unknown> => !!part && typeof part === "object" && !Array.isArray(part);
  const decimal = (part: unknown) => typeof part === "string" && part.length <= 128 && /^-?[0-9]+(?:\.[0-9]+)?$/.test(part);
  const currency = (part: unknown) => typeof part === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(part);
  const fields = (part: unknown, required: string[], allowed = required): part is Record<string, unknown> => object(part) && required.every(name => name in part) && Object.keys(part).every(name => allowed.includes(name));
  if (typeof value === "string" && (value.length > 4096 || /^(?:nan|-?inf|-?infinity)$/i.test(value))) return false;
  if (key === "execution_receipt" && object(value)) return Object.entries(value).every(([name, part]) => depth < 16 && receiptAmountFields.includes(name) && receiptDecimalParts(part) !== null || paperNativeRecordValid(part, name, depth + 1, nativeFee, [...path, name]));
  if (key.endsWith("_ms") || key.endsWith("_count")) return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (["count_basis", "fee_quote_valuation_basis", "target_basis", "pnl_scope"].includes(key) || nativeFee && key === "fee_type") return typeof value === "string" && !!value && (!["target_basis", "pnl_scope"].includes(key) || /^[A-Za-z0-9_.-]{1,128}$/.test(value));
  if (key === "fee") {
    if (!fields(value, ["fee_type", "flat_fees", "percent", "percent_token"]) || !["AddedToCost", "DeductedFromReturns"].includes(String(value.fee_type)) || !decimal(value.percent) || value.percent_token !== null && !currency(value.percent_token) || !Array.isArray(value.flat_fees) || value.flat_fees.length > 32 || !value.flat_fees.every(part => fields(part, ["amount", "token"]) && decimal(part.amount) && currency(part.token))) return false;
    return true;
  }
  if (key === "fees") return Array.isArray(value) && value.length <= 32 && value.every(part => fields(part, ["amount", "currency"]) && decimal(part.amount) && currency(part.currency));
  if (key === "fees_paid") return object(value) && Object.keys(value).length <= 32 && Object.entries(value).every(([asset, amount]) => /^[A-Z0-9]{1,20}$/.test(asset) && decimal(amount) && !String(amount).startsWith("-"));
  if (key === "close_quantity") return fields(value, [], ["owned_base", "available_base", "order_amount", "residual_base", "quantity_increment", "blocked_reason"]) && Object.entries(value).every(([name, amount]) => amount === null || typeof amount === "string" && (name === "blocked_reason" ? /^[A-Za-z0-9_.-]{1,128}$/.test(amount) : amount.length <= 128 && /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]{1,3})?$/.test(amount) && Number.isFinite(Number(amount)) && (Number(amount) === 0 || Math.abs(Math.floor(Math.log10(Math.abs(Number(amount))))) <= 128)));
  if ((object(value) || Array.isArray(value)) && key !== "fee" && /(?:^|_)(?:price|quantity|amount|balance|total|available|reserved|basis|fee|fees|pnl|exposure|funding|mark|cash|equity)(?:_|$)/.test(key) && !/_(?:currency|asset|unit|source|policy|reason|state|id|count|enabled|applicable|known)$/.test(key)) return false;
  if (object(value)) return Object.entries(value).every(([name, part]) => paperNativeRecordValid(part, key === "unavailable_reasons" ? name + "_reason" : name, depth + 1, nativeFee, [...path, name]));
  if (Array.isArray(value)) return value.length <= 2000 && value.every((part, index) => paperNativeRecordValid(part, "", depth + 1, nativeFee, [...path, index]));
  if (/(?:^|_)(?:price|quantity|amount|balance|total|available|reserved|basis|fee|fees|pnl|exposure|funding|mark|cash|equity)(?:_|$)/.test(key) && !/_(?:currency|asset|unit|source|policy|reason|state|id|count|enabled|applicable|known)$/.test(key)) return decimal(value);
  return typeof value !== "number" || Number.isSafeInteger(value);
}

export async function paperObservationPages(path: string, fetchPage: (path: string) => Promise<import("./contracts").PaperRead>, maxPages?: number): Promise<import("./contracts").PaperRead> {
  const url = new URL(path, "https://paper.invalid");
  url.searchParams.set("limit", "200");
  let result = await fetchPage(url.pathname + url.search);
  // A caller that shows only the newest records asks for fewer pages; the read keeps its owner next_cursor, so it is
  // never presented as complete.
  const pageLimit = Math.min(result.section === "history" ? 16 : 5, maxPages ?? Infinity);
  const seen = new Set<string>();
  for (let page = 1; result.next_cursor && page < pageLimit; page++) {
    if (seen.has(result.next_cursor)) throw new Error("Repeated owner history cursor was refused.");
    seen.add(result.next_cursor);
    url.searchParams.set("cursor", result.next_cursor);
    if (!result.snapshot_id) throw new Error("Owner history snapshot is unavailable.");
    url.searchParams.set("snapshot_id", result.snapshot_id);
    const next = await fetchPage(url.pathname + url.search);
    if (!paperSnapshotsAgree([result, next]) || result.bot_id !== next.bot_id || result.source?.sha256 !== next.source?.sha256 || result.section !== next.section || result.state !== next.state || result.completeness !== next.completeness) throw new Error("Mixed owner page snapshots or states were refused.");
    if (Array.isArray(result.data) && Array.isArray(next.data)) {
      result = { ...next, data: [...result.data, ...next.data] };
      continue;
    }
    const previousData = result.data as Record<string, unknown> | null;
    const nextData = next.data as Record<string, unknown> | null;
    if (!Array.isArray(previousData?.segments) || !Array.isArray(nextData?.segments)) throw new Error("Owner history page is invalid.");
    const terminal = (data: Record<string, unknown>) => (data.terminal_executors as { data?: Record<string, unknown> } | undefined)?.data;
    const previousTerminal = terminal(previousData!), nextTerminal = terminal(nextData!);
    if (previousTerminal?.delivery === "publication_pages" || nextTerminal?.delivery === "publication_pages") {
      const metadata = (data: Record<string, unknown> | undefined) => JSON.stringify(Object.fromEntries(Object.entries(data ?? {}).filter(([key]) => key !== "records")));
      if (!Array.isArray(previousTerminal?.records) || !Array.isArray(nextTerminal?.records) || metadata(previousTerminal) !== metadata(nextTerminal) || JSON.stringify(previousData!.segments) !== JSON.stringify(nextData!.segments)) throw new Error("Owner history page metadata changed.");
      result = { ...next, data: { ...nextData, terminal_executors: { ...(nextData!.terminal_executors as Record<string, unknown>), data: { ...nextTerminal, records: [...previousTerminal.records, ...nextTerminal.records] } } } };
      continue;
    }
    result = { ...next, data: { ...nextData, segments: [...previousData.segments, ...nextData.segments] } };
  }
  return result;
}

const validatedSections = new WeakSet<object>();

function retainValidatedSection(read: import("./contracts").PaperRead) {
  paperSectionAdmissionError(read);
  return read;
}

export function paperSectionAdmissionError(read: import("./contracts").PaperRead): string | null {
  if (validatedSections.has(read)) return null;
  const error = paperSectionError(read);
  if (error) return error;
  // These are decoded JSON sections. Freeze the admitted payload so its validation
  // can be reused across clock ticks, tables and projections without hiding edits.
  const pending: unknown[] = [read];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const child of Object.values(value)) pending.push(child);
    Object.freeze(value);
  }
  validatedSections.add(read);
  return null;
}

export function paperSectionError(read: Partial<import("./contracts").PaperRead> | undefined): string | null {
  if (!read || validatedSections.has(read)) return null;
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const records = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.every(object);
  const invalid = () => `${typeof read.section === "string" ? paperWords(read.section) : "Paper section"} owner schema invalid; this section is unavailable.`;
  const unbound = ["collecting", "degraded"].includes(read.state ?? "") && read.snapshot_id === null;
  if (!object(read) || ["reason", "read_at_ms", "observed_at_ms", "source_at_ms", "capabilities", "source"].some(key => !Object.hasOwn(read, key)) || read.schema !== "rsibot.v5-paper.read.v1" || typeof read.section !== "string" || !read.section ||
    !["available", "collecting", "not_applicable", "degraded", "stale"].includes(read.state ?? "") ||
    read.execution_mode !== "paper" || read.simulated !== true ||
    (read.reason != null && typeof read.reason !== "string") ||
    (read.stale_reason != null && typeof read.stale_reason !== "string") ||
    (typeof read.bot_id !== "string" || !read.bot_id) && !(unbound && read.bot_id === null) ||
    (typeof read.snapshot_id !== "string" || !read.snapshot_id) && !unbound ||
    (read.generated_at_ms == null && !unbound) ||
    ["generated_at_ms", "source_at_ms", "observed_at_ms", "read_at_ms"].some(key => {
      const value = read[key as "generated_at_ms" | "source_at_ms" | "observed_at_ms" | "read_at_ms"];
      return value != null && (!Number.isSafeInteger(value) || value < 0) || key === "read_at_ms" && key in read && value == null;
    }) ||
    (read.completeness !== undefined && !["complete", "partial", "collecting", "unavailable"].includes(read.completeness)) ||
    (["positions", "fills", "executors", "orders"].includes(read.section) && read.completeness === undefined) ||
    (read.next_cursor != null && (typeof read.next_cursor !== "string" || !read.next_cursor)) ||
    ("source" in read && !object(read.source)) ||
    ("capabilities" in read && (!Array.isArray(read.capabilities) || read.capabilities.some(value => typeof value !== "string"))) ||
    read.state === "available" && read.data == null) return invalid();
  if (read.data == null) return null;
  if (!paperNativeRecordValid(read.data, '', 0, false, [read.section!, 'data'])) return invalid();
  if (["positions", "fills", "executors", "orders"].includes(read.section ?? "")) {
    if (!records(read.data) || read.data.some(row => ["executor_id", "controller_id", "trading_pair", "state"].some(key => row[key] != null && typeof row[key] !== "string"))) return invalid();
    const required: Record<string, string[]> = { positions: ["position_id", "controller_id", "trading_pair", "state", "quantity"], executors: ["executor_id", "controller_id", "state"], fills: ["trade_id", "order_id", "trading_pair", "side", "quantity", "price"], orders: ["order_id", "executor_id", "side"] };
    if (read.data.some(row => required[read.section!].some(key => typeof row[key] !== "string" || !row[key]))) return invalid();
    if (["positions", "executors"].includes(read.section) && read.data.some(row => {
      const decimal = (value: unknown) => typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value);
      if (["target_price", "remaining_target_amount"].some(key => row[key] != null && !decimal(row[key])) || ["target_basis", "target_reason"].some(key => row[key] != null && typeof row[key] !== "string")) return true;
      const order = row.protected_exit_order;
      return order != null && (!object(order) || !["pending", "open", "partially_filled", "filled", "cancelled"].includes(String(order.state)) || !decimal(order.price) || !decimal(order.remaining_amount) || order.order_id != null && typeof order.order_id !== "string" || order.placed_at_ms != null && (!Number.isSafeInteger(order.placed_at_ms) || Number(order.placed_at_ms) < 0));
    })) return invalid();
  } else {
    if (!object(read.data)) return invalid();
    if (read.section === "risk" && "controllers" in read.data) {
      const controllers = read.data.controllers;
      if (!object(controllers) || Object.keys(controllers).length > 5 || Object.entries(controllers).some(([id, row]) => !id || id.length > 128 || !object(row) || !object(row.operator) || !object(row.native))) return invalid();
    }
    if (read.section === "risk" && "native_entry_holds" in read.data && (!records(read.data.native_entry_holds) || read.data.native_entry_holds.length > 20 || read.data.native_entry_holds.some(hold => typeof hold.controller_id !== "string" || !hold.controller_id || typeof hold.explanation !== "string" || !hold.explanation.trim() || !["native_refusal_receipt_pending", "native_refusal_owner_ambiguous", "native_refusal_recovery_unavailable", "v5_risk_incomplete"].includes(String(hold.reason)) || hold.protected_exits !== "preserved"))) return invalid();
    for (const key of ["assets", "conditions", "rails", "segments", "gaps", ...(read.section === "decisions" ? ["controllers"] : [])]) {
      if (read.section === "history" && key === "gaps" && Array.isArray(read.data[key]) && read.data[key].every(value => object(value) || value === "bounded_recent_fill_window")) continue;
      if (key in read.data && !records(read.data[key])) return invalid();
    }
  }
  return null;
}

export function paperReadState(read: Partial<import("./contracts").PaperRead> | undefined, now: number): import("./contracts").PaperReadState {
  if (!read || read.schema !== "rsibot.v5-paper.read.v1" || read.execution_mode !== "paper" || read.simulated !== true) return "degraded";
  if (paperSectionError(read)) return "degraded";
  if (read.state === "available" && ["partial", "unavailable"].includes(read.completeness ?? "")) return "degraded";
  if (read.generated_at_ms != null && paperTimestampIssue(read.generated_at_ms, now)) return "degraded";
  if (read.generated_at_ms != null && now - read.generated_at_ms > PAPER_SNAPSHOT_FRESH_MS) return "stale";
  return ["available", "collecting", "not_applicable", "degraded", "stale"].includes(read.state ?? "") ? read.state as import("./contracts").PaperReadState : "degraded";
}

export function paperSnapshotsAgree(reads: readonly { snapshot_id: string | null; generated_at_ms?: number | null }[]): boolean {
  return reads.length > 0 && reads.every(read => read.snapshot_id !== null && read.snapshot_id === reads[0].snapshot_id && read.generated_at_ms === reads[0].generated_at_ms);
}

export function paperRecordSummary(row: Record<string, unknown>): string {
  return [row.trade_id ?? row.position_id ?? row.executor_id ?? row.asset ?? "Owner record", row.trading_pair, row.side,
    row.quantity == null ? null : `quantity ${row.quantity}`, row.price == null ? null : `price ${row.price}`,
    row.fee_amount == null ? null : `fee ${row.fee_amount} ${row.fee_currency ?? "unit unavailable"}`,
    row.remaining_basis_quote == null ? null : `remaining basis ${row.remaining_basis_quote}`, row.state,
  ].filter(value => value !== null && value !== undefined).map(String).join(" · ");
}

export function paperControlState(_risk: unknown): string {
  return "Paper control not enabled";
}

export function paperWords(value: unknown): string {
  if (value == null || value === "") return "Not published";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const labels: Record<string, string> = {
    PAPER_STATUS_FRESH: "Paper process heartbeat is current; owner read health is separate",
    stop_intent_log_damaged: "Stop intent log is damaged",
    ingress_unreadable: "Command ingress is unreadable",
    clock_anomaly: "Owner clock evidence conflicts",
    paper_controls_unavailable: "Paper controls could not be acquired",
    midpoint_fresh_book_only: "Mid of fresh book",
    controls_not_integrated: "Risk controls not yet connected to this paper bot",
    insufficient_comparable_history: "Collecting comparable history",
    fixed_target_recipe: "Fixed-target recipe; trailing exit does not apply",
    no_active_plan: "No active DCA plan",
    clock_persistence_failed: "Clock durability failed; new acquisitions are held",
    stop_persistence_failed: "Stop durability failed; new acquisitions are held",
    clock_invalid: "Invalid owner clock; clears and native advancement are held",
    native_placed_fixed_target_limit: "Native placed fixed-target limit",
    partially_filled: "Partially filled",
    partial_close: "Partially closed",
    degraded: "Incomplete", available: "Available", not_applicable: "Not applicable",
  };
  const text = String(value);
  const words = text.includes("_") || /^[A-Z_]+$/.test(text) ? text.toLowerCase().replaceAll("_", " ") : text;
  return labels[text] ?? words.replace(/^./, first => first.toUpperCase());
}

/**
 * The remaining quantity an executor row shows. The engine (hummingbot #341) adds `remaining_order_quantity`,
 * `recovery_state` and `recovery_order` to V5 executor rows. A recovery SELL can carry `remaining_close_quantity` 0 while
 * its order still has quantity left, so when `remaining_order_quantity` is published the order's quantity is shown, with
 * its own label ("recovery order remaining" for a row the owner marks as recovery, else "order remaining"). Without it
 * (an older engine) the row keeps `remaining_close_quantity`.
 */
export function paperExecutorRemaining(row: Record<string, unknown>): { value: unknown; label: string | null; recoveryState: string | null } {
  const state = typeof row.recovery_state === "string" && row.recovery_state.trim() ? row.recovery_state : null;
  const marked = state !== null || (row.recovery_order !== null && typeof row.recovery_order === "object" && !Array.isArray(row.recovery_order));
  if (paperQuantityValue(row.remaining_order_quantity) !== undefined) return { value: row.remaining_order_quantity, label: marked ? "recovery order remaining" : "order remaining", recoveryState: state };
  return { value: row.remaining_close_quantity, label: null, recoveryState: state };
}

export function paperAmount(value: unknown, unit: string, places = 4): string {
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value) || value.length > 128) return "Not published";
  const shown = fixed(value, places);
  return `${/^0(?:\.0+)?$/.test(shown) ? "0" : shown} ${unit}`;
}

/** The owner's exact coin amount when it is a plain decimal, else undefined: the value a table sorts, filters and exports. */
export function paperQuantityValue(value: unknown): string | undefined {
  return typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) && value.length <= 128 ? value : undefined;
}

export function paperQuantity(value: unknown, unit: string): string {
  const exact = paperQuantityValue(value);
  return exact === undefined ? "Not published" : quantity(exact, unit);
}

export function paperExactAmount(value: unknown, unit: string): string {
  return typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) && value.length <= 128 ? `${value} ${unit}` : "Not published";
}

export function paperTime(value: unknown, now: number): string {
  if (paperTimestampIssue(value, now)) return "Not published";
  const timestamp = value as number;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "Not published";
  const age = paperAge(now - timestamp);
  return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC · ${age} ago`;
}

export function paperCompleteRead(read: import("./contracts").PaperRead | undefined, now: number): boolean {
  return !!read && paperReadState(read, now) === "available" && read.completeness === "complete" && !read.next_cursor;
}

export function paperCompleteRecords(read: import("./contracts").PaperRead | undefined, now: number): Record<string, unknown>[] | null {
  return paperCompleteRead(read, now) && Array.isArray(read?.data) ? read.data : null;
}

export function paperRetainedRecords(read: import("./contracts").PaperRead | undefined, now: number): Record<string, unknown>[] | null {
  if (paperCompleteRead(read, now) && Array.isArray(read?.data)) return read.data;
  if (!read || !["fills", "executors"].includes(read.section) || read.completeness !== "partial" || paperSectionError(read) || !read.capabilities?.includes("read") || !["available", "degraded"].includes(read.state) || read.generated_at_ms == null || paperTimestampIssue(read.generated_at_ms, now) || now - read.generated_at_ms > PAPER_SNAPSHOT_FRESH_MS) return null;
  return Array.isArray(read.data) ? read.data : null;
}

/**
 * True only for a validated, current wallet read that the OWNER marked degraded (e.g. a missing mark withholds equity):
 * not a synthetic section that replaced a client validation failure, not a future timestamp, not a stale read.
 */
export function paperWalletOwnerDegraded(read: import("./contracts").PaperRead | undefined, now: number): boolean {
  if (!read || read.section !== "wallet" || paperSectionError(read) || read.state !== "degraded") return false;
  if (read.completeness === "unavailable" || !read.data || typeof read.data !== "object" || Array.isArray(read.data)) return false;
  const at = read.generated_at_ms;
  // Not in the future at all (paperTimestampIssue alone tolerates 5 s of skew), and within the 30 s line.
  return typeof at === "number" && paperTimestampIssue(at, now) === null && now >= at && now - at <= PAPER_SNAPSHOT_FRESH_MS;
}

export type PaperLastWallet = { bot: string; equity: unknown; cash: unknown; asOf: number };

/** The complete wallet to remember as "last complete": only one that is not in the future at all. */
export function paperLastWalletToKeep(bot: string, totals: { equity: unknown; cash: unknown } | null, read: import("./contracts").PaperRead | undefined, now: number): PaperLastWallet | null {
  const at = read?.generated_at_ms;
  return totals && typeof at === "number" && at <= now ? { bot, ...totals, asOf: at } : null;
}

/**
 * The remembered wallet to show while the owner withholds the current one: same bot, current owner-degraded read
 * (paperWalletOwnerDegraded), and strictly older than that read, so a newer value is never shown as "last".
 */
export function paperLastWalletToShow(kept: PaperLastWallet | null, bot: string, read: import("./contracts").PaperRead | undefined, now: number): PaperLastWallet | null {
  if (!kept || kept.bot !== bot || !paperWalletOwnerDegraded(read, now)) return null;
  return kept.asOf < (read!.generated_at_ms as number) ? kept : null;
}

export function paperWalletTotals(read: import("./contracts").PaperRead | undefined, now: number): { equity: unknown; cash: unknown } | null {
  if (!read || read.section !== "wallet" || !paperCompleteRead(read, now) || !read.data || typeof read.data !== "object" || Array.isArray(read.data)) return null;
  const wallet = read.data as Record<string, unknown>;
  const assets = Array.isArray(wallet.assets) ? wallet.assets as Record<string, unknown>[] : [];
  return { equity: wallet.equity_quote, cash: assets.find(asset => asset.asset === wallet.quote_asset)?.available };
}

const PAPER_DECIMAL = /^\d+(\.\d+)?$/;
export const paperDecimal = (value: unknown): value is string => typeof value === "string" && value.length <= 128 && PAPER_DECIMAL.test(value);

/** Exact sum of non-negative decimal strings; the result keeps the longest fraction. */
export function paperDecimalSum(values: readonly string[]): string {
  const places = Math.max(0, ...values.map(value => value.split(".")[1]?.length ?? 0));
  const total = values.reduce((sum, value) => {
    const [whole, fraction = ""] = value.split(".");
    return sum + BigInt(whole + fraction.padEnd(places, "0"));
  }, 0n).toString().padStart(places + 1, "0");
  return places ? `${total.slice(0, -places)}.${total.slice(-places)}` : total;
}

/**
 * Native per-controller rails (owner native-risk.v1) when the owner publishes no flat `rails` list.
 * Exposure use is marked exposure over the pair cap, both owner USDC amounts; nothing else is inferred.
 */
function paperNativeRails(risk: import("./contracts").PaperRiskData | null): Record<string, unknown>[] | null {
  if (!risk?.controllers || typeof risk.controllers !== "object") return null;
  return Object.entries(risk.controllers).map(([id, controller]) => {
    const native = controller?.native ?? {};
    const limits = native.configured_limits && typeof native.configured_limits === "object" ? native.configured_limits as Record<string, unknown> : {};
    const complete = native.complete === true;
    const used = complete && paperDecimal(native.marked_exposure) ? native.marked_exposure : null;
    const limit = complete && paperDecimal(limits.pair_quote) && decimalPercentRatio(limits.pair_quote, limits.pair_quote) ? limits.pair_quote : null;
    const ratio = used !== null && limit !== null ? decimalPercentRatio(used, limit) : null;
    const usedPercent = ratio && ratio.numerator >= -100n * ratio.denominator && ratio.numerator <= 0n ? 100 + Number(ratio.numerator) / Number(ratio.denominator) : null;
    const latch = native.latched === true ? "Yes" : native.latched === false ? "No" : "Not published";
    return {
      label: `${id} marked exposure`,
      used_quote: used,
      limit_quote: limit,
      used_percent: usedPercent,
      note: complete
        ? `Pair cap ${paperDecimal(limits.pair_quote) ? usdc(limits.pair_quote) : "Not published"} · program cap ${paperDecimal(limits.program_quote) ? usdc(limits.program_quote) : "Not published"} · reserved admission ${paperAmount(native.reserved_admission, "USDC")} · daily loss use ${paperAmount(native.daily_loss_use, "USDC")} · drawdown use ${paperAmount(native.drawdown_use, "USDC")} · native entry latch: ${latch} (${paperWords(native.reason)})`
        : `Native risk evidence incomplete: ${paperWords(native.stale_reason ?? native.reason ?? "not published")}. No use is inferred.`,
      note_exact: complete ? `Pair cap ${paperExactAmount(limits.pair_quote, "USDC")} · program cap ${paperExactAmount(limits.program_quote, "USDC")} · reserved admission ${paperExactAmount(native.reserved_admission, "USDC")} · daily loss use ${paperExactAmount(native.daily_loss_use, "USDC")} · drawdown use ${paperExactAmount(native.drawdown_use, "USDC")}` : undefined,
    };
  });
}

export function paperRiskUsage(read: import("./contracts").PaperRead | undefined, now: number): Record<string, unknown>[] | null {
  if (!read || read.section !== "risk" || !paperCompleteRead(read, now)) return null;
  const risk = read.data as (import("./contracts").PaperRiskData & { rails?: Record<string, unknown>[] }) | null;
  return Array.isArray(risk?.rails) ? risk.rails : paperNativeRails(risk);
}

/**
 * Native entry hold per the owner native-risk.v1 contract: `latched` is the native loss-rail entry pause;
 * `entry_hold` is published only on the unavailable path. Unknown stays null, never "No".
 */
export function paperNativeLatch(native: Record<string, unknown>): boolean | null {
  if (native.entry_hold === true || native.latched === true) return true;
  if (native.complete === true && native.latched === false) return false;
  return null;
}

function paperNativeEntryHold(native: Record<string, unknown>, holds: readonly unknown[]): boolean | null {
  const latch = paperNativeLatch(native);
  if (latch === true || holds.length > 0) return true;
  return latch === false ? false : null;
}

export function paperNativeHolds(read: import("./contracts").PaperRead | undefined) {
  if (!read || read.section !== "risk" || paperSectionError(read)) return [];
  const risk = read.data as import("./contracts").PaperRiskData | null;
  return (risk?.native_entry_holds ?? []).map(hold => ({ ...hold, controllerPublished: Object.hasOwn(risk?.controllers ?? {}, hold.controller_id) }));
}

export function paperRiskControllers(read: import("./contracts").PaperRead | undefined, now: number) {
  if (!read || read.section !== "risk" || paperSectionError(read)) return null;
  const risk = read.data as import("./contracts").PaperRiskData;
  const nativeHolds = paperNativeHolds(read);
  return risk?.controllers ? Object.entries(risk.controllers).map(([id, controller]) => {
    const holds = nativeHolds.filter(hold => hold.controller_id === id);
    // latch: native latch evidence (true / explicit false / unknown); entryHold adds the owner's native hold list.
    const latch = paperNativeLatch(controller.native ?? {});
    return { id, ...controller, current: paperCompleteRead(read, now), holds, latch, entryHold: paperNativeEntryHold(controller.native ?? {}, holds) };
  }) : null;
}

/**
 * Pair totals over every owner position row (DCA tranches and dust), from a complete current read only.
 * A pair holds many rows; showing one row's quantity misstates the holding.
 */
export function paperPairHoldings(pair: string, positions: import("./contracts").PaperRead | undefined, now: number) {
  const rows = paperCompleteRecords(positions, now);
  if (!rows) return null;
  const mine = rows.filter(row => row.trading_pair === pair);
  if (mine.some(row => !paperDecimal(row.quantity) || typeof row.state !== "string" || !row.state)) return null;
  const byState = new Map<string, string[]>();
  for (const row of mine) byState.set(row.state as string, [...(byState.get(row.state as string) ?? []), row.quantity as string]);
  // Only an explicit owner flag counts either way; an omitted or malformed flag stays unknown (never "unprotected").
  // The engine's own words only: protected_exit false with reason no_active_fixed_target_executor means "no fixed-target
  // exit order", true by definition for any row. Whether the bag policy will sell it is NOT inferred here (it needed four
  // corrections: dust, foreign rows, unproven basis, live recovery sells); the bag's own published state is shown beside it.
  const noFixedTarget = mine.filter(row => row.protected_exit === false && row.protection_reason === "no_active_fixed_target_executor");
  const unprotected = mine.filter(row => row.protected_exit === false && !noFixedTarget.includes(row));
  // The strategy bag is the owner's held-position summary (controllers/generic/modular_spot_core/runtime.py, HeldBag
  // from positions_held), which the observation publishes as state held_reconciliation. Active tranches (state
  // active, one per executor) and terminal_dust rows are not in it, so `held` is the only amount to compare with the
  // bag; active and dust are reported separately and any other state is listed, never folded into a total.
  const sumOf = (state: string) => paperDecimalSum(byState.get(state) ?? []);
  const known = new Set(["held_reconciliation", "active", "terminal_dust"]);
  const other = [...byState].filter(([state]) => !known.has(state)).map(([state, quantities]) => ({ state, quantity: paperDecimalSum(quantities) }));
  return {
    count: mine.length,
    total: paperDecimalSum(mine.map(row => row.quantity as string)),
    held: sumOf("held_reconciliation"),
    active: byState.has("active") ? sumOf("active") : null,
    dust: byState.has("terminal_dust") ? sumOf("terminal_dust") : null,
    other,
    nonDust: paperDecimalSum(mine.filter(row => row.state !== "terminal_dust").map(row => row.quantity as string)),
    states: [...byState].map(([state, quantities]) => ({ state, count: quantities.length, quantity: paperDecimalSum(quantities) })),
    protectedCount: mine.filter(row => row.protected_exit === true).length,
    noFixedTargetCount: noFixedTarget.length,
    unprotectedCount: unprotected.length,
    unknownCount: mine.filter(row => typeof row.protected_exit !== "boolean").length,
    unprotectedReasons: [...new Set(unprotected.map(row => typeof row.protection_reason === "string" && row.protection_reason ? row.protection_reason : "protection_reason_not_published"))],
  };
}

/**
 * Coin per controller id, only where the owner's decisions read publishes both the id and its pair (BNB-USDC → BNB).
 * An id the owner does not publish stays out of the map, so callers keep it verbatim.
 */
export function paperControllerCoins(decisions: import("./contracts").PaperRead | undefined): Map<string, string> {
  const coins = new Map<string, string>();
  if (!decisions || decisions.section !== "decisions" || paperSectionError(decisions)) return coins;
  const controllers = (decisions.data as { controllers?: unknown } | null)?.controllers;
  if (!Array.isArray(controllers)) return coins;
  const seen = new Map<string, Set<string>>();
  for (const row of controllers) {
    const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
    // Only a published BASE-QUOTE pair names a coin; "ETH" alone (or anything else) leaves the id verbatim.
    const coin = typeof value.pair === "string" ? /^([A-Z0-9]{2,12})-[A-Z0-9]{2,12}$/.exec(value.pair)?.[1] ?? "" : "";
    if (typeof value.id !== "string" || !value.id || !coin) continue;
    seen.set(value.id, (seen.get(value.id) ?? new Set()).add(coin));
  }
  for (const [id, set] of seen) if (set.size === 1) coins.set(id, [...set][0]);
  return coins;
}

/** Hover text: the exact controller id behind every coin name used in the hold sentence. */
export function holdControllerTitle(controllers: { id?: string }[], nativeHolds: { controller_id: string }[], coins: ReadonlyMap<string, string>): string | undefined {
  const ids = [...new Set([...controllers.map(controller => controller.id), ...nativeHolds.map(hold => hold.controller_id)].filter((id): id is string => !!id && coins.has(id)))];
  return ids.length ? `Controllers: ${ids.map(id => `${coins.get(id)} = ${id}`).join("; ")}` : undefined;
}

/** Owner bag state for a pair (decisions custom_info.bag), only from a complete read of the same snapshot as positions. */
export function paperPairBag(pair: string, decisions: import("./contracts").PaperRead | undefined, positions: import("./contracts").PaperRead | undefined, now: number) {
  if (!decisions || !positions || !paperCompleteRead(decisions, now) || !paperSnapshotsAgree([decisions, positions])) return null;
  const controllers = (decisions.data as { controllers?: unknown } | null)?.controllers;
  if (!Array.isArray(controllers)) return null;
  const matches = controllers.filter(row => row && typeof row === "object" && (row as Record<string, unknown>).pair === pair) as Record<string, unknown>[];
  if (matches.length !== 1) return null;
  const info = matches[0].custom_info;
  const bag = info && typeof info === "object" && !Array.isArray(info) ? (info as Record<string, unknown>).bag : null;
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) return null;
  const value = bag as Record<string, unknown>;
  return {
    reason: typeof value.reason === "string" ? value.reason : null,
    heldAmount: paperDecimal(value.held_amount) ? value.held_amount : null,
    breakevenPrice: typeof value.breakeven_price === "string" && /^\d+(\.\d+)?$/.test(value.breakeven_price) ? value.breakeven_price : null,
    trailArmed: typeof value.trail_armed === "boolean" ? value.trail_armed : null,
    trailPeak: paperDecimal(value.trail_peak) ? value.trail_peak : null,
    release: typeof value.release === "string" ? value.release : null,
  };
}

const PAPER_TRANSIENT_UPSTREAM = new Set(["queue_full", "wait_timeout"]);

/**
 * Operator text for a failed paper read. A timeout or owner read-capacity refusal is typed as transient;
 * an unreadable or invalid owner publication is not. Numbers are never substituted in either case.
 */
export function paperReadFailureMessage(status: number, body: unknown): string {
  const detail = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).detail : null;
  const field = (name: string) => detail && typeof detail === "object" && !Array.isArray(detail) && typeof (detail as Record<string, unknown>)[name] === "string" ? (detail as Record<string, unknown>)[name] as string : null;
  const code = field("code"), upstreamCode = field("upstream_code"), upstreamReason = field("upstream_reason");
  const typed = [`HTTP ${status}`, code, upstreamCode, upstreamReason].filter(Boolean).join(" · ");
  if (status === 409) return "The owner snapshot changed. Refresh to read a coherent snapshot.";
  if (status === 401) return "Your workspace session expired. Sign in again.";
  if (status === 502 && code === "upstream_auth_rejected") {
    return "The observation owner rejected the dashboard's credentials. Check the observation API token configuration; your workspace session is still active.";
  }
  if (status === 503 && (code === "upstream_timeout" || upstreamCode === "PAPER_READ_CAPACITY" && PAPER_TRANSIENT_UPSTREAM.has(upstreamReason ?? ""))) {
    return `Transient: the observation service did not answer within its read deadline (${typed}). This happens under host CPU load; the next refresh retries. No numbers are shown from an incomplete read.`;
  }
  if (status === 503 && (upstreamCode === "PAPER_SOURCE_UNREADABLE" || upstreamCode === "PAPER_SOURCE_INVALID")) {
    return `The owner publication could not be read or failed validation (${typed}). Check the observation diagnostics; no empty wallet is substituted.`;
  }
  return `Paper observations are unavailable (${typed}). Check the observation service and its retained read-contract evidence; no empty wallet is substituted.`;
}

export function paperLifetimeTotals(read: import("./contracts").PaperRead | undefined, snapshot: import("./contracts").PaperRead | undefined, now: number): Record<string, unknown> | null {
  if (!read || !snapshot || read.section !== "accounting" || !paperCompleteRead(read, now) || !paperSnapshotsAgree([read, snapshot])) return null;
  const data = read.data as { program?: unknown } | null;
  return data?.program && typeof data.program === "object" && !Array.isArray(data.program) ? data.program as Record<string, unknown> : null;
}

/**
 * Owner executors read: every non-terminal executor plus the newest 100 terminal ones (hummingbot
 * strategy_v2/paper_session.py). It is `partial` with this reason exactly when older terminal executors are left to
 * history.terminal_executors, so the bound covers terminal rows only and the open set stays complete.
 */
export const PAPER_TERMINAL_WINDOW_REASON = "bounded_terminal_window_see_history_terminal_executors";

/** Executor rows whose non-terminal set is complete: a complete read, or a fresh read bounded only by the terminal window. */
function paperOpenSetRecords(read: import("./contracts").PaperRead, now: number): Record<string, unknown>[] | null {
  const complete = paperCompleteRecords(read, now);
  if (complete) return complete;
  const fresh = read.schema === "rsibot.v5-paper.read.v1" && read.execution_mode === "paper" && read.simulated === true
    && typeof read.generated_at_ms === "number" && !paperTimestampIssue(read.generated_at_ms, now) && now - read.generated_at_ms <= PAPER_SNAPSHOT_FRESH_MS;
  const windowed = fresh && read.completeness === "partial" && read.stale_reason === PAPER_TERMINAL_WINDOW_REASON && !read.next_cursor
    && ["available", "degraded"].includes(read.state) && !paperSectionError(read);
  return windowed && Array.isArray(read.data) ? read.data as Record<string, unknown>[] : null;
}

export function paperOpenExecutorCount(read: import("./contracts").PaperRead | undefined, now: number): number | null {
  if (read?.section !== "executors") return null;
  const rows = paperOpenSetRecords(read, now);
  if (!rows) return null;
  const terminal = new Set(["closed", "completed", "terminated"]);
  const active = new Set(["active", "running", "partial_close", "open", "not_started", "shutting_down"]);
  if (rows.some(row => row.terminal !== true && !terminal.has(String(row.state).toLowerCase()) && !active.has(String(row.state).toLowerCase()))) return null;
  return rows.filter(row => row.terminal !== true && !terminal.has(String(row.state).toLowerCase())).length;
}

export function paperRiskHold(read: import("./contracts").PaperRead | undefined): boolean {
  return paperRiskHolds(read).length > 0;
}

export function paperRiskHolds(read: import("./contracts").PaperRead | undefined): { reason: string; label: string; explanation: string; action: string }[] {
  const data = read?.data && typeof read.data === "object" && !Array.isArray(read.data) ? read.data as Record<string, unknown> : null;
  const actions: Record<string, string> = {
    stop_intent_log_damaged: "Owner action: review quarantined intent evidence, then use the owner-only emergency reset; resume entries cannot clear this hold.",
    ingress_unreadable: "Owner action: review ingress evidence, restore access, then use the owner-only ingress reset; resume and clock acknowledgement cannot clear this hold.",
    clock_anomaly: "Owner action: review retained clock anomalies, then use explicit owner clock maintenance; resume entries cannot clear this hold.",
    paper_controls_unavailable: "Owner action: resolve the control-store failure before restarting the runtime. This dashboard cannot acquire or repair the control store.",
    stop_persistence_failed: "Owner action: review retained stop evidence, then use the owner-only emergency reset; resume entries cannot clear this hold.",
    clock_persistence_failed: "Owner action: review retained clock evidence, then give explicit owner maintenance acknowledgement; resume entries cannot clear this hold.",
    clock_invalid: "Owner action: restore a valid clock, review retained clock evidence, then give owner maintenance acknowledgement; resume entries cannot clear this hold.",
  };
  const defaults: Record<string, string> = {
    stop_intent_log_damaged: "The stop intent log contains damaged or torn records. New acquisitions stay held; damaged evidence is retained for owner review.",
    ingress_unreadable: "Command ingress could not be read or enumerated. An unread stop cannot be excluded, so new acquisitions stay held.",
    clock_anomaly: "Retained clock evidence conflicts with provider samples. New acquisitions stay held; suspicious timestamps are quarantined, not adopted as clock authority.",
    paper_controls_unavailable: "Paper controls could not be acquired. The runtime refuses all native ticks and exits until the control-store failure is resolved.",
    stop_persistence_failed: "Stop durability is unproven. New acquisitions stay held pending the owner-only emergency reset.",
    clock_persistence_failed: "Owner clock continuity could not be persisted or proven. New acquisitions stay held pending owner maintenance acknowledgement.",
    clock_invalid: "The owner clock sample is invalid. Clears and native advancement stay held until the owner restores a valid clock and acknowledges recovery.",
  };
  const records = Array.isArray(data?.holds) ? data.holds.slice(0, 16).filter((hold): hold is Record<string, unknown> => !!hold && typeof hold === "object" && !Array.isArray(hold)) : [];
  if (data?.control_hold != null && !records.some(hold => hold.reason === data.control_hold)) records.push({ reason: data.control_hold, explanation: data.explanation });
  const unique = new Map<string, Record<string, unknown>>();
  for (const hold of records) {
    const reason = typeof hold.reason === "string" && hold.reason.trim() ? hold.reason.slice(0, 128) : "invalid owner hold";
    if (!unique.has(reason)) unique.set(reason, hold);
  }
  return [...unique].map(([reason, hold]) => {
    const known = Object.hasOwn(actions, reason);
    return { reason, label: known ? paperWords(reason) : `Unrecognised owner hold: ${reason} · entries held`, explanation: typeof hold.explanation === "string" && hold.explanation.trim() ? hold.explanation : known ? defaults[reason] : "The owner published an unrecognised safety hold. Treat entries as held; its clearing procedure is not published.", action: known ? actions[reason] : "Owner action: review the retained hold evidence and use the owner's documented recovery procedure. This dashboard cannot clear the hold." };
  });
}

export function paperExitProjection(position: Record<string, unknown> | undefined, positions: import("./contracts").PaperRead | undefined, executors: import("./contracts").PaperRead | undefined, now: number) {
  const rows = paperCompleteRecords(executors, now);
  const matches = rows?.filter(row => typeof position?.executor_id === "string" && row.executor_id === position.executor_id && row.terminal !== true && ["active", "running", "partial_close", "open", "not_started", "shutting_down"].includes(String(row.state).toLowerCase())) ?? [];
  const verified = !!position && positions?.section === "positions" && executors?.section === "executors" && positions.bot_id === executors.bot_id && !!paperCompleteRecords(positions, now)?.includes(position) && paperCompleteRead(executors, now) && paperSnapshotsAgree([positions, executors]) && matches.length === 1 && matches[0].controller_id === position.controller_id && (matches[0].trading_pair == null || matches[0].trading_pair === position.trading_pair) && (position.protected_exit == null || matches[0].protected_exit === position.protected_exit);
  if (!verified) {
    const issue = !paperCompleteRead(positions, now) ? positions : executors;
    const stale = paperReadState(issue, now) === "stale";
    const reportedAt = issue?.source_at_ms ?? issue?.generated_at_ms;
    const since = typeof reportedAt === "number" ? reportedAt + (stale && now - reportedAt > 30_000 ? 30_000 : 0) : null;
    const missing = `${issue === positions ? "position" : "executor"} data ${stale ? "stale" : "incomplete"} since ${paperTime(since, now)}`;
    // Only when the executor read itself is partial, stale or missing is the cross-check unavailable; the complete,
    // current positions read then still carries the owner's own per-position statement. Show it as owner-reported,
    // never as an executor-verified exit. A complete executor read that contradicts the position stays unknown.
    const owned = !paperCompleteRead(executors, now) && !!position && typeof position.protected_exit === "boolean" && !!paperCompleteRecords(positions, now)?.includes(position);
    const statement = owned ? `Owner-reported: ${position!.protected_exit ? "protected exit present" : "no protected exit"}${typeof position!.protection_reason === "string" && position!.protection_reason ? ` · ${paperWords(position!.protection_reason)}` : ""} · executor cross-check unavailable (${missing})` : `Protection status unknown · ${missing}`;
    return { verified: false, ownerProtectedExit: owned ? position!.protected_exit as boolean : null, targetPrice: null, basis: null, reason: statement, remainingAmount: null, order: null, protectedExit: null };
  }
  const executor = matches[0];
  const record = position && "target_price" in position ? position : executor;
  const order = record?.protected_exit_order;
  return {
    verified: true,
    ownerProtectedExit: null,
    targetPrice: record?.target_price ?? null,
    basis: record?.target_basis ? paperWords(record.target_basis) : null,
    reason: record?.target_reason ? paperWords(record.target_reason) : "Owner exit target not published",
    remainingAmount: record?.remaining_target_amount ?? null,
    order: order && typeof order === "object" && !Array.isArray(order) ? order as Record<string, unknown> : null,
    protectedExit: typeof position?.protected_exit === "boolean" ? position.protected_exit : null,
  };
}

export function paperWalletInventory(read: import("./contracts").PaperRead | undefined, now: number, valuesAt = now): { value: string; unit: string; basis: string; asOf: number } | null {
  if (!read || read.section !== "wallet" || !paperCompleteRead(read, valuesAt)) return null;
  const wallet = read.data as Record<string, unknown> | null;
  if (!wallet || typeof wallet.quote_asset !== "string" || !Array.isArray(wallet.assets)) return null;
  const inventory = (wallet.assets as Record<string, unknown>[]).filter(asset => asset.asset !== wallet.quote_asset);
  if (inventory.some(asset => typeof asset.marked_value_quote !== "string" || !/^\d+(\.\d+)?$/.test(asset.marked_value_quote) || asset.marked_value_quote.length > 128 || paperTime(asset.mark_at_ms, now) === "Not published")) return null;
  const values = inventory.map(asset => String(asset.marked_value_quote));
  const places = Math.max(0, ...values.map(value => value.split(".")[1]?.length ?? 0));
  const total = values.reduce((sum, value) => {
    const [whole, fraction = ""] = value.split(".");
    return sum + BigInt(whole + fraction.padEnd(places, "0"));
  }, 0n).toString().padStart(places + 1, "0");
  const asOf = inventory.length ? Math.min(...inventory.map(asset => Number(asset.mark_at_ms))) : read.source_at_ms ?? read.generated_at_ms;
  if (typeof asOf !== "number") return null;
  return { value: places ? total.slice(0, -places) + "." + total.slice(-places) : total, unit: wallet.quote_asset, basis: paperWords(wallet.valuation_policy), asOf };
}

/**
 * A buy decision whose status, reason and detail are text or nothing. The owner publishes these as free fields; an
 * object or number there is never put into the page (it would throw as a React child or print "[object Object]"). The
 * `*_unreadable` flags say a value was published but could not be read, so the card can say so.
 */
export function paperReadableDecision<T extends Record<string, unknown> | null | undefined>(row: T) {
  if (!row) return row as null | undefined;
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
  const unreadable = (value: unknown) => value != null && value !== "" && text(value) === null;
  return {
    ...row,
    status: text(row.status), reason: text(row.reason), detail: text(row.detail),
    status_unreadable: unreadable(row.status), reason_unreadable: unreadable(row.reason), detail_unreadable: unreadable(row.detail),
  } as Omit<NonNullable<T>, "status" | "reason" | "detail"> & { status: string | null; reason: string | null; detail: string | null; status_unreadable: boolean; reason_unreadable: boolean; detail_unreadable: boolean };
}

export function paperPairObservation(pair: string, positions: import("./contracts").PaperRead | undefined, executors: import("./contracts").PaperRead | undefined, decisions: import("./contracts").PaperRead | undefined, now: number) {
  const rows = (read: import("./contracts").PaperRead | undefined): Record<string, unknown>[] => !paperSectionError(read) && Array.isArray(read?.data) ? read.data : [];
  const position = rows(positions).find(row => row.trading_pair === pair);
  const terminal = (row: Record<string, unknown>) => row.terminal === true || ["closed", "completed", "terminated"].includes(String(row.state).toLowerCase());
  const active = (row: Record<string, unknown>) => !terminal(row) && ["active", "running", "partial_close", "open", "not_started", "shutting_down"].includes(String(row.state).toLowerCase());
  const pairExecutors = rows(executors).filter(row => row.trading_pair === pair && active(row));
  const executor = position?.executor_id != null ? rows(executors).find(row => row.executor_id === position.executor_id && active(row)) : paperCompleteRead(executors, now) && pairExecutors.length === 1 ? pairExecutors[0] : undefined;
  const complete = (read: import("./contracts").PaperRead | undefined) => paperCompleteRead(read, now);
  const historicallyComplete = (read: import("./contracts").PaperRead | undefined) => !!read && ["available", "stale"].includes(paperReadState(read, now)) && read.completeness === "complete" && !read.next_cursor;
  const unmappedActive = rows(executors).some(row => !terminal(row) && !row.trading_pair && !rows(positions).some(position => position.executor_id != null && position.executor_id === row.executor_id));
  const activeForPair = rows(executors).some(row => row.trading_pair === pair && !terminal(row));
  const knownFlat = !position && !activeForPair && !unmappedActive && complete(positions) && complete(executors) && Array.isArray(positions?.data) && Array.isArray(executors?.data) && paperSnapshotsAgree([positions!, executors!]);
  const lastReportedFlat = !knownFlat && !position && !activeForPair && !unmappedActive && historicallyComplete(positions) && historicallyComplete(executors) && paperSnapshotsAgree([positions!, executors!]);
  const data = decisions?.data as { conditions?: unknown; controllers?: unknown } | null;
  const candidates = complete(decisions) && positions && paperSnapshotsAgree([positions, decisions!]) && Array.isArray(data?.conditions) ? data.conditions as Record<string, unknown>[] : [];
  const controller = complete(decisions) && positions && paperSnapshotsAgree([positions, decisions!]) && Array.isArray(data?.controllers) ? (data.controllers as Record<string, unknown>[]).find(row => row.pair === pair) : undefined;
  const info = controller?.custom_info && typeof controller.custom_info === "object" && !Array.isArray(controller.custom_info) ? controller.custom_info as Record<string, unknown> : {};
  const decision = paperReadableDecision(candidates.filter(row => row.trading_pair === pair).sort((first, second) => Number(second.event_at_ms ?? 0) - Number(first.event_at_ms ?? 0))[0] ?? buyDecisionFromInfo(info, decisions?.source_at_ms));
  const staleTimes = [positions, executors].filter(read => paperReadState(read, now) === "stale").map(read => read?.source_at_ms ?? read?.generated_at_ms).filter((time): time is number => typeof time === "number").map(time => now - time > 30_000 ? time + 30_000 : time);
  const staleSince = staleTimes.length ? Math.min(...staleTimes) : null;
  return { position, executor, knownFlat, lastReportedFlat, staleSince, decision };
}

export function paperOrderCount(value: unknown, kind: "entry" | "exit"): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? `${value} ${value === 1 ? kind : kind === "entry" ? "entries" : "exits"}` : "Count not published";
}

export function paperReadiness(_owner: unknown) {
  return {
    production: "NOT_READY", live: "DISABLED", economics: "V5_NOT_SUPPORTED",
    openGates: [
      "P0 · Recovery with nonempty obligations: NOT_RUN in this dashboard",
      "P0 · Durable paper controls and protected exits: NOT_RUN in this dashboard",
      "P0 · Full route and screenshot qualification: NOT_RUN in this dashboard",
      "P0 · Continuous supervision and restore proof: NOT_RUN in this dashboard",
    ],
    gates: [
      { id: "recovery", priority: "P0", label: "Recovery with open obligations", status: "NOT_RUN", evidence: null, next: "Restore a copied nonempty wallet and prove protective exits survive." },
      { id: "controls", priority: "P0", label: "Durable paper controls", status: "NOT_RUN", evidence: null, next: "Bind owner acknowledgements and prove entry halt preserves exits." },
      { id: "qualification", priority: "P0", label: "Route and visual qualification", status: "NOT_RUN", evidence: null, next: "Attach reviewed evidence for every production route and state." },
      { id: "supervision", priority: "P0", label: "Supervision and restore", status: "NOT_RUN", evidence: null, next: "Attach continuous supervision and bounded restore proof." },
      { id: "economics", priority: "P1", label: "Historical economic support", status: "NOT_RUN", evidence: null, next: "V5 historical economic support is not connected to this dashboard." },
    ],
  };
}
