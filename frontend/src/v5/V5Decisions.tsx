import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { v5Api } from "./api";
import { ADVISOR_TASKS, stepIndex } from "./evidence-model.ts";
import { coverage, executorRecord, exportRecords, filterRecords, FULL_WINDOW_UNAVAILABLE, helmRefusalRecord, NO_FILTERS, orderRecords, reportRecord, v5ControlRecord, type DecisionRecord, type Filters } from "./decision-records.ts";
import { readExecutorPage } from "./evidence-api";
import { readState, worstState } from "./evidence-state.ts";
import { acknowledgementRows } from "./operator-pause";
import { EvidenceDrawer } from "./EvidenceDrawer";
import { EvidenceNotice, GapLabel } from "./EvidenceState";
import { StageChain } from "./StageChain";
import { readHelm } from "./V5Helm";
import { usePaperObservation } from "./usePaperObservation";
import { fmtMs } from "./evidence-state.ts";
import "./evidence-view.css";

function download(name: string, mime: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: `${mime};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url; link.download = name; link.click();
  URL.revokeObjectURL(url);
}

/**
 * Decisions: separate owner records of both lanes on one inspection surface. Ordered by (owner event clock, stable id);
 * unclocked records are listed apart. Nothing is joined by time, and every stage the owner does not link says so.
 */
/** One record per key: the same request read twice (for instance under two task histories) is one record, never two rows. */
function uniqueByKey(records: DecisionRecord[]): DecisionRecord[] {
  const seen = new Set<string>();
  return records.filter(record => !seen.has(record.key) && (seen.add(record.key), true));
}

export function V5Decisions() {
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, retry: false });
  const bot = profile.isError ? undefined : profile.data?.readiness.paper_owner?.bot_name;
  const helm = useQuery({ queryKey: ["v5-helm"], queryFn: readHelm, retry: false, refetchInterval: 15_000 });
  const executors = useInfiniteQuery({
    queryKey: ["v5-helm-executors"], initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => readExecutorPage(pageParam, null, null, signal),
    getNextPageParam: page => page.executors?.next_cursor ?? undefined,
  });
  const observation = usePaperObservation(bot);
  const histories = useQueries({ queries: ADVISOR_TASKS.map(task => ({ queryKey: ["v5-advisor-history", task], queryFn: () => v5Api.advisorHistory(task), retry: false })) });
  const [params] = useSearchParams();
  const initialLane = params.get("lane");
  const [filters, setFilters] = useState<Filters>({ ...NO_FILTERS, lane: initialLane === "V5" || initialLane === "Helm" ? initialLane : "all" });
  const [open, setOpen] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<string | null>(null);
  const invoker = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const pages = executors.data?.pages ?? [];
  const helmRows = pages.flatMap(page => page.executors?.rows ?? []);
  const published = pages[0]?.executors?.published ?? null;
  const executorsComplete = pages[0]?.executors ? pages[0].executors.complete !== false : null;
  const refusals = helm.data?.status?.control_rejections?.recent ?? [];
  const obsReads = observation.data ?? observation.reads ?? [];
  const risk = obsReads.find(read => read.section === "risk");
  const acks = acknowledgementRows(risk);
  const reports = histories.flatMap(query => query.data?.records ?? []);

  const all: DecisionRecord[] = uniqueByKey([
    ...helmRows.map(row => executorRecord(row as unknown as Record<string, unknown>, "paper")),
    ...refusals.filter(Boolean).map((row, index) => helmRefusalRecord(row as unknown as Record<string, unknown>, index)),
    ...(acks?.rows ?? []).map(row => v5ControlRecord(row)),
    ...reports.map(report => reportRecord(report as unknown as Record<string, unknown>)).filter((record): record is DecisionRecord => record !== null),
  ]);

  const states = [
    { label: "Helm executors", state: readState({ pending: executors.isPending, failed: executors.isError, hasData: pages.length > 0, empty: pages.length > 0 && helmRows.length === 0, complete: executorsComplete, reason: executors.error?.message, lastGoodAtMs: executors.dataUpdatedAt || null, failedAtMs: executors.errorUpdatedAt || null }), retry: () => void executors.refetch() },
    { label: "V5 acknowledgements", state: readState({ pending: observation.isPending, failed: observation.isError, hasData: Boolean(risk), empty: acks !== null && acks.rows.length === 0, complete: observation.complete ?? null, reason: observation.error?.message, lastGoodAtMs: observation.dataUpdatedAt || null, failedAtMs: observation.errorUpdatedAt || null }), retry: () => void observation.refetch() },
    { label: "Advisor reports", state: readState({ pending: histories.some(query => query.isPending), failed: histories.some(query => query.isError) && !reports.length, hasData: reports.length > 0 || histories.every(query => query.isSuccess), empty: reports.length === 0, complete: false, reason: histories.find(query => query.error)?.error?.message }), retry: () => histories.forEach(query => void query.refetch()) },
  ];
  const worst = worstState(states.map(item => item.state));

  const matching = filterRecords(all, filters);
  const { ordered, notEstablished } = orderRecords(matching);
  const visible = [...ordered, ...notEstablished];
  const coverageRow = coverage({ returned: helmRows.length, published, complete: executorsComplete, matching: matching.length });
  const assets = [...new Set(all.map(record => record.asset).filter((asset): asset is string => asset !== null))].sort();
  const selected = drawer ? visible.findIndex(record => record.key === drawer) : -1;
  const readAt = Math.max(executors.dataUpdatedAt, helm.dataUpdatedAt, observation.dataUpdatedAt ?? 0) || null;

  const openRow = (record: DecisionRecord, node: HTMLElement) => { invoker.current = node; setDrawer(record.key); };
  const closeDrawer = () => { setDrawer(null); const node = invoker.current; (node && node.isConnected ? node : document.getElementById("ev-list-heading"))?.focus(); };
  const rowKeys = (event: React.KeyboardEvent<HTMLElement>, index: number) => {
    const target = event.target as HTMLElement;
    if (event.altKey || event.ctrlKey || event.metaKey || target.closest("input, select, textarea")) return;
    const next = stepIndex(event.key, index, visible.length);
    if (next === null || (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End")) return;
    event.preventDefault();
    listRef.current?.querySelectorAll<HTMLElement>("[data-row-focus]")[next]?.focus();
  };

  const status = helm.data?.status;
  const snapshots = status?.symbols ?? [];
  return <div className="ev-page" data-page="decisions">
    <header><h1 id="ev-list-heading" tabIndex={-1}>Decisions</h1>
      <div className="ev-note">PAPER · read only · both lanes. Each record keeps its own clock and source. A decision ID, a decision time and a run binding are not published by any owner, so records are never joined by time: <GapLabel id="U1" /></div></header>
    {states.map(item => <EvidenceNotice key={item.label} state={item.state} label={item.label} onRetry={item.retry} />)}
    {worst?.kind === "partial" && <p className="ev-note" role="note">At least one source is partial: absence of a record below proves nothing.</p>}

    <section className="ev-card" aria-label="Current pair status">
      <h2>Current snapshots (not decisions)</h2>
      {helm.isPending ? <p role="status">Reading Helm status…</p> : snapshots.length === 0 ? <p className="ev-note">No Helm pair status in this read.</p> :
        <ul className="ev-plain">{snapshots.map(symbol => <li key={symbol.pair}><b>{symbol.pair}</b> · {symbol.status ?? "status not published"} · pair status time {symbol.last_decision?.at ? fmtMs(symbol.last_decision.at * 1000) : <GapLabel id="U18" />}</li>)}</ul>}
      <div className="ev-note">V5: the operator pause and its acknowledgements are on the control records below; the signal behind a pause is not observable (<GapLabel id="U2" />). The V5 decision journal is not served to the browser (<GapLabel id="U24" />).</div>
    </section>

    <form className="ev-toolbar" aria-label="Filters" onSubmit={event => event.preventDefault()}>
      <label>Lane<select value={filters.lane} onChange={event => setFilters({ ...filters, lane: event.target.value as Filters["lane"] })}><option value="all">Both</option><option value="V5">V5</option><option value="Helm">Helm</option></select></label>
      <label>Family<select value={filters.family} onChange={event => setFilters({ ...filters, family: event.target.value as Filters["family"] })}><option value="all">All returned records</option><option value="order">Orders and results</option><option value="control">Controls (V5)</option><option value="refusal">Refusals (Helm)</option><option value="report">Advisor reports</option></select></label>
      <label>Asset<select value={filters.asset} onChange={event => setFilters({ ...filters, asset: event.target.value })}><option value="all">All</option>{assets.map(asset => <option key={asset}>{asset}</option>)}</select></label>
      <label>Search<input value={filters.query} onChange={event => setFilters({ ...filters, query: event.target.value })} /></label>
      {filters.family === "report" && <span className="ev-note">A report filter searches reports only; it implies no native link.</span>}
    </form>

    <div className="ev-coverage" aria-live="polite">
      <b>{coverageRow.text}</b> · Helm executors, Condor read. Filters apply to the returned scope only.
      <div>{coverageRow.exportText}</div>
      <div className="ev-toolbar">
        <button type="button" className="v5-button" disabled={!visible.length} onClick={() => download("decisions.csv", "text/csv", exportRecords(visible, { coverage: coverageRow.text, filters, cutoffMs: readAt }, "csv"))}>CSV: returned rows</button>
        <button type="button" className="v5-button" disabled={!visible.length} onClick={() => download("decisions.json", "application/json", exportRecords(visible, { coverage: coverageRow.text, filters, cutoffMs: readAt }, "json"))}>JSON: returned rows</button>
        {executors.hasNextPage && <button type="button" className="v5-button" disabled={executors.isFetchingNextPage} onClick={() => void executors.fetchNextPage()}>Load older (stable cursor, Helm status file)</button>}
      </div>
      {!executors.hasNextPage && published !== null && published > helmRows.length ? <div className="ev-note">{FULL_WINDOW_UNAVAILABLE}</div> : null}
    </div>

    <h2>Records</h2>
    {visible.length === 0 ? <p className="ev-note" role="status">{worst && worst.kind !== "ready" ? "No records to show from the reads above; see their state." : "No records match these filters in the returned scope."}</p> :
      <ul ref={listRef} className="ev-timeline" aria-label="Decision records">
        {ordered.concat(notEstablished).map((record, index) => <li key={record.key} className="ev-record" data-lane={record.lane} data-family={record.family}>
          <div className="ev-record-head">
            <span className="ev-lane">{record.lane} · PAPER</span>
            <b>{record.outcome}</b>
            <span>{record.asset ?? ""}</span>
          </div>
          <p className="ev-meta">{record.clockMs !== null ? `${fmtMs(record.clockMs)} · ${record.clockBasis}` : "Order not established · no owner clock"} · decision time not published (hummingbot, U18) · run unbound (U1)</p>
          {record.reason && <p className="ev-meta">Reason {record.reason}</p>}
          <div className="ev-toolbar">
            <button type="button" data-row-focus className="v5-button" aria-expanded={open === record.key} onClick={() => setOpen(open === record.key ? null : record.key)} onKeyDown={event => rowKeys(event, index)}>Inspect chain</button>
            <button type="button" className="v5-button" onClick={event => openRow(record, event.currentTarget)}>Evidence</button>
          </div>
          {open === record.key && record.stages && <StageChain rows={record.stages} firstDivergence={record.firstDivergence} />}
        </li>)}
      </ul>}
    {notEstablished.length > 0 && <p className="ev-note">{notEstablished.length} record(s) above have no owner clock and are listed after the ordered records; no global order is implied across clock bases.</p>}
    {selected >= 0 && <EvidenceDrawer record={visible[selected]} position={selected} count={visible.length} readAtMs={readAt} onClose={closeDrawer} onStep={delta => { const next = visible[selected + delta]; if (next) setDrawer(next.key); }} />}
  </div>;
}
