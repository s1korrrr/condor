import type { PaperRead } from './contracts';
import { usePaperObservation } from './usePaperObservation';
import { paperJournalCondition } from './paper-journal';
import { OwnerCode } from './OwnerCode';

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const condition = (value: unknown) => typeof value === 'boolean' ? String(value) : 'unavailable';
const plain = (budget: Record<string, unknown>) => [
  budget.journal_evidence_held === true ? 'Journal evidence is held back' : budget.journal_evidence_held === false ? 'Journal evidence is not held back' : null,
  budget.native_execution_continues === true ? 'native execution continues' : budget.native_execution_continues === false ? 'native execution is not continuing' : null,
].filter(Boolean).join(' · ');

const grouped = (value: number) => value.toLocaleString('en-US');

/** `compact` folds the whole condition behind one summary line (cross-page notice); the default is the full section. */
export function OwnerJournalCondition({ status, snapshotLabel, compact = false }: { status?: PaperRead; snapshotLabel: string; compact?: boolean }) {
  const journal = paperJournalCondition(status);
  if (!journal) return null;
  const {budget, state, diagnostic} = journal;
  const used = count(budget.post_transition_bytes), limit = count(budget.limit_bytes);
  const legacy = count(budget.legacy_segment_count), post = count(budget.post_transition_segment_count);
  const segmentLimit = count(budget.reader_segment_limit);
  const detail = <>
    <p>{status?.reason ? <OwnerCode code={status.reason} /> : 'Owner journal condition'} · {state ?? 'Budget detail unavailable'}</p>
    {diagnostic && <p><OwnerCode code={diagnostic} /></p>}
    <p>Owner status: {status?.state} · {snapshotLabel}</p>
    {plain(budget) && <p>{plain(budget)}</p>}
    <p><small className="owner-code">journal_evidence_held: {condition(budget.journal_evidence_held)} · native_execution_continues: {condition(budget.native_execution_continues)}</small></p>
    <p>Post-transition growth: {used !== null && limit !== null ? `${used} / ${limit} bytes` : 'Unavailable'} · Active chain: {legacy !== null && post !== null && segmentLimit !== null ? `${legacy + post} / ${segmentLimit} segments` : 'Unavailable'}</p>
    <p>These are owner-reported conditions from this snapshot, not current execution or readiness proof. Evidence collection and native execution are separate. No dashboard action can archive evidence or activate trading.</p>
  </>;
  if (compact) {
    // One line from the same owner fields as the details; a value the owner did not report says so. The owner's reason
    // code and the snapshot it comes from stay in the visible line, so a confirmed fault or a retained/stale snapshot is
    // never hidden behind Details. The alert role sits on a wrapper: <details> keeps its native disclosure role.
    const held = budget.journal_evidence_held === true ? 'V5 paper journal evidence held' : budget.journal_evidence_held === false ? 'V5 paper journal evidence not held' : 'V5 paper journal evidence: held state unavailable';
    const chain = legacy !== null && post !== null && segmentLimit !== null ? `chain ${grouped(legacy + post)} / ${grouped(segmentLimit)} segments` : 'chain unavailable';
    const native = budget.native_execution_continues === true ? 'native execution continues' : budget.native_execution_continues === false ? 'native execution is not continuing' : 'native execution unavailable';
    return <div className="v5-panel v5-journal-compact" role="alert" aria-label="Owner journal evidence condition">
      <details>
        <summary>{status?.reason ? <OwnerCode code={status.reason} /> : 'Owner journal condition'} · {state ?? 'budget detail unavailable'}{diagnostic && <> · <OwnerCode code={diagnostic} /></>} · {held} · {chain} · {native} · as reported in {snapshotLabel}, not current proof · Details</summary>
        {detail}
      </details>
    </div>;
  }
  return <section className="v5-panel" role="alert" aria-label="Owner journal evidence condition">
    <h2>Paper journal evidence held</h2>
    {detail}
  </section>;
}

export function PaperJournalNotice({ bot }: { bot: string }) {
  const observation = usePaperObservation(bot);
  return <OwnerJournalCondition status={observation.journalStatus} snapshotLabel={observation.journalSnapshotLabel ?? observation.snapshot?.label ?? `${observation.summary.label}: ${observation.summary.reason}`} compact />;
}
