import type { MoneyRow } from "./money-model.mjs";
import { utcExact } from "./shown.mjs";

export function HelmMoneyEvidence({ newest, withValues }: { newest: MoneyRow | null; withValues: MoneyRow | null }) {
  const row = withValues;
  return <>
    {newest?.gap && <p className="v5m-hint" role="note">Latest gap at {utcExact(newest.at_ms)}: {newest.gap.replaceAll("_", " ").toLowerCase()}.</p>}
    {row && <>
      <p className="v5m-hint">{newest?.gap ? "Last good amounts" : "Amounts"} sampled at {utcExact(row.at_ms)} · Helm status {utcExact(row.valued_at_ms) ?? "time unavailable"} · run {row.session_id ?? "unknown"}.</p>
      <p className="v5m-hint">Report-wide P&amp;L, not just recovery bags. Realized includes paid fees even on open inventory.</p>
      <details className="v5m-hint"><summary>Exact record · as sent</summary>
        <pre>Realized: {row.realized ?? "not published"}{"\n"}Unrealized: {row.unrealized ?? "not published"}</pre>
      </details>
    </>}
  </>;
}
