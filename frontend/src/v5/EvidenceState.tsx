import type { ReactNode } from "react";
import { EVIDENCE_GAPS } from "./evidence-gaps.generated.ts";
import type { Badge, Cell } from "./evidence-model.ts";
import { FILL_TIERS, NO_VENUE_FILL, type FillTierKey } from "./evidence-model.ts";
import { fmtMs } from "./evidence-state.ts";
import type { ReadState } from "./evidence-state.ts";

/** A named gap: what is missing, its owner and the gap id. Never a blank, a zero or a green mark; the "Why?" text is not hover-only. */
export function GapLabel({ id }: { id: string }) {
  const gap = EVIDENCE_GAPS[id];
  if (!gap) throw new Error(`gap ${id} is not in the registry`);
  return <span className="ev-gap" data-gap={id}>
    <span className="ev-gap-text">{gap.text} · {gap.owner} {gap.id}</span>
    <details className="ev-why"><summary>Why?</summary><span>{gap.detail}</span></details>
  </span>;
}

/** A cell of the evidence model: a published value, or its gap. */
export function CellView({ cell }: { cell: Cell }) {
  return cell.kind === "gap" ? <GapLabel id={cell.id} /> : <span title={cell.title}>{cell.text}</span>;
}


/** State before values: loading, empty, error, retained or partial. Error is announced; the rest are polite. */
export function EvidenceNotice({ state, label, onRetry, children }: { state: ReadState; label: string; onRetry?: () => void; children?: ReactNode }) {
  if (state.kind === "ready") return null;
  const alert = state.kind === "error";
  return <div className={`ev-state ev-state--${state.kind}`} role={alert ? "alert" : "status"} data-state={state.kind}>
    <strong>{label}</strong>
    <span>{state.kind === "retained" ? <RetentionText state={state} /> : state.text}</span>
    {children}
    {(alert || state.kind === "retained") && onRetry && <button type="button" className="v5-button" onClick={onRetry}>Retry read</button>}
  </div>;
}

function RetentionText({ state }: { state: ReadState }) {
  const retained = state.retained;
  if (!retained) return <>{state.text}</>;
  return <>
    <b>Retained, not current</b>. Last good read {retained.lastGoodAtMs ? fmtMs(retained.lastGoodAtMs) : "time not recorded"} · failed {retained.failedAtMs ? fmtMs(retained.failedAtMs) : "time not recorded"} · {retained.reason}. Dependent totals and readiness are stale until the read recovers.
  </>;
}

/** One of the four independent checks. Text first, never one composite colour. */
export function GateBadge({ badge }: { badge: Badge }) {
  return <li className="ev-badge" data-state={badge.state} data-badge={badge.key}>
    <b>{badge.title}</b>
    <span>{badge.text}</span>
    {badge.reasons.length > 0 && <ul>{badge.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
  </li>;
}

/** The evidence tier of an amount, from validated paper provenance; with no tier it names the gap instead of defaulting. */
export function FillTierTag({ tier }: { tier: { tier: FillTierKey | null; label: string; gap: string | null } }) {
  if (tier.tier === null) return <span className="ev-tier" data-tier="unverified">Tier unverified · {tier.gap ? <GapLabel id={tier.gap} /> : null}</span>;
  return <span className="ev-tier" data-tier={tier.tier} title={NO_VENUE_FILL}>PAPER · {FILL_TIERS[tier.tier]}</span>;
}
