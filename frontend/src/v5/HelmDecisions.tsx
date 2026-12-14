import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { ownerTitleText, price, quantity, usdc, pnl } from "./format.mjs";
import { helmBidEvidence, helmCloseWords, helmInputLines, helmTime, helmLifecycleWords, helmStateWords, type HelmExecutor, type HelmExecutors, type HelmInputs } from "./helm-decisions";

const time = (seconds: number | null) => helmTime(seconds) ?? "—";
const exact = (value: number | string | null) => value === null ? undefined : ownerTitleText(String(value));
const money = (value: number | string | null) => value === null ? <span className="v5m-muted">not published</span> : <span title={exact(value)}>{usdc(String(value))}</span>;

const columns: TableColumn<HelmExecutor>[] = [
  { id: "opened", header: "Opened (UTC)", value: row => row.opened_at, kind: "number", size: 190, cell: row => time(row.opened_at) },
  { id: "pair", header: "Pair", value: row => row.pair ?? "", size: 100 },
  { id: "state", header: "State", value: row => helmStateWords(row.state), size: 90 },
  { id: "ended", header: "How it ended", value: row => helmCloseWords(row.close_type, row.active, row.submitted ?? null), size: 290, wrap: true,
    cell: row => {
      const evidence = helmBidEvidence(row);
      return <>{helmCloseWords(row.close_type, row.active, row.submitted ?? null)}{evidence && <small className="v5m-muted" data-bid-evidence> · {evidence}</small>}</>;
    } },
  { id: "lifecycle", header: "Entry order", value: row => helmLifecycleWords(row.lifecycle), size: 140 },
  { id: "price", header: "Entry price", value: row => row.entry_price === null ? null : String(row.entry_price), sortAsDecimal: true, size: 120,
    cell: row => row.entry_price === null ? <span className="v5m-muted">not published</span> : <span title={exact(row.entry_price)}>{price(String(row.entry_price))}</span> },
  { id: "amount", header: "Amount", value: row => row.amount === null ? null : String(row.amount), sortAsDecimal: true, size: 120,
    cell: row => row.amount === null ? <span className="v5m-muted">not published</span> : <span title={exact(row.amount)}>{quantity(String(row.amount))}</span> },
  { id: "filled", header: "Filled (USDC)", value: row => row.filled_quote === null ? null : String(row.filled_quote), sortAsDecimal: true, size: 130, cell: row => money(row.filled_quote) },
  { id: "fees", header: "Fees (USDC)", value: row => row.fees === null ? null : String(row.fees), sortAsDecimal: true, size: 120, cell: row => money(row.fees) },
  { id: "pnl", header: "P&L (USDC)", value: row => row.pnl === null ? null : String(row.pnl), sortAsDecimal: true, size: 120,
    cell: row => row.pnl === null ? <span className="v5m-muted">not published</span> : <span title={exact(row.pnl)} className={`is-${pnl(String(row.pnl)).tone}`}>{pnl(String(row.pnl)).text}</span> },
  { id: "closed", header: "Closed (UTC)", value: row => row.closed_at, kind: "number", size: 190, cell: row => time(row.closed_at) },
  { id: "id", header: "Executor id", value: row => row.id ?? "", size: 220, cell: row => row.id ? <code title={row.id}>{row.id.slice(0, 12)}…</code> : "—" },
];

const INCOMPLETE_WORDS: Record<string, string> = {
  report_without_list: "a native report has no executor list",
  row_not_an_object: "an executor row could not be read",
  reports_over_cap: "more native reports than are read",
};

/** Every Helm entry bid, fill and exit the runtime published, newest first. Read-only. */
export function HelmExecutorsTable({ executors }: { executors: HelmExecutors | null | undefined }) {
  if (!executors) return <p className="v5m-hint">Helm did not publish its executors in this status.</p>;
  const reasons = (executors.incomplete ?? []).map(code => INCOMPLETE_WORDS[code] ?? code).join("; ");
  const partial = executors.complete === false;
  if (!executors.rows.length) return <p className="v5m-hint">{partial ? `Helm published an incomplete executor list (${reasons}); no executor row could be read, so the count is not known.` : "Helm published an empty executor list: it has no executors in this status."}</p>;
  const unfilled = executors.rows.filter(row => row.close_type === "EXPIRED" && row.submitted === true).length;
  const noBid = executors.rows.filter(row => row.close_type === "EXPIRED" && row.submitted === false).length;
  return <>
    <p className="v5m-hint" role="note">{partial ? `Newest ${executors.rows.length} of at least ${executors.total} executors readable (incomplete list: ${reasons})` : executors.rows.length === executors.total ? `${executors.total} executor${executors.total === 1 ? "" : "s"}` : `Newest ${executors.rows.length} of ${executors.total} executors`} · {executors.rows.filter(row => row.active === true).length} open · {unfilled} unfilled bid{unfilled === 1 ? "" : "s"} expired{noBid > 0 && ` · ${noBid} ended before a bid was placed`}. An unfilled bid is an entry order the owner placed (it shows an order id or a submission time) that expired without a fill.</p>
    <div className="v5m-card v5m-helm-executors"><DataTable rows={executors.rows} columns={columns} rowId={(row, index) => row.id ?? `row-${index}`} label="Helm executors" initialSort={{ id: "opened", desc: true }} pageSize={15} dense exportName="helm-executors" /></div>
  </>;
}

/** The grants, admission, target and fault inputs behind Helm's decisions, as short lines. */
export function HelmInputsList({ inputs, adaptiveActions }: { inputs: HelmInputs | null | undefined; adaptiveActions: string | null | undefined }) {
  const lines = helmInputLines(inputs, adaptiveActions);
  return <dl className="v5m-helm-inputs">{lines.map(line => <div key={line.label}><dt>{line.label}</dt><dd title={ownerTitleText(line.title)} className={line.tone === "warn" ? "is-warn" : undefined}>{line.value}</dd></div>)}</dl>;
}
