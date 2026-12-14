/** Pure display models for the Helm page: its executors (entries and exits) and the inputs behind its decisions. */
import { utcExact } from "./shown.mjs";

/** What backs `submitted`: the first rule that decided it, the first valid order id and the published submission time. */
export type HelmSubmittedBasis = {
  basis: "order_id" | "submission_time" | "order_ids" | "flag" | null;
  /** The entry lifecycle's own order id. */
  order_id: string | null;
  order_id_unusable?: boolean;
  /** The first valid id of the executor's order list: entry or exit, tied to no time. */
  listed_order_id?: string | null;
  submitted_at: number | null;
  submitted_at_unusable?: boolean;
};

export type HelmExecutor = {
  id: string | null; pair: string | null; state: string | null; lifecycle: string | null; submitted: boolean | null; close_type: string | null;
  opened_at: number | null; closed_at: number | null; entry_price: number | string | null; amount: number | string | null;
  filled_quote: number | string | null; fees: number | string | null; pnl: number | string | null; active: boolean | null;
  policy?: string | null; stop_reason?: string | null; submission_at?: number | null; deadline_at?: number | null; terminal_observed_at?: number | null;
  fill_tier?: string | null; fill_tier_label?: string | null; submitted_basis?: HelmSubmittedBasis | null;
};
/** The published executor list: `complete` is false (with `incomplete` reasons) when any report had no list or any row was unusable. */
export type HelmExecutors = { total: number; published?: number; returned?: number; rows: HelmExecutor[]; complete?: boolean; incomplete?: string[] };
/** One page of `GET /api/v5/helm/executors`: every row the owner published, newest first by (opened_at, id), with a stable cursor. */
export type HelmExecutorPage = { state: string; reason: string; bot: string | null; generated_at?: number; executors: (HelmExecutors & { published: number; returned: number; next_cursor: string | null; in_window: number; untimed: number; windowed: boolean; withheld: number; ordering: string }) | null };
export type HelmInputs = {
  missing: string[];
  /** Faults the owner published that this page could not read (identity_hold, helm_fault, fault, recovery.fault). */
  unreadable?: string[];
  admission: { execution_capable: boolean | null; admitted: number | null; denied: number | null; reasons: string[] | null; target_sha256: string | null } | null;
  target: { status: string | null; sha256: string | null; requested_quote: number | string | null } | null;
  grants: { baseline: number | string | null; helm: number | string | null; unavailable: string | null } | null;
  portfolio: { reason: string | null; hold: string | null; denied_reasons: string[] | null } | null;
  identity_hold: string | null; helm_fault: string | null; fault: string | null;
  recovery: { fault: string | null; row_holds: number | string | null; quarantined_orders: number | string | null } | null;
};

const words = (value: string) => value.replaceAll("_", " ");

/** What a close type means for a Helm entry, in plain words. A code this table does not know is shown as published. */
const CLOSE_WORDS: Record<string, string> = {
  EXPIRED: "Unfilled: the entry bid expired",
  TRAILING_STOP: "Sold by the trailing stop",
  TAKE_PROFIT: "Sold at the profit target",
  STOP_LOSS: "Sold at the stop loss",
  TIME_LIMIT: "Closed by the time limit",
  EARLY_STOP: "Stopped early",
  INSUFFICIENT_BALANCE: "Closed: not enough balance",
  FAILED: "Failed",
  COMPLETED: "Completed",
  POSITION_HOLD: "Closed into a held bag (the filled part is kept)",
};
/**
 * The owner sets EXPIRED (close type 4, lifecycle ended_no_fill) both for a resting bid that ran out of time and for an
 * entry that was stopped before any order was submitted. Only a published order id, submission time or order list makes
 * it "an unfilled bid"; otherwise it says no bid was placed, and when the row does not say, it says that.
 */
export function helmCloseWords(closeType: string | null, active: boolean | null, submitted: boolean | null = null): string {
  if (closeType === "EXPIRED") return submitted === true ? CLOSE_WORDS.EXPIRED : submitted === false ? "Ended before a bid was placed" : "Expired; whether a bid was placed is not published";
  if (closeType === null) return active === true ? "Still open" : active === false ? "Closed, close type not published" : "Close type not published";
  return CLOSE_WORDS[closeType] ?? `Close type ${closeType} (code shown as published)`;
}

/** An epoch-seconds time as `YYYY-MM-DD HH:MM:SS UTC` (the existing Helm table format); null when absent or unusable. */
export function helmTime(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number") return null;
  const exact = utcExact(seconds * 1000);
  return exact === null ? null : `${exact.replace(/\.\d+Z$/, "").replace(/Z$/, "")} UTC`;
}

/** An executor id shown the way the Helm table shows ids: its first 12 characters, then an ellipsis when longer. */
const shortId = (id: string) => id.length > 12 ? `${id.slice(0, 12)}…` : id;

/**
 * What the owner published behind "Unfilled: the entry bid expired", in plain words, so a reader can check the claim.
 * Only the expired-bid outcome (EXPIRED with a bid evidenced) has one; every other outcome returns null. Each fact is
 * shown on its own, from its own source, and never joined to another: an id from the executor's order list (entry or
 * exit orders) is not the entry order and is not tied to the submission time. A value the owner published but that is
 * unusable is said to be unusable, not unpublished. Nothing is invented.
 */
export function helmBidEvidence(row: Pick<HelmExecutor, "close_type" | "submitted"> & { submitted_basis?: HelmSubmittedBasis | null }): string | null {
  if (row.close_type !== "EXPIRED" || row.submitted !== true) return null;
  const basis = row.submitted_basis;
  if (!basis || basis.basis === null) return "the basis for this bid is not published in this status";
  const at = helmTime(basis.submitted_at);
  const parts = [
    basis.order_id ? `bid order ${shortId(basis.order_id)}` : basis.order_id_unusable ? "entry order id published but unusable" : "entry order id not published",
    at !== null ? `submitted ${at}` : basis.submitted_at_unusable ? "submission time published but unusable" : "submission time not published",
  ];
  if (!basis.order_id && basis.listed_order_id) parts.push(`order list holds ${shortId(basis.listed_order_id)} (entry or exit order, not tied to that time)`);
  if (basis.basis === "flag") parts.push("the engine flags the bid as placed");
  return parts.join(" · ");
}

const STATE_WORDS: Record<string, string> = { RUNNING: "Open", TERMINATED: "Closed", NOT_STARTED: "Not started", SHUTTING_DOWN: "Closing" };
export const helmStateWords = (state: string | null) => state === null ? "not published" : STATE_WORDS[state] ?? state;
export const helmLifecycleWords = (lifecycle: string | null) => lifecycle === null ? "—" : words(lifecycle);

/** The three zero-looking spellings the owner uses for none. */
const isZero = (value: unknown) => value === 0 || typeof value === "string" && /^-?0+(?:\.0+)?$/.test(value);

export type InputLine = { label: string; value: string; title?: string; tone?: "ok" | "warn" };

const short = (hash: string | null) => hash === null ? null : hash.length > 14 ? `${hash.slice(0, 12)}…` : hash;
const list = (items: string[] | null, none: string) => items === null ? "not published" : items.length ? items.join("; ") : none;

/**
 * The Helm decision inputs as short lines. "None" is only said when the owner published an empty or null value; a
 * field it never published says "not published".
 */
export function helmInputLines(inputs: HelmInputs | null | undefined, adaptiveActions: string | null | undefined): InputLine[] {
  if (!inputs) return [{ label: "Decision inputs", value: "Helm did not publish its decision inputs in this status." }];
  const missing = new Set(inputs.missing);
  const unreadable = new Set(inputs.unreadable ?? []);
  const lines: InputLine[] = [];
  const grants = inputs.grants;
  if (grants === null) lines.push({ label: "Grants", value: unreadable.has("grants") ? "unreadable" : missing.has("grants") ? "not published" : "none published" });
  else if (grants.unavailable) lines.push({ label: "Grants", value: `unavailable: ${grants.unavailable}`, tone: "warn" });
  else if (isZero(grants.helm)) {
    lines.push({
      label: "Grants",
      value: `No Helm grant (adaptive actions ${adaptiveActions ? words(adaptiveActions) : "state not published"}${adaptiveActions === "off" ? ", by design" : ""}) · baseline grants ${grants.baseline ?? "not published"}`,
    });
  } else lines.push({ label: "Grants", value: `Helm grants ${grants.helm ?? "not published"} · baseline grants ${grants.baseline ?? "not published"}` });
  const admission = inputs.admission;
  lines.push({
    label: "Admission",
    value: admission === null ? (unreadable.has("admission") ? "unreadable" : missing.has("admission") ? "not published" : "no admission published")
      : `${admission.execution_capable === true ? "execution capable" : admission.execution_capable === false ? "not execution capable" : "capability not published"} · admitted ${admission.admitted ?? "not published"} · denied ${admission.denied ?? "not published"} · reasons: ${list(admission.reasons, "none")}`,
    tone: admission && ((admission.denied ?? 0) > 0 || (admission.reasons?.length ?? 0) > 0) ? "warn" : undefined,
  });
  const target = inputs.target;
  lines.push({
    label: "Target",
    value: target === null ? (unreadable.has("target") ? "unreadable" : missing.has("target") ? "not published" : "no target published")
      : `${target.status ?? "status not published"} · requested quote ${target.requested_quote ?? "not published"}${target.sha256 ? ` · id ${short(target.sha256)}` : ""}`,
    title: target?.sha256 ?? undefined,
  });
  const portfolio = inputs.portfolio;
  lines.push({
    label: "Portfolio",
    value: portfolio === null ? (unreadable.has("portfolio") ? "unreadable" : missing.has("portfolio") ? "not published" : "no portfolio state published")
      : `Last admission check: ${portfolio.reason ? words(portfolio.reason) : "reason not published"}${portfolio.hold ? ` · hold: ${portfolio.hold}` : ""} · denied reasons: ${list(portfolio.denied_reasons, "none")}`,
    tone: portfolio && (portfolio.denied_reasons?.length ?? 0) > 0 ? "warn" : undefined,
  });
  const single = (label: string, key: "identity_hold" | "helm_fault" | "fault", value: string | null) => lines.push({
    label, value: value ?? (unreadable.has(key) ? "fault present (unreadable)" : missing.has(key) ? "not published" : "none"), tone: value || unreadable.has(key) ? "warn" : undefined,
  });
  single("Identity hold", "identity_hold", inputs.identity_hold);
  single("Helm fault", "helm_fault", inputs.helm_fault);
  single("Controller fault", "fault", inputs.fault);
  const recovery = inputs.recovery;
  lines.push({
    label: "Recovery",
    value: recovery === null ? (unreadable.has("recovery") ? "unreadable" : missing.has("recovery") ? "not published" : "none published")
      : `${recovery.fault ? `fault: ${recovery.fault}` : unreadable.has("recovery.fault") ? "fault present (unreadable)" : missing.has("recovery.fault") ? "fault not published" : "no fault"} · row holds ${recovery.row_holds ?? "not published"} · quarantined orders ${recovery.quarantined_orders ?? "not published"}`,
    tone: unreadable.has("recovery") || recovery && (recovery.fault || unreadable.has("recovery.fault") || missing.has("recovery.fault") || !isZero(recovery.row_holds) || !isZero(recovery.quarantined_orders)) ? "warn" : undefined,
  });
  return lines;
}
