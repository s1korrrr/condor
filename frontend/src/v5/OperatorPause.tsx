import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { utcExact } from "./shown.mjs";
import { paperAge } from "./snapshot-presentation";
import { acknowledgementRows, type AckRow, type PauseGroup } from "./operator-pause";
import type { PaperRead } from "./contracts";

const words = (value: string) => value.replaceAll("_", " ");

/** "2026-12-01 11:32:36.269 UTC · 10d 4h ago", or why there is no time. */
function since(ms: number | null, now: number): string {
  const exact = utcExact(ms);
  if (ms === null || !exact) return "start time not published";
  return `${exact.replace(/Z?$/, "")} UTC${ms <= now ? ` · ${paperAge(now - ms)} ago` : ""}`;
}

const columns = (now: number): TableColumn<AckRow>[] => [
  { id: "time", header: "Time (UTC)", value: row => row.atMs, kind: "number", size: 260,
    cell: row => row.atMs === null ? "time not published" : `${(utcExact(row.atMs) ?? "").replace(/Z?$/, "")}${row.timeBasis === "observed" ? " (observed)" : ""}`,
    title: row => row.atMs !== null && row.atMs <= now ? `${paperAge(now - row.atMs)} ago` : undefined },
  { id: "command", header: "Command", value: row => `${row.action} ${row.commandId}`, size: 420, wrap: true,
    cell: row => <><strong>{words(row.action)}</strong> · <code>{row.commandId}</code></> },
  { id: "status", header: "Status", value: row => row.status, size: 120,
    className: row => row.status === "applied" ? undefined : "is-down" },
  { id: "detail", header: "Owner detail", value: row => row.error ?? "", size: 380, wrap: true,
    cell: row => row.error ?? <span className="v5m-muted">—</span> },
  { id: "sequence", header: "Owner sequence", value: row => row.sequence, kind: "number", size: 130 },
];

/**
 * The operator buy pause with its reason, start and command id, and the owner's acknowledgements of every pause or
 * resume command. Read-only: it shows what the owner published and sends nothing.
 */
export function OperatorPausePanel({ groups, risk, now, retained = false }: { groups: PauseGroup[]; risk?: PaperRead; now: number; retained?: boolean }) {
  // The owner's own time for the risk read the pause comes from: when the pause was last observed.
  const past = (group: PauseGroup) => retained || group.current === false;
  const observedAt = typeof risk?.source_at_ms === "number" ? risk.source_at_ms : typeof risk?.generated_at_ms === "number" ? risk.generated_at_ms : null;
  const acknowledgements = acknowledgementRows(risk);
  if (!groups.length && !acknowledgements?.rows.length) return null;
  const rejected = acknowledgements?.rows.filter(row => row.status === "rejected").length ?? 0;
  return <section className="paper-section paper-operator-pause" aria-label="Operator pause">
    <div className="paper-section-heading"><h2>Operator pause</h2></div>
    {groups.map((group, index) => <article className="paper-pair" key={index}>
      <p>{past(group) ? <><strong>Buying was paused by an operator when last observed</strong> · {retained ? "retained owner snapshot" : "owner snapshot that is no longer current"}, not current</> : <strong>Buying is paused by an operator</strong>}{group.controllers.length ? ` for ${group.controllers.length} controller${group.controllers.length === 1 ? "" : "s"}` : ""}.</p>
      <dl className="paper-detail">
        <dt>Reason</dt><dd>{group.reason ?? "reason not published"}</dd>
        <dt>Paused since</dt><dd>{since(group.sinceMs, now)}</dd>
        {past(group) && <><dt>Last observed</dt><dd>{observedAt === null ? "observation time not published" : since(observedAt, now)}</dd></>}
        <dt>Command id</dt><dd>{group.commandId ? <code>{group.commandId}</code> : "command id not published"}</dd>
        {group.controllers.length > 0 && <><dt>Controllers</dt><dd>{group.controllers.join(", ")}</dd></>}
      </dl>
    </article>)}
    {acknowledgements ? acknowledgements.rows.length ? <>
      <p className="paper-caption">Owner acknowledgements of pause and resume commands · {acknowledgements.total} in total{rejected ? ` · ${rejected} rejected` : ""} · newest first{acknowledgements.total > acknowledgements.rows.length ? ` · newest ${acknowledgements.rows.length} shown` : ""}.</p>
      <DataTable rows={acknowledgements.rows} columns={columns(now)} rowId={row => row.id} label="Owner command acknowledgements" initialSort={{ id: "time", desc: true }} pageSize={20} dense exportName="owner-acknowledgements" />
    </> : <p className="paper-caption">The owner published no command acknowledgements.</p>
      : <p className="paper-caption">The owner did not publish its command acknowledgements in this read.</p>}
  </section>;
}
