import { fmtMs } from "./evidence-state.ts";
import { useEffect, useRef } from "react";
import type { DecisionRecord } from "./decision-records.ts";
import { RUN_UNBOUND_TEXT } from "./decision-records.ts";
import { clockRows, gapCell } from "./evidence-model.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { CellView, FillTierTag, GapLabel } from "./EvidenceState";
import { StageChain } from "./StageChain";

const STAGES_FOR_REPLAY = ["Signal", "Advisor", "Control", "Order", "Result"] as const;

function ReplayPanel({ record }: { record: DecisionRecord }) {
  const originals = record.stages?.map(row => row.present ? (row.reason ?? "published") : row.noPath ? "No path" : "Unlinked") ?? [];
  return <section aria-label="Recorded evidence replay" className="ev-replay">
    <h3>Recorded evidence · read only</h3>
    <div><b>Replay unavailable</b> · no sealed episode and no per-decision digest · <GapLabel id="U20" /></div>
    <p className="ev-note">No model call. No order. No new market read. No simulated twin is shown and no digest is synthesized.</p>
    <p><b>First divergence</b> · {record.firstDivergence}</p>
    <table className="ev-table" aria-label="Original paper record against matched simulation">
      <thead><tr><th>Stage</th><th>Original paper record</th><th>Matched simulation</th></tr></thead>
      <tbody>{STAGES_FOR_REPLAY.map((name, index) => <tr key={name}>
        <th scope="row">{name}</th><td>{originals[index] ?? "Not published"}</td><td>Not bound · matched intent needs a decision ID (U1) and a sealed bundle (U20)</td>
      </tr>)}</tbody>
    </table>
  </section>;
}

/** Modal evidence for one record. Focus is contained, Escape closes only this layer, Left/Right step records, and focus returns to the row. */
export function EvidenceDrawer({ record, position, count, readAtMs, onClose, onStep }: {
  record: DecisionRecord; position: number; count: number; readAtMs: number | null; onClose: () => void; onStep: (delta: -1 | 1) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEscapeLayer(true, onClose);
  // Initial focus: the first enabled control inside the dialog, else the dialog itself, so the Tab trap always holds focus.
  useEffect(() => { const node = root.current; (node?.querySelector<HTMLElement>("button:not([disabled]), a[href], summary, input:not([disabled]), select:not([disabled])") ?? node)?.focus(); }, []);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        const items = [...node.querySelectorAll<HTMLElement>("button, a[href], summary, input, select, [tabindex]:not([tabindex='-1'])")].filter(item => !item.hasAttribute("disabled"));
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        return;
      }
      const target = event.target as HTMLElement | null;
      if (event.altKey || event.ctrlKey || event.metaKey || target?.closest("input, select, textarea")) return;
      if (event.key === "ArrowLeft") { event.preventDefault(); onStep(-1); }
      if (event.key === "ArrowRight") { event.preventDefault(); onStep(1); }
    };
    node.addEventListener("keydown", keydown);
    return () => node.removeEventListener("keydown", keydown);
  }, [onStep]);
  const ledger = clockRows({
    decisionAtMs: null,
    sourceAtMs: record.family === "order" ? record.clockMs : null,
    observedAtMs: record.family === "control" || record.family === "refusal" ? record.clockMs : null,
    readAtMs,
    // The record's one advisor clock is labelled as the clock it is; the other stays "not published".
    advisor: record.family === "report" ? { requestedAtMs: record.clockKind === "requested" ? record.clockMs : null, completedAtMs: record.clockKind === "completed" ? record.clockMs : null } : null,
  }, fmtMs);
  return <div className="ev-overlay">
    <div ref={root} className="ev-drawer" role="dialog" aria-modal="true" aria-labelledby="ev-drawer-title" tabIndex={-1}>
      <header className="ev-drawer-head">
        <h2 id="ev-drawer-title">{record.lane} · {record.family} · {record.asset ?? "no asset published"}</h2>
        <div className="ev-toolbar">
          <button type="button" className="v5-button" onClick={() => onStep(-1)} disabled={position <= 0}>Previous</button>
          <span aria-live="polite">{position + 1} of {count} returned</span>
          <button type="button" className="v5-button" onClick={() => onStep(1)} disabled={position >= count - 1}>Next</button>
          <button type="button" className="v5-button" onClick={onClose}>Close</button>
        </div>
      </header>
      <p><b>{record.outcome}</b>{record.reason ? ` · ${record.reason}` : ""}</p>
      <dl className="ev-kv">
        <dt>Record id</dt><dd>{record.id ? <code>{record.id}</code> : <GapLabel id="U1" />}</dd>
        <dt>Source</dt><dd>{record.source}</dd>
        <dt>Run or session</dt><dd>{RUN_UNBOUND_TEXT}</dd>
        {record.amount && <><dt>Amount</dt><dd>{record.amount}</dd></>}
        {!record.fillTier && record.fillNote && record.family === "order" && <><dt>Evidence tier</dt><dd>{record.fillNote}</dd></>}
        {record.withheld && <><dt>Withheld</dt><dd>Report History's rule applies: this report's advice, status and unreliable times are not shown.</dd></>}
        {record.fillTier && record.family === "order" && <><dt>Evidence tier</dt><dd><FillTierTag tier={record.fillTier} /> <span className="ev-note">Not a venue execution. Queue priority not verified. No venue-confirmed fill exists in either lane.</span></dd></>}
      </dl>
      <section aria-label="Clock ledger"><h3>Clock ledger</h3>
        <table className="ev-table"><tbody>{ledger.map(row => <tr key={row.key}><th scope="row">{row.label}</th><td><CellView cell={row.cell} /></td></tr>)}</tbody></table>
        <p className="ev-note">Clock basis of this record: {record.clockBasis}. The dashboard read time is never a decision time.</p>
      </section>
      <section aria-label="Stage chain"><h3>Stages</h3>{record.stages ? <StageChain rows={record.stages} firstDivergence={record.firstDivergence} /> : <div><CellView cell={gapCell("U1")} /></div>}</section>
      <ReplayPanel record={record} />
    </div>
  </div>;
}
