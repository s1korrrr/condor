import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { ownerTitleText, usdc } from "./format.mjs";
import type { RailLimit } from "./risk-limits";

const amount = (value: string | null) => value === null ? <span className="v5m-muted">not published</span> : <span title={ownerTitleText(value)}>{usdc(value)}</span>;

const columns: TableColumn<RailLimit>[] = [
  { id: "scope", header: "Controller", value: row => row.scope, size: 260, wrap: true },
  { id: "rail", header: "Rail", value: row => row.rail, size: 120 },
  { id: "use", header: "Used", value: row => row.use, sortAsDecimal: true, size: 150, cell: row => amount(row.use) },
  { id: "fraction", header: "Limit fraction", value: row => row.fraction, sortAsDecimal: true, size: 130,
    cell: row => row.fraction === null ? <span className="v5m-muted">not published</span> : <span title={ownerTitleText(row.fraction)}>{row.fraction}</span> },
  { id: "budget", header: "Budget", value: row => row.budget, sortAsDecimal: true, size: 150, cell: row => amount(row.budget) },
  { id: "limit", header: "Limit (fraction × budget)", value: row => row.limit, sortAsDecimal: true, size: 190, cell: row => amount(row.limit) },
  { id: "ratio", header: "Used of limit", value: row => row.usedOfLimit ? Number(row.usedOfLimit.value) : null, kind: "number", size: 130,
    cell: row => row.usedOfLimit ? <span title={ownerTitleText(row.usedOfLimit.exact)}>{row.usedOfLimit.value}%</span> : <span className="v5m-muted">—</span> },
  { id: "note", header: "Note", value: row => row.note ?? "", size: 260, wrap: true },
];

/** The owner's configured loss and drawdown limits against their use. Shows the values as published; it never judges them. */
export function RailLimitsTable({ rows, label }: { rows: RailLimit[]; label: string }) {
  if (!rows.length) return null;
  return <section className="paper-rail-limits" aria-label={label}>
    <p className="paper-caption">{label}: the owner's configured fraction of its budget against what it reports used. Shown as published, not judged.</p>
    <DataTable rows={rows} columns={columns} rowId={row => `${row.scope}:${row.kind}`} label={label} initialSort={{ id: "scope", desc: false }} pageSize={12} dense />
  </section>;
}
