import { fmtMs } from "./evidence-state.ts";
import { STAGES } from "./evidence-model.ts";
import type { StageRow } from "./evidence-model.ts";
import { stageWords } from "./decision-records.ts";
import { GapLabel } from "./EvidenceState";

/**
 * The five stages of one record. A stage joins its predecessor only by a published id; the first stage that cannot be
 * joined says so with its gap. "Other current context" never appears here.
 */
export function StageChain({ rows, firstDivergence }: { rows: StageRow[]; firstDivergence: string }) {
  return <div className="ev-chain">
    <ol aria-label="Decision stages">
      {rows.map((row, index) => <li key={row.key} className="ev-stage" data-join={row.join} data-present={row.present}>
        <span className="ev-stage-name">{index + 1} {STAGES[index].label}</span>
        <dl>
          <dt>State</dt><dd>{stageWords(row)}</dd>
          <dt>Clock</dt><dd>{row.clockMs !== null ? fmtMs(row.clockMs) : row.present ? "clock not published" : "none"}</dd>
          {row.amount && <><dt>Amount</dt><dd>{row.amount}</dd></>}
          {row.reason && <><dt>Reason</dt><dd>{row.reason}</dd></>}
          {row.link && <><dt>Record</dt><dd><code>{row.link}</code></dd></>}
          {row.join === "missing" && row.joinGap && <><dt>Link</dt><dd><GapLabel id={row.joinGap} /></dd></>}
        </dl>
      </li>)}
    </ol>
    <p className="ev-first" role="note"><b>First divergence</b> · {firstDivergence}</p>
  </div>;
}
