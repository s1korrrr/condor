import { fmtMs } from "./evidence-state.ts";
import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import type { Badge } from "./evidence-model.ts";
import { EvidenceNotice, GapLabel, GateBadge } from "./EvidenceState";
import type { ReadState } from "./evidence-state.ts";

export interface LaneSummaryProps {
  lane: "V5" | "Helm";
  /** The first line: a current observation, never an inferred last trade. */
  headline: string;
  detail?: ReactNode;
  statusAtMs: number | null;
  nowMs: number;
  identity: { label: string; value: string | null }[];
  /** Separate activity has no causal connector to the headline. */
  activity: string;
  advisor: ReactNode;
  badges: Badge[];
  read: ReadState;
  onRetry?: () => void;
  inspect: { to: string; label: string };
  decisionsTo: string;
}

/**
 * One lane of the Fleet comparison, in the fixed reading order: what and why, what followed, when and which version, four
 * independent checks, next inspection. No overall traffic light and no profit figure.
 */
export function LaneSummary(props: LaneSummaryProps) {
  const rawAge = props.statusAtMs === null ? null : Math.round((props.nowMs - props.statusAtMs) / 1000);
  const ahead = rawAge !== null && rawAge < 0;
  const age = rawAge === null || ahead ? null : rawAge;
  return <article className="ev-lane-card" aria-labelledby={`ev-lane-${props.lane}`} data-lane={props.lane}>
    <h2 id={`ev-lane-${props.lane}`}>{props.lane} · PAPER</h2>
    <EvidenceNotice state={props.read} label={`${props.lane} status read`} onRetry={props.onRetry} />
    <p><strong>{props.headline}</strong></p>
    {props.detail && <div className="ev-note">{props.detail}</div>}
    <div className="ev-note">Effect: unlinked · <GapLabel id="U1" /></div>
    <p className="ev-note">{props.statusAtMs === null ? "Status time not published" : `Status ${fmtMs(props.statusAtMs)}${ahead ? " · ahead of this read" : age !== null ? ` · ${age} s ago` : ""}`}</p>
    <div className="ev-note"><GapLabel id="U18" /></div>
    <dl className="ev-kv">{props.identity.map(item => <div key={item.label} style={{ display: "contents" }}><dt>{item.label}</dt><dd>{item.value ?? "not published"}</dd></div>)}
      <dt>Decision session</dt><dd><GapLabel id="U1" /></dd></dl>
    <ul className="ev-badges" aria-label={`${props.lane} independent checks`}>{props.badges.map(badge => <GateBadge key={badge.key} badge={badge} />)}</ul>
    <p className="ev-note">Separate activity: {props.activity}</p>
    <div className="ev-note">Advisor: {props.advisor}</div>
    <p><Link className="v5-text-link" to={props.inspect.to}>{props.inspect.label} →</Link> · <Link className="v5-text-link" to={props.decisionsTo}>Records for {props.lane} →</Link></p>
    <div className="ev-note">Acceptance check not published · <GapLabel id="U22" /></div>
  </article>;
}
