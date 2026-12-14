import { useQuery } from "@tanstack/react-query";
import { v5Api } from "./api";
import { ADVISOR_TASKS, advisorMatrix } from "./evidence-model.ts";
import { readState } from "./evidence-state.ts";
import { CellView, EvidenceNotice, GapLabel } from "./EvidenceState";
import { readWorkspace } from "./workspace-read";
import { fmtMs } from "./evidence-state.ts";
import "./evidence-view.css";

/**
 * Advisors per task (market_context, source_quality, decision_review): configured vs installed vs observed. These are
 * different denominators, not a funnel: counts are of the bounded history read only (at most five per task), and what no
 * owner counts (abstentions, suppressed, conflicting) is a named gap, never zero.
 */
export function AdvisorRolePanel() {
  const workspace = useQuery({ queryKey: ["v5-workspace"], queryFn: readWorkspace, retry: false, refetchInterval: 30_000 });
  // Fixed hook count: one query per checked-in task.
  const histories = [
    useQuery({ queryKey: ["v5-advisor-history", ADVISOR_TASKS[0]], queryFn: () => v5Api.advisorHistory(ADVISOR_TASKS[0]), retry: false }),
    useQuery({ queryKey: ["v5-advisor-history", ADVISOR_TASKS[1]], queryFn: () => v5Api.advisorHistory(ADVISOR_TASKS[1]), retry: false }),
    useQuery({ queryKey: ["v5-advisor-history", ADVISOR_TASKS[2]], queryFn: () => v5Api.advisorHistory(ADVISOR_TASKS[2]), retry: false }),
  ];
  const history = Object.fromEntries(ADVISOR_TASKS.map((task, index) => [task, (histories[index].data?.records ?? []) as unknown as Record<string, unknown>[]]));
  const rows = advisorMatrix(workspace.data as unknown as Record<string, unknown> | undefined, history);
  // A history that failed or has not arrived is unavailable, never "no report" or "0 of 0": the counts below would be a fabricated zero.
  const unavailable = (task: string): string | null => {
    const query = histories[ADVISOR_TASKS.indexOf(task as (typeof ADVISOR_TASKS)[number])];
    if (!query) return null;
    if (query.isError && !query.data) return `history unavailable (${query.error?.message ?? "read failed; no reason published"})`;
    if (query.isPending) return "history not read yet";
    return null;
  };
  const read = readState({ pending: workspace.isPending, failed: workspace.isError, hasData: Boolean(workspace.data), lastGoodAtMs: workspace.dataUpdatedAt || null, failedAtMs: workspace.errorUpdatedAt || null, reason: workspace.error?.message });
  return <section className="ev-card" aria-labelledby="ev-advisors-heading">
    <h2 id="ev-advisors-heading">Task coverage · V5 advisors · REPORTS ONLY</h2>
    <p className="ev-note">Advisors cannot approve or block orders. Configured = checked-in profile; installed = the owner's task profile; observed = what its latest results show. Counts below are of the history read (at most five reports per task), not of a day or a window.</p>
    <EvidenceNotice state={read} label="Advisor workspace read" onRetry={() => void workspace.refetch()} />
    {histories.map((query, index) => query.isError ? <EvidenceNotice key={ADVISOR_TASKS[index]} label={`${ADVISOR_TASKS[index]} report history`} onRetry={() => void query.refetch()}
      state={readState({ pending: false, failed: true, hasData: Boolean(query.data), lastGoodAtMs: query.dataUpdatedAt || null, failedAtMs: query.errorUpdatedAt || null, reason: query.error?.message })} /> : null)}
    <div className="ev-roles">{rows.map(row => { const missing = unavailable(row.task); return <article key={row.task} className="ev-role" aria-label={row.name}>
      <h3>{row.name} <code>{row.task}</code></h3>
      <dl className="ev-kv">
        <dt>Configured</dt><dd>{row.configured ? "in the checked-in profile" : "absent from the checked-in profile"}</dd>
        <dt>Installed</dt><dd><CellView cell={row.installed} /></dd>
        <dt>Observed</dt><dd>{missing ?? (row.counts.read ? `${row.counts.read} report(s) read` : "no report in this read")}</dd>
        <dt>Model requested</dt><dd><CellView cell={row.requestedModel} /></dd>
        <dt>Model observed</dt><dd><CellView cell={row.observedModel} /></dd>
        <dt>Last attempt</dt><dd>{missing ? "unavailable" : row.lastAttemptMs ? fmtMs(row.lastAttemptMs) : row.attemptAttribution === "not_published" ? <GapLabel id="U7" /> : "not this task"}</dd>
        <dt>Last accepted</dt><dd>{missing ? "unavailable" : row.lastAcceptedMs ? fmtMs(row.lastAcceptedMs) : `none among the ${row.counts.read} read`}</dd>
        <dt>Accepted</dt><dd>{missing ?? `${row.counts.accepted} of ${row.counts.read} read`}</dd>
        <dt>Late</dt><dd>{missing ?? `${row.counts.late} of ${row.counts.read} read`}</dd>
        <dt>Not accepted</dt><dd>{missing ?? `${row.counts.notAccepted} of ${row.counts.read} read`}</dd>
        <dt>Abstained</dt><dd><CellView cell={row.abstentions} /></dd>
        <dt>Suppressed or conflicting</dt><dd><CellView cell={row.suppressed} /></dd>
        <dt>Silence or skip reason</dt><dd><CellView cell={row.silence} /></dd>
      </dl>
    </article>; })}</div>
    <div className="ev-note">Helm: no advisor path · <GapLabel id="U14" /> (not silent, disabled or zero reports).</div>
  </section>;
}
