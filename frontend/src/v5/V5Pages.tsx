import { AdvisorRolePanel } from "./AdvisorRolePanel";
import { AgentConclusions } from "./AgentConclusions";
import { ownerTitleText } from './format.mjs';
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, Check, ChevronRight, CircleDot, Database, FileSearch, FileText, GitBranch, LockKeyhole, Play, RotateCw, Save, ShieldAlert, Sparkles, Square, XCircle } from "lucide-react";
import { isValidElement, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Link, useNavigate, useParams } from "react-router-dom";
import { v5Api } from "./api";
import { readWorkspace } from "./workspace-read";
import { usePaperObservation } from "./usePaperObservation";
import type { MarketEvidence, V5Agent, V5Session, V5SessionDetail, V5Workspace } from "./contracts";
import { cohortCoverageDisplay, formatUsdAmount, marketFeatures, qualifiedFeatureValue, selectedCohortCoverage, strategyAssessmentLabel, timestampAgeMs } from "./evidence";
import { boundedLoopParameters, canRequestReport, paperReadiness, paperWorkspaceLabel, paperWords } from "./policy";
import { advisorAvailability, advisorAttemptNote, advisorTaskProfile, agentSilence, readFailedText, reportNotRead, reportNotRequested, retainLastGood, retentionFor, scheduledAgentLines, sourceFailure, watermarkNote, type WorkspaceRead } from "./agent-status";
import { usePaperClock } from "./usePaperClock";
import { sessionKindLabel, sessionSummaryText } from "./session-display.mjs";

function useWorkspace() {
  return useQuery({ queryKey: ["v5-workspace"], queryFn: readWorkspace, refetchInterval: 30_000 });
}

export function PaperReadinessPage({ paused = false }: { paused?: boolean } = {}) {
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, refetchInterval: paused ? false : 15_000 });
  const observation = usePaperObservation(profile.data?.readiness.paper_owner?.bot_name, false);
  if (!profile.data?.readiness.paper_owner) return <section><h2>Paper readiness</h2><p>Paper readiness is unavailable: the paper owner is not bound.</p></section>;
  const owner = profile.data.readiness.paper_owner;
  const gates = paperReadiness(owner);
  return <><PageHeading title="Paper readiness" description="Paper operation, production qualification, economic support and live authority are separate gates." />
    <section className="paper-fleet paper-readiness"><div className="paper-section-heading"><div><span className="paper-eyebrow">PRODUCTION QUALIFICATION</span><h2>Evidence is still required</h2></div><span className="paper-badge" data-state="degraded">{gates.production}</span></div><p className="paper-caption">{paperWorkspaceLabel(profile.data)}</p><dl className="paper-metrics"><div className="paper-metric"><dt>Open critical gates</dt><dd>{gates.gates.filter(gate => gate.priority === "P0" && gate.status !== "PASS").length} P0</dd><small>Owner uptime cannot clear these gates</small></div><div className="paper-metric"><dt>Paper owner reads</dt><dd>{observation.summary.label}</dd><small>{observation.summary.reason}</small></div><div className="paper-metric"><dt>Process heartbeat</dt><dd>{paperWords(owner.state)}</dd><small>Process liveness only · not a read-contract or readiness pass</small></div><div className="paper-metric"><dt>Live execution</dt><dd>Disabled</dd><small>No dashboard action can activate trading</small></div></dl></section>
    <section className="paper-section paper-readiness"><div className="paper-section-heading"><h2>Release checklist</h2><span className="paper-caption">Signed-off evidence only · no inferred passes</span></div><div className="paper-gates">{gates.gates.map((gate, index) => <article className="paper-gate" key={gate.id}><span className="paper-gate-number" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span><div><div className="paper-section-heading"><h3>{gate.label}</h3><div className="paper-gate-badges"><span className="paper-badge">{gate.priority}</span><span className="paper-badge" data-state="collecting">{gate.status}</span></div></div><p>{gate.next}</p><span className="paper-caption">Evidence: not attached · no review link published</span></div></article>)}</div><p className="paper-caption">NOT_RUN is not PASS. Production stays NOT_READY until every P0 gate has reviewed evidence. Historical economic support remains unsupported in this dashboard.</p></section>
  </>;
}

function PaperIdentity({ paused = false }: { paused?: boolean }) {
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, refetchInterval: paused ? false : 15_000 });
  const bot = profile.data?.readiness.paper_owner?.bot_name;
  const identity = usePaperObservation(bot, false);
  if (!profile.data?.readiness.paper_owner) return null;
  const owner = profile.data.readiness.paper_owner;
  const source = identity.status?.source;
  const snapshotLabel = identity.snapshot?.label;
  return <section className="v5-panel"><h2>Paper owner identity</h2><p>{paperWorkspaceLabel(profile.data)}</p>{snapshotLabel && <p role="status">{snapshotLabel} · As of {formatTime(identity.status?.generated_at_ms ?? null)}</p>}<div className="v5-settings-list"><DataValue label="Bot" value={owner.bot_name} /><DataValue label="Paper owner reads" value={identity.summary.label} /><DataValue label="Read status" value={identity.summary.reason} /><DataValue label="Process heartbeat" value={`${paperWords(owner.state)} · liveness only`} /><DataValue label="Heartbeat as of" value={owner.generated_at === null ? null : formatTime(owner.generated_at * 1000)} /><DataValue label="Heartbeat reason" value={paperWords(owner.reason)} /><DataValue label="Native source SHA256" value={source?.source_sha256} /><DataValue label="Config SHA256" value={source?.config_sha256} /><DataValue label="Recipe SHA256" value={source?.recipe_sha256} /><DataValue label="Observation snapshot" value={identity.status?.snapshot_id} /><DataValue label="Image identity" value="Not published · Hummingbot paper owner identity image digest field is not in the observation export" /><DataValue label="Paper controls" value="Not enabled in this read-only dashboard" /></div>{identity.isError && <p role="alert">{identity.error.message}</p>}<p>Build, config and recipe IDs come only from the owner observation. Missing IDs remain unavailable; no revision is inferred from this page.</p></section>;
}

function Loading({ label = "Loading owner data" }: { label?: string }) {
  return <div className="v5-state v5-loading-state"><div className="v5-spinner" /><span>{label}…</span></div>;
}

function ErrorState({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="v5-error-panel" role="alert"><AlertTriangle size={18} /><div><strong>Data is unavailable</strong><span>{message}</span></div>{retry && <button className="v5-button" onClick={retry}>Retry</button>}</div>;
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return <div className="v5-empty"><span className="v5-empty-icon"><FileSearch size={20} /></span><strong>{title}</strong><p>{body}</p></div>;
}

function PageHeading({ title, description, actions }: { title: string; description: string; actions?: React.ReactNode }) {
  return <div className="v5-page-heading"><div><h1>{title}</h1><p>{description}</p></div>{actions}</div>;
}

function Status({ state, label }: { state: "ready" | "blocked" | "completed" | "running" | "failed" | "stopped" | "unknown"; label?: string }) {
  return <span className={`v5-status is-${state}`}><i />{label ?? state}</span>;
}

function formatTime(ms: number | null | undefined, invalid = "Unavailable") {
  if (ms == null) return "Unavailable";
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > 8.64e15) return invalid;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(ms) + " UTC";
}

function duration(seconds: number) {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  const hours = seconds / 3600;
  return `${hours % 1 ? hours.toFixed(1) : hours} hr`;
}

function reasonList(agent: V5Agent) {
  const labels: Record<string, string> = {
    task_disabled: "Task disabled by the owner service.",
    task_enablement_not_published: "Task enablement not published by the owner service.",
    task_enablement_invalid: "Task enablement invalid in the owner response.",
  };
  if (agent.blockers.length) return agent.blockers.map(reason => labels[reason] ?? reason);
  if (agent.status === "blocked") return ["Owner reported this agent is blocked; no blocker details were supplied."];
  return [];
}

function QueryError({ query, retry }: { query: { error: Error | null }; retry: () => void }) {
  return <ErrorState message={query.error?.message ?? "The V5 service did not return this record."} retry={retry} />;
}

/** One line saying the latest refresh failed while the page keeps the last good read; null when the refresh worked. */
function ReadFailed({ failure }: { failure: ReturnType<typeof retainLastGood>["failure"] }) {
  return failure ? <div className="v5-source-warning" role="alert"><AlertTriangle size={16} />{readFailedText(failure)}</div> : null;
}

export function OverviewPage() {
  const query = useWorkspace();
  const now = usePaperClock();
  if (query.isPending) return <Loading label="Loading V5 workspace" />;
  const kept = retainLastGood(query);
  if (query.isError && !query.data) return <QueryError query={query} retry={() => void query.refetch()} />;
  const data = query.data!;
  const silence = (taskId: string | null | undefined) => agentSilence(kept.read, taskId, now);
  return <>
    <PageHeading title="Research overview" description="A reports-only workspace for structured market review." actions={<button className="v5-button" onClick={() => void query.refetch()}><RotateCw size={15} />Refresh data</button>} />
    <ReadFailed failure={kept.failure} />
    <IdentityStrip name={data.identity.name} host={data.identity.host} mode={data.identity.mode} executionEnabled={data.identity.execution_enabled} baseline={data.identity.baseline_binding} revision={data.identity.upstream_revision} />
    <section className="v5-overview-grid" aria-label="Workspace readiness">
      <div className="v5-overview-main">
        <div className="v5-section-heading"><div><h2>Agent readiness</h2><p>Source analysis and independent review roles</p></div><Link className="v5-text-link" to="/agents">View agents <ChevronRight size={15} /></Link></div>
        {data.agents.length ? <div className="v5-agent-list">
          {data.agents.map((agent) => <Link className="v5-agent-row" to={`/agents/${encodeURIComponent(agent.id)}`} key={agent.id}>
            <div className="v5-agent-glyph"><Bot size={18} /></div><div className="v5-agent-row-copy"><strong>{agent.name}</strong><span>{agent.description}</span></div>
            {agent.status === "ready" && silence(agent.task_id) ? <Status state="unknown" label={silence(agent.task_id)!} /> : <Status state={agent.status} label={agent.status === "ready" ? "Ready" : "Blocked"} />}<ChevronRight className="v5-row-chevron" size={16} />
          </Link>)}
        </div> : <EmptyState title="No agents are registered" body="The service returned an empty agent catalog. Agent identities are never seeded by this page." />}
        {data.source_error && <div className="v5-source-warning"><AlertTriangle size={16} /><span>Some owner sources are unavailable: {data.source_error}</span></div>}
      </div>
      <div className="v5-overview-side">
        <ReadinessPanel data={data} />
        <AdvisorPanel profile={data.advisor} />
      </div>
    </section>
    <section className="v5-lower-grid">
      <div className="v5-panel v5-market-summary"><div className="v5-section-heading"><div><h2>Market evidence</h2><p>Owner-provided source context</p></div><Link className="v5-text-link" to="/market">Inspect <ChevronRight size={15} /></Link></div><EvidenceSummary evidence={data.context} /></div>
      <div className="v5-panel v5-session-summary"><div className="v5-section-heading"><div><h2>Recent sessions</h2><p>Reports and source inspections</p></div><Link className="v5-text-link" to="/sessions">Journal <ChevronRight size={15} /></Link></div>
        {data.sessions.length ? <SessionRows sessions={data.sessions.slice(0, 4)} /> : <p className="v5-muted">No sessions have been recorded.</p>}
      </div>
    </section>
    <TaskLatestReports read={kept.read} agents={data.agents} />
  </>;
}

function IdentityStrip({ name, host, mode, executionEnabled, baseline, revision }: { name: string; host: string; mode: string; executionEnabled: boolean; baseline: string | null; revision?: string | null }) {
  return <div className="v5-identity-strip"><div className="v5-identity-name"><span className="v5-live-dot" /><strong>{name}</strong><span>on {host}</span></div><div className="v5-identity-flags">
    <span className={executionEnabled ? "v5-flag is-alert" : "v5-flag is-safe"}><LockKeyhole size={14} />{executionEnabled ? "Execution enabled" : "Execution disabled"}</span>
    <span className="v5-flag"><GitBranch size={14} />{baseline ?? "Baseline unbound"}</span>
    <span className="v5-flag"><CircleDot size={13} />{mode}</span>
    {revision && <span className="v5-revision">rev {revision.slice(0, 12)}</span>}
  </div></div>;
}

function ReadinessPanel({ data }: { data: V5Workspace }) {
  const items = [
    { label: "Execution", value: data.identity.execution_enabled ? "Enabled" : "Disabled", note: data.identity.execution_enabled ? "Owner reports an enabled execution surface" : "No order routing is exposed by V5", state: data.identity.execution_enabled ? "alert" : "safe" },
    { label: "Baseline", value: data.identity.baseline_binding ?? "Unbound", note: data.identity.baseline_binding ? "Bound by the owner service" : "No strategy or account binding", state: data.identity.baseline_binding ? "safe" : "unknown" },
    { label: "Market context", value: data.context ? (data.context.schema_version ?? "Available") : "Unavailable", note: data.context ? "Source evidence returned by owner" : "No market evidence was returned", state: data.context ? "safe" : "unknown" },
  ];
  return <div className="v5-panel v5-readiness-panel"><div className="v5-section-heading"><div><h2>Environment</h2><p>Runtime bindings and safety</p></div><ShieldAlert size={17} /></div>{items.map((item) => <div className="v5-readiness-row" key={item.label}><span className={`v5-readiness-icon is-${item.state}`}>{item.state === "safe" ? <Check size={15} /> : <AlertTriangle size={15} />}</span><div><strong>{item.label}</strong><span>{item.note}</span></div><b className={`is-${item.state}`}>{item.value}</b></div>)}</div>;
}

function AdvisorPanel({ profile }: { profile: V5Workspace["advisor"] }) {
  return <div className="v5-panel v5-advisor-panel"><div className="v5-section-heading"><div><h2>Advisor</h2><p>Task-scoped model access</p></div><Sparkles size={17} /></div>
    <div className="v5-advisor-summary"><span>Provider state</span><strong>{profile.enabled ? "Enabled" : "Disabled"}</strong></div>
    <div className="v5-advisor-summary"><span>Configured model</span><strong>{profile.model ?? "Unavailable"}</strong></div>
    <div className="v5-advisor-budget"><div><span>Calls today</span><strong>{profile.calls_today == null ? "Unavailable" : profile.calls_today}</strong></div><div><span>Spent</span><strong>{money(profile.spent_usd)}</strong></div><div><span>Reserved</span><strong>{money(profile.reserved_usd)}</strong></div></div>
    <div className="v5-advisor-summary"><span>Shared pilot cap remaining</span><strong>{money(profile.budget_policy?.remaining_pilot_usd ?? null)}</strong></div>
    <div className="v5-advisor-summary"><span>Authorized ceiling</span><strong>{money(profile.budget_policy?.authorized_ceiling_usd ?? null)}</strong></div>
    <Link className="v5-text-link" to="/settings">View task profiles <ChevronRight size={15} /></Link>
  </div>;
}

const taskNames: Record<string, string> = { market_context: "Market analyst", source_quality: "Source auditor", decision_review: "Decision reviewer" };

function TaskLatestReports({ read, agents, taskId }: { read: WorkspaceRead; agents: V5Agent[]; taskId?: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  const tasks = taskId ? [taskId] : Object.keys(taskNames);
  return <section className="v5-panel v5-task-reports"><div className="v5-section-heading"><div><h2>Latest task reports</h2><p>Advisor records are matched by the request and result task IDs.</p></div><Sparkles size={16} /></div>
    <div className="v5-task-report-list">{tasks.map((id) => {
      // A failed read shows no report from an earlier one: only "Not read", with why.
      const notRead = reportNotRead(read, id);
      const report = notRead ? undefined : read.data?.advisor?.latest_by_task?.[id];
      const record = report?.record;
      const result = record?.result;
      const agent = agents.find((row) => row.task_id === id);
      const expired = result?.expires_at_ms != null && result.expires_at_ms <= now;
      const mark = watermarkNote(report, now);
      // After a failed read the report on screen is an earlier one: never CURRENT_REPORT, whatever its own validity says.
      const kept = notRead || !result ? null : retentionFor(read, id);
      // A report beside a failed advisor read is not from a read that worked now, with or without a retention stamp.
      const earlier = !notRead && !!result && !kept && !!(sourceFailure(read, "advisor") || sourceFailure(read, "task_profiles"));
      return <article className="v5-task-report" key={id}><div className="v5-section-heading"><div><h3>{taskNames[id] ?? id}</h3><p>Task <code>{id}</code> · {agent?.name ?? "No matching agent"}</p></div><Status state={kept || earlier ? "unknown" : report?.status === "CURRENT_REPORT" && !expired ? "completed" : report?.status === "HISTORICAL_REPORT" || expired ? "unknown" : "blocked"} label={notRead ? "NOT READ" : kept ? "LAST GOOD REPORT" : earlier ? "EARLIER REPORT (advisor read failed)" : expired ? "EXPIRED" : report?.status ?? "UNAVAILABLE"} /></div>
        {kept && <p className="v5-source-warning" role="status">Last good report from {result?.received_at_ms == null ? "an unknown time" : formatTime(result.received_at_ms)}; read failed at {kept.failedAt === null ? "an unknown time" : formatTime(kept.failedAt)} ({kept.message}). Not the current state.</p>}
        {result ? <><div className="v5-task-report-meta"><DataValue label="Assessment" value={result.advice?.assessment} /><DataValue label="Coverage basis" value={result.coverage_status === "COMPLETE_OBSERVED_COHORT" ? "Complete observed cohort" : result.coverage_status === "PARTIAL_OR_UNKNOWN" ? "PARTIAL SOURCE" : "Unavailable"} /><DataValue label="Model" value={result.model} /><DataValue label="Request ID" value={record?.request_id} /><DataValue label="Charge" value={result.actual_usd == null ? "UNKNOWN · reconcile the owner journal before retry" : money(result.actual_usd)} /><DataValue label="Requested" value={formatTime(result.requested_at_ms)} /><DataValue label="Received" value={formatTime(result.received_at_ms)} /><DataValue label="Expires" value={formatTime(result.expires_at_ms)} />{result.rejection && <DataValue label="Rejected because" value={result.rejection} />}{mark && <DataValue label={mark.label} value={mark.value} />}</div><p className="v5-task-report-summary">{result.advice?.summary || result.reason || "The owner returned no report summary."}</p>{agent && <Link className="v5-text-link" to={`/agents/${encodeURIComponent(agent.id)}`}>Open agent <ChevronRight size={14} /></Link>}</> : <p className="v5-muted">{notRead ? `Not read: ${notRead}` : report?.status === "SOURCE_UNAVAILABLE" ? "The advisor source is unavailable." : reportNotRequested(read, id) ? `This dashboard did not ask for this report (${reportNotRequested(read, id)}).` : "The owner has published no report for this task."}</p>}
      </article>;
    })}</div>
  </section>;
}

function money(value: number | string | null | undefined) {
  const text = formatUsdAmount(value);
  return <span title={ownerTitleText(text === "Unavailable" ? undefined : String(value))}>{text}</span>;
}

function EvidenceSummary({ evidence }: { evidence: MarketEvidence | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!evidence) return <div className="v5-market-unavailable"><span><Database size={18} /></span><strong>Market context unavailable</strong><p>No current market evidence was returned from the owner service.</p><DataValue label="Native position state" value="Unavailable" /><div className="v5-market-split"><FeatureGroup label="Spot" prefix="spot." evidence={null} /><FeatureGroup label="Perpetual · derivatives" prefix="derivatives." evidence={null} /></div></div>;
  const spotRows = marketFeatures(evidence, "spot.");
  const perpetualRows = marketFeatures(evidence, "derivatives.");
  const age = timestampAgeMs(evidence.available_at_ms, now);
  const assessment = strategyAssessmentLabel(evidence);
  const baseline = evidence.baseline_binding_hash === null ? "Unbound" : evidence.baseline_binding_hash ?? "Unavailable";
  return <>
    <div className="v5-evidence-meta">
      <DataValue label="Schema" value={evidence.schema_version} />
      <DataValue label="Snapshot" value={evidence.snapshot_id} />
      <DataValue label="Cutoff" value={formatTime(evidence.cutoff_ms)} />
      <DataValue label="Available at" value={formatTime(evidence.available_at_ms)} />
      <DataValue label="Snapshot age" value={age == null ? "Unavailable" : formatAge(age)} />
      <DataValue label="Baseline binding" value={baseline} />
      <DataValue label="Strategy assessment" value={assessment} />
      <DataValue label="Native position state" value="Unavailable" />
    </div>
    <CohortCoverageNotice evidence={evidence} />
    <div className="v5-market-split">
      <FeatureGroup label="Spot" prefix="spot." features={spotRows} evidence={evidence} />
      <FeatureGroup label="Perpetual · derivatives" prefix="derivatives." features={perpetualRows} evidence={evidence} />
    </div>
    <QualitySummary quality={evidence.quality} />
    <p className="v5-qualified-note">QUALIFIED means a feature value is available for the observations used. It does not mean the selected asset and venue cohort is complete; check the coverage status above.</p>
    <EvidenceFields evidence={evidence} />
  </>;
}

function CohortCoverageNotice({ evidence }: { evidence: MarketEvidence }) {
  const coverage = selectedCohortCoverage(evidence);
  return <section className={`v5-cohort-coverage${coverage.complete ? " is-complete" : " is-partial"}`} aria-label="Selected market cohort coverage">
    <div className="v5-cohort-coverage-heading"><div><strong>{coverage.complete ? "Complete observed cohort" : "PARTIAL SOURCE"}</strong><p>{coverage.complete ? "All selected spot assets and spot/perpetual venue pairs have qualified coverage." : "Selected asset or venue coverage is incomplete or unknown. Qualified feature values may describe only the observed subset."}</p></div><Status state={coverage.complete ? "ready" : "blocked"} label={coverage.complete ? "COMPLETE" : "PARTIAL / UNKNOWN"} /></div>
    <div className="v5-cohort-coverage-grid">{coverage.dimensions.map((row) => { const shown = cohortCoverageDisplay(row, 1); return <div className="v5-cohort-coverage-row" key={row.key}><span>{row.label}</span><strong>{row.valid == null || row.expected == null ? "Unavailable" : `${row.valid} / ${row.expected}`}</strong><small title={shown?.title}>{shown?.text ?? "Coverage unknown"}</small></div>; })}</div>
  </section>;
}

function formatAge(ms: number) {
  if (ms < 60_000) return `${Math.floor(ms / 1000)} seconds`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} minutes`;
  return `${Math.floor(ms / 3_600_000)} hours`;
}

function FeatureGroup({ label, prefix, features, evidence }: { label: string; prefix: "spot." | "derivatives."; features?: ReturnType<typeof marketFeatures>; evidence: MarketEvidence | null }) {
  const rows = features ?? (evidence ? marketFeatures(evidence, prefix) : []);
  return <section className="v5-domain-block"><span className="v5-domain-label">{label}</span>{rows.length ? <div className="v5-feature-list">{rows.map((feature) => <div className="v5-feature-row" key={feature.id}>
    <span className="v5-feature-name" title={feature.id}>{feature.label}</span><strong title={ownerTitleText(feature.status === "QUALIFIED" && feature.value != null ? String(feature.value) : undefined)} className={feature.status === "QUALIFIED" ? "is-qualified" : "is-unavailable"}>{qualifiedFeatureValue(feature)}</strong><span className="v5-feature-unit">{feature.unit}</span><span className={`v5-feature-state${feature.status === "QUALIFIED" ? " is-qualified" : ""}`}>{feature.status}</span>
  </div>)}</div> : <span className="v5-muted">Unavailable · no {label.toLowerCase()} feature rows</span>}</section>;
}

function QualitySummary({ quality }: { quality: Record<string, unknown> | undefined }) {
  if (!quality || !Object.keys(quality).length) return <div className="v5-source-warning"><AlertTriangle size={14} />Source quality details unavailable.</div>;
  const spotCoverage = quality.spot_venue_coverage_fraction;
  const perpetualCoverage = quality.perpetual_venue_coverage_fraction;
  const quoteCohorts = quality.quote_cohort_by_market;
  return <section className="v5-quality-summary"><div className="v5-quality-title"><strong>Source quality & coverage</strong><span>owner-reported</span></div>
    <div className="v5-quality-grid"><DataValue label="Spot venue coverage" value={spotCoverage} /><DataValue label="Perpetual venue coverage" value={perpetualCoverage} /><DataValue label="Source-wide rows seen" value={quality.target_rows_seen} /><DataValue label="Source-wide missing rows" value={recordField(quality.target_row_states, "missing")} /><DataValue label="Spot quote cohort" value={recordField(quoteCohorts, "spot")} /><DataValue label="Perpetual quote cohort" value={recordField(quoteCohorts, "perpetual")} /><DataValue label="Quote conversion" value={quality.quote_conversion} /><DataValue label="Volume features" value={quality.volume_features} /></div>
  </section>;
}

function recordField(record: unknown, field: string) {
  if (record == null || typeof record !== "object" || !(field in record)) return "Unavailable";
  const value = (record as Record<string, unknown>)[field];
  return Array.isArray(value) ? value.join(", ") : displayEvidenceValue(value);
}

function EvidenceFields({ evidence }: { evidence: MarketEvidence }) {
  const entries = Object.entries(evidence).filter(([key]) => !["features", "quality"].includes(key));
  if (!entries.length) return null;
  return <details className="v5-evidence-raw"><summary>Full source evidence · {entries.length} fields</summary><dl>{entries.map(([key, value]) => <div key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{displayEvidenceValue(value)}</dd></div>)}</dl></details>;
}

function displayEvidenceValue(value: unknown): string {
  if (value == null || value === "") return "Unavailable";
  if (typeof value === "number" && Number.isFinite(value) && value > 1_000_000_000_000) return formatTime(value);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function DataValue({ label, value }: { label: string; value: unknown }) {
  const display = isValidElement(value) ? value : value == null || value === "" ? "Unavailable" : displayEvidenceValue(value);
  return <div className="v5-data-value"><span>{label}</span><strong>{display}</strong></div>;
}

/** The /agents page: task coverage and the agent catalog, then the agent conclusions. One component, so the route and the tests mount the same page. */
export function AdvisorsPage() {
  return <><AgentsPage /><AgentConclusions /></>;
}

export function AgentsPage() {
  const query = useWorkspace();
  const now = usePaperClock();
  if (query.isPending) return <Loading label="Loading agent catalog" />;
  if (query.isError && !query.data) return <QueryError query={query} retry={() => void query.refetch()} />;
  const kept = retainLastGood(query);
  const lines = scheduledAgentLines(kept.read, now);
  const refusal = advisorAttemptNote(kept.read, now)?.text ?? null;
  return <><PageHeading title="Agent catalog" description="The workspace roles and their owner-reported readiness." />
    <ReadFailed failure={kept.failure} />
    {refusal && <div className="v5-source-warning" role="status"><AlertTriangle size={16} />{refusal}</div>}
    <AdvisorRolePanel />
    <p><Link className="v5-text-link" to="/agents/decisions">Report history <ChevronRight size={14} /></Link></p>
    <ScheduledAgents lines={lines} />
    {query.data!.agents.length ? <div className="v5-agent-catalog">{query.data!.agents.map((agent) => <AgentCatalogRow agent={agent} line={lines.find(line => line.id === agent.id)} silence={agentSilence(kept.read, agent.task_id, now)} key={agent.id} />)}</div> : <EmptyState title="No agents are registered" body="The service returned an empty catalog. No demo or placeholder agents are shown." />}
    {query.data!.source_error && <div className="v5-source-warning"><AlertTriangle size={16} />Some catalog sources are unavailable: {query.data!.source_error}</div>}
  </>;
}

type AgentLine = ReturnType<typeof scheduledAgentLines>[number];

/** A ready agent's state is its report's validity, never a bare "Ready" for an expired report. */
function catalogState(agent: V5Agent, line?: AgentLine, silence: string | null = null): { state: "ready" | "blocked" | "failed" | "unknown"; label: string } {
  if (agent.status !== "ready") return { state: "blocked", label: "Blocked" };
  // While the advisor refuses, a bare "Ready" is untrue: say it is silent, with the owner's reason or that none is published.
  if (silence) return { state: "unknown", label: silence };
  if (!line) return { state: "ready", label: "Ready" };
  return { state: line.state.startsWith("Current until") ? "ready" : line.state === "Last run failed" ? "failed" : "unknown", label: line.state };
}

function ScheduledAgents({ lines }: { lines: AgentLine[] }) {
  return <section className="v5-panel" aria-label="Scheduled agents"><h2>Scheduled agents</h2>
    {lines.map(line => <p key={line.id}><Link to={`/agents/${line.id}`}>{line.name}</Link> · <strong>{line.state}</strong> · {line.reason} · Last report: {line.reportTime ? <time dateTime={line.reportTime}>{line.reportTime.replace("T", " ").replace("Z", " UTC")}</time> : "not published"} ({line.reportAge}) · Owner report: {line.reportState} / {line.reportStatus} · {line.expiry}{line.expiryTime && <> · Owner expiry: <time dateTime={line.expiryTime}>{line.expiryTime.replace("T", " ").replace("Z", " UTC")}</time> ({line.expiryRelative})</>} · {line.overdue} · {line.schedule} · <span className="v5-agent-conclusion">Advisor display text, no bot reads it: {line.conclusion ? <q>{line.conclusion}</q> : "not published"}</span></p>)}
    <p className="v5-muted">Report times, task state and shared scheduler state come from owner reads. Cadence, role rotation and overdue rules are not published. A loop recipe alone is not scheduling evidence.</p>
  </section>;
}

function AgentCatalogRow({ agent, line, silence = null }: { agent: V5Agent; line?: AgentLine; silence?: string | null }) {
  const blockers = reasonList(agent);
  const shown = catalogState(agent, line, silence);
  return <Link to={`/agents/${encodeURIComponent(agent.id)}`} className="v5-catalog-row">
    <div className="v5-agent-glyph"><Bot size={19} /></div><div className="v5-catalog-main"><div className="v5-catalog-title"><h2>{agent.name}</h2><Status state={shown.state} label={shown.label} /></div><p>{agent.description}</p>
      <div className="v5-catalog-meta"><span>Task <b>{agent.task_id ?? "Unavailable"}</b></span><span>Model <b>{agent.model || "Unavailable"}</b></span><span>Tools <b>{agent.tools.length}</b></span><span>Skills <b>{agent.skills.length}</b></span><span>Loops <b>{agent.loops.length}</b></span></div>
      {blockers.length > 0 && <div className="v5-blocker-inline"><AlertTriangle size={14} /><span>{blockers.join(" · ")}</span></div>}
    </div><ChevronRight className="v5-row-chevron" size={17} />
  </Link>;
}

export function AgentDetailPage() {
  const { id = "" } = useParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [tab, setTab] = useState<"playbook" | "skills" | "tools" | "notes">("playbook");
  const detailQuery = useQuery({ queryKey: ["v5-agent", id], queryFn: () => v5Api.agent(id), enabled: !!id });
  const workspace = useWorkspace();
  const now = usePaperClock();
  const [notes, setNotes] = useState<string | null>(null);
  const inspect = useMutation({ mutationFn: () => v5Api.inspect(id), onSuccess: (session) => { cacheSession(queryClient, session); navigate(`/sessions/${encodeURIComponent(session.id)}`); } });
  const report = useMutation({ mutationFn: () => v5Api.report(id), onSuccess: (session) => { cacheSession(queryClient, session); navigate(`/sessions/${encodeURIComponent(session.id)}`); } });
  const startLoop = useMutation({ mutationFn: () => {
    const loop = detailQuery.data?.loops[0];
    if (!loop?.id) throw new Error("No valid report loop is defined for this agent.");
    const bounds = boundedLoopParameters(loop.frequency_sec, loop.max_ticks);
    if (!bounds) throw new Error("The owner returned invalid loop limits.");
    return v5Api.startLoop(id, loop.id, bounds.frequency_sec, bounds.max_ticks);
  }, onSuccess: (session) => { cacheSession(queryClient, session); navigate(`/sessions/${encodeURIComponent(session.id)}`); } });
  const saveNotes = useMutation({ mutationFn: (text: string) => v5Api.saveNotes(id, text), onSuccess: (result) => { setNotes(result.notes); void queryClient.invalidateQueries({ queryKey: ["v5-agent", id] }); } });
  const actionError = inspect.error ?? report.error ?? startLoop.error ?? saveNotes.error;
  const profile = advisorTaskProfile(workspace, detailQuery.data?.task_id);
  const configuredModel = profile?.model ?? workspace.data?.advisor?.model;
  const effectiveModel = typeof configuredModel === "string" ? configuredModel : null;
  const canRequest = !!detailQuery.data && !!workspace.data && canRequestReport({
    agentReady: detailQuery.data.status === "ready",
    advisorEnabled: advisorAvailability(workspace).state === "enabled",
    taskEnabled: profile?.enabled === true,
    modelAvailable: !!effectiveModel,
    mode: workspace.data.identity.mode,
    executionEnabled: workspace.data.identity.execution_enabled,
    agentExecutionEnabled: detailQuery.data.policy.execution_enabled,
  });
  const canStartLoop = canRequest && !!detailQuery.data?.loops.some((loop) => !!loop.id);

  if (detailQuery.isPending) return <Loading label="Loading agent record" />;
  if (detailQuery.isError) return <QueryError query={detailQuery} retry={() => void detailQuery.refetch()} />;
  const agent = detailQuery.data;
  const blockers = reasonList(agent);
  const kept = retainLastGood(workspace);
  const line = scheduledAgentLines(kept.read, now).find(row => row.id === agent.id);
  const shown = catalogState(agent, line, agentSilence(kept.read, agent.task_id, now));
  const displayNotes = notes ?? agent.notes;
  const tabs = ["playbook", "skills", "tools", "notes"] as const;
  return <>
    <div className="v5-back-row"><Link to="/agents">Agents</Link><ChevronRight size={14} /><span>{agent.name}</span></div>
    <PageHeading title={agent.name} description={agent.description} actions={<Status state={shown.state} label={shown.label} />} />
    <ReadFailed failure={kept.failure} />
    <ScheduledAgents lines={line ? [line] : []} />
    <div className="v5-agent-meta-line"><span>Task <b>{agent.task_id ?? "Unavailable"}</b></span><span>Model <b>{agent.model || "Unavailable"}</b></span><span>Mode <b>{agent.mode}</b></span><span>Policy <b>{agent.policy.execution_enabled ? "Execution enabled" : "Execution disabled"}</b></span></div>
    {blockers.length > 0 && <section className="v5-blocker-panel"><AlertTriangle size={18} /><div><strong>Agent readiness is blocked</strong><ul>{blockers.map((reason) => <li key={reason}>{reason}</li>)}</ul></div></section>}
    {actionError && <div className="v5-action-error" role="alert"><AlertTriangle size={15} />{actionError.message}</div>}
    <section className="v5-agent-actions" aria-label="Agent actions">
      <div className="v5-safe-action"><button className="v5-button v5-button-primary" onClick={() => inspect.mutate()} disabled={inspect.isPending}><FileSearch size={16} />{inspect.isPending ? "Inspecting sources…" : "Inspect sources"}</button><span>Deterministic owner inspection; no model call.</span></div>
      <div className="v5-safe-action"><button className="v5-button" onClick={() => report.mutate()} disabled={!canRequest || report.isPending}><FileText size={16} />{report.isPending ? "Requesting report…" : "Request report"}</button><span>{canRequest ? `Bounded to ${effectiveModel} and this agent’s configured task profile.` : unavailableReason(agent, workspace, profile?.enabled, !!effectiveModel)}</span></div>
      <div className="v5-safe-action"><button className="v5-button" onClick={() => startLoop.mutate()} disabled={!canStartLoop || startLoop.isPending}><Play size={16} />{startLoop.isPending ? "Starting report loop…" : "Start report loop"}</button><span>{agent.loops[0] ? `${agent.loops[0].name}: ≥ ${duration(boundedLoopParameters(agent.loops[0].frequency_sec, agent.loops[0].max_ticks)?.frequency_sec ?? 900)}, ≤ ${boundedLoopParameters(agent.loops[0].frequency_sec, agent.loops[0].max_ticks)?.max_ticks ?? 1} ticks` : "No report loop is configured."}</span></div>
    </section>
    {agent.task_id && <TaskLatestReports read={kept.read} agents={[agent]} taskId={agent.task_id} />}
    <div className="v5-agent-layout">
      <section className="v5-panel v5-agent-content-panel">
        <div className="v5-tabs" role="tablist" aria-label="Agent details">{tabs.map((key) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "is-selected" : ""} onClick={() => setTab(key)}>{key === "playbook" ? "Playbook" : key === "skills" ? `Skills (${agent.skills.length})` : key === "tools" ? "Tools & policy" : "Notes"}</button>)}</div>
        <div className="v5-tab-content" role="tabpanel">
          {tab === "playbook" && <MarkdownContent value={agent.playbook} empty="No playbook content was returned by the owner service." />}
          {tab === "skills" && (agent.skills.length ? <div className="v5-skill-list">{agent.skills.map((skill) => <details className="v5-skill" key={skill.id}><summary><span><Sparkles size={15} />{skill.name}</span><ChevronRight size={15} /></summary><div className="v5-skill-body"><MarkdownContent value={skill.content ?? ""} empty="No skill content was returned." /></div></details>)}</div> : <EmptyState title="No skills are listed" body="This agent has no owner-reported skills." />)}
          {tab === "tools" && <ToolsPolicy agentTools={agent.tools} allowedTools={agent.policy.allowed_tools} emptyAllowlistMeans={agent.policy.empty_allowlist_means} />}
          {tab === "notes" && <NotesEditor key={`${agent.id}:${displayNotes}`} initial={displayNotes} onSave={(text) => saveNotes.mutate(text)} saving={saveNotes.isPending} />}
        </div>
      </section>
      <aside className="v5-agent-side">
        <div className="v5-panel v5-agent-spec"><h2>Loop recipes</h2>{agent.loops.length ? agent.loops.map((loop) => <div className="v5-loop-spec" key={loop.id}><strong>{loop.name}</strong><span>Every {duration(loop.frequency_sec)}</span><span>Maximum {loop.max_ticks} ticks</span></div>) : <p className="v5-muted">No loop recipe is configured.</p>}</div>
        <div className="v5-panel v5-agent-spec"><h2>Effective V5 tools</h2>{agent.policy.allowed_tools.length ? <ul className="v5-tool-list">{agent.policy.allowed_tools.map((tool) => <li key={tool}><Check size={14} />{tool}</li>)}</ul> : <p className="v5-muted">{emptyPolicyMessage(agent.policy.empty_allowlist_means)}</p>}<p className="v5-policy-note"><LockKeyhole size={13} />Execution capability: {agent.policy.execution_enabled ? "enabled by owner" : "disabled by owner"}</p></div>
      </aside>
    </div>
  </>;
}

function unavailableReason(agent: V5Agent, workspace: WorkspaceRead, profileEnabled?: boolean, modelAvailable = false) {
  const advisor = advisorAvailability(workspace);
  if (advisor.state !== "enabled") return advisor.message;
  if (agent.status !== "ready") return "Unavailable while this agent is blocked.";
  if (profileEnabled === false) return "This task profile is disabled by the owner service.";
  if (profileEnabled !== true) return "This task profile is unavailable: enabled state not published.";
  if (!modelAvailable) return "No task-specific or configured advisor model is available.";
  return "Report actions require a reports-only workspace.";
}

function cacheSession(client: ReturnType<typeof useQueryClient>, session: V5SessionDetail) {
  client.setQueryData(["v5-session", session.id], session);
  void client.invalidateQueries({ queryKey: ["v5-workspace"] });
  void client.invalidateQueries({ queryKey: ["v5-sessions"] });
}

function MarkdownContent({ value, empty }: { value: string; empty: string }) {
  if (!value.trim()) return <p className="v5-muted">{empty}</p>;
  return <article className="v5-markdown"><ReactMarkdown>{value}</ReactMarkdown></article>;
}

function emptyPolicyMessage(means: "deny_all" | "allow_all" | "unknown") {
  if (means === "deny_all") return "V5 effective tools: none. This workspace does not load generic Condor tool configuration.";
  if (means === "allow_all") return "The effective allowlist is empty; Condor semantics allow all tools. Review this policy before any action.";
  return "The effective behavior of an empty allowlist is not available from the owner response.";
}

function ToolsPolicy({ agentTools, allowedTools, emptyAllowlistMeans }: { agentTools: string[]; allowedTools: string[]; emptyAllowlistMeans: "deny_all" | "allow_all" | "unknown" }) {
  const rows = useMemo(() => [...new Set([...agentTools, ...allowedTools])].sort(), [agentTools, allowedTools]);
  if (!rows.length) return <EmptyState title="Tool names unavailable" body={emptyPolicyMessage(emptyAllowlistMeans)} />;
  return <div className="v5-policy-table"><div className="v5-policy-row v5-policy-head"><span>Tool</span><span>Agent manifest</span><span>Effective allowlist</span></div>{rows.map((tool) => <div className="v5-policy-row" key={tool}><strong>{tool}</strong><span>{agentTools.includes(tool) ? <><Check size={13} /> Listed</> : "Not listed"}</span><span>{allowedTools.includes(tool) ? <><Check size={13} /> Allowed</> : <><XCircle size={13} /> Not allowed</>}</span></div>)}</div>;
}

function NotesEditor({ initial, onSave, saving }: { initial: string; onSave: (value: string) => void; saving: boolean }) {
  const [text, setText] = useState(initial);
  const changed = text !== initial;
  return <div className="v5-notes-editor"><label htmlFor="agent-notes">Operator notes</label><p>Notes are stored by the V5 owner and are not sent to a model unless the owner includes them in a report task.</p><textarea id="agent-notes" maxLength={8000} value={text} onChange={(event) => setText(event.target.value)} /><div className="v5-notes-footer"><span>{text.length} / 8,000</span><button className="v5-button v5-button-primary" disabled={!changed || saving} onClick={() => onSave(text)}><Save size={15} />{saving ? "Saving…" : "Save notes"}</button></div></div>;
}

export function SessionsPage() {
  const query = useQuery({ queryKey: ["v5-sessions"], queryFn: v5Api.sessions, refetchInterval: 20_000 });
  if (query.isPending) return <Loading label="Loading session journal" />;
  if (query.isError) return <QueryError query={query} retry={() => void query.refetch()} />;
  return <><PageHeading title="Sessions" description="Actions started from this dashboard: inspections, reports and loops. Advisor reports are on Agents." actions={<button className="v5-button" onClick={() => void query.refetch()}><RotateCw size={15} />Refresh journal</button>} />
    {query.data.length ? <div className="v5-session-table-wrap"><SessionRows sessions={query.data} expanded /></div> : <EmptyState title="No V5 sessions yet" body="Sessions appear here after an agent source inspection, report request, or report-loop run." />}
  </>;
}

function SessionRows({ sessions, expanded = false }: { sessions: V5Session[]; expanded?: boolean }) {
  return <div className={`v5-session-rows${expanded ? " is-expanded" : ""}`}>{sessions.map((session) => <Link className="v5-session-row" to={`/sessions/${encodeURIComponent(session.id)}`} key={session.id}>
    <span className="v5-session-icon"><FileText size={16} /></span><span className="v5-session-copy"><strong>{sessionSummaryText(session.summary, session.kind) || session.id}</strong><small>{session.agent_id ?? "Unavailable"} · {sessionKindLabel(session)} · {formatTime(session.started_at_ms)}</small></span><Status state={sessionState(session.status)} label={session.status} /><span className="v5-effect">Effect: {session.effect || "Unavailable"}</span><ChevronRight className="v5-row-chevron" size={15} />
  </Link>)}</div>;
}

function sessionState(status: string): "completed" | "running" | "failed" | "stopped" | "blocked" | "unknown" {
  const value = status.toUpperCase();
  if (value === "COMPLETED") return "completed";
  if (value === "RUNNING") return "running";
  if (value === "FAILED") return "failed";
  if (value === "STOPPED") return "stopped";
  if (value === "BLOCKED") return "blocked";
  return "unknown";
}

export function SessionDetailPage() {
  const { id = "" } = useParams();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["v5-session", id], queryFn: () => v5Api.session(id), enabled: !!id, refetchInterval: (q) => q.state.data?.status.toUpperCase() === "RUNNING" ? 5000 : false });
  const stop = useMutation({
    mutationFn: () => v5Api.stopSession(id),
    onSuccess: async (session) => {
      await client.cancelQueries({ queryKey: ["v5-session", session.id], exact: true });
      cacheSession(client, session);
    },
  });
  if (query.isPending) return <Loading label="Loading session record" />;
  if (query.isError) return <QueryError query={query} retry={() => void query.refetch()} />;
  const session = query.data;
  const reportText = session.ticks?.flatMap((tick) => tick.report == null ? [] : [typeof tick.report === "string" ? tick.report : JSON.stringify(tick.report, null, 2)]).join("\n\n") ?? "";
  return <><div className="v5-back-row"><Link to="/sessions">Sessions</Link><ChevronRight size={14} /><span>{session.id}</span></div>
    <PageHeading title={sessionSummaryText(session.summary, session.kind) || "Session record"} description={`${session.agent_id ?? "Unavailable"} · ${sessionKindLabel(session)}`} actions={<Status state={sessionState(session.status)} label={session.status} />} />
    <p className="v5-muted">A request and a result are separate records. An interrupted or failed request does not prove no provider charge. Reconcile unknown charges in the advisor journal before retry.</p>
    <div className="v5-session-meta"><DataValue label="Started" value={formatTime(session.started_at_ms)} /><DataValue label="Finished" value={formatTime(session.finished_at_ms)} /><DataValue label="Effect" value={session.effect || "Unavailable"} /><DataValue label="Session ID" value={session.id} /></div>
    {stop.error && <div className="v5-action-error" role="alert"><AlertTriangle size={15} />{stop.error.message}</div>}
    {session.status.toUpperCase() === "RUNNING" && session.loop_id && <div className="v5-session-stop"><span>This report loop is running. Stopping it records the owner service response.</span><button className="v5-button v5-button-danger" onClick={() => stop.mutate()} disabled={stop.isPending}><Square size={14} />{stop.isPending ? "Stopping…" : "Stop report loop"}</button></div>}
    <div className="v5-session-detail-grid"><section className="v5-panel"><div className="v5-section-heading"><div><h2>Tick journal</h2><p>Chronological work recorded by the owner service</p></div></div>
      {session.ticks?.length ? <ol className="v5-tick-list">{session.ticks.map((tick) => <li key={tick.id}><div className="v5-tick-marker" /><div className="v5-tick-content"><div className="v5-tick-header"><strong>{sessionSummaryText(tick.summary, session.kind) || tick.id}</strong><Status state={sessionState(tick.status)} label={tick.status} /></div><span>{formatTime(tick.at_ms)}</span>{tick.error && <div className="v5-source-warning"><AlertTriangle size={14} />{tick.error}</div>}{tick.evidence_refs.length > 0 && <div className="v5-evidence-refs"><strong>Evidence references</strong>{tick.evidence_refs.map((ref) => <code key={ref}>{ref}</code>)}</div>}</div></li>)}</ol> : <EmptyState title="No ticks recorded" body="The owner service has not recorded a tick for this session." />}
    </section><aside className="v5-session-side">
      <div className="v5-panel"><div className="v5-section-heading"><div><h2>Report output</h2><p>Returned by the bounded report task</p></div></div>{reportText ? <MarkdownContent value={reportText} empty="" /> : <p className="v5-muted">No report output is attached to this session.</p>}</div>
      <div className="v5-panel"><div className="v5-section-heading"><div><h2>Session journal</h2><p>Owner record text</p></div></div>{session.journal ? <pre className="v5-journal">{session.journal}</pre> : <p className="v5-muted">No journal text was returned.</p>}</div>
    </aside></div>
  </>;
}

export function SettingsPage({ paused = false }: { paused?: boolean } = {}) {
  const query = useQuery({ queryKey: ["v5-settings"], queryFn: v5Api.settings });
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile });
  const paper = Boolean(paperWorkspaceLabel(profile.data));
  const bot = paper ? profile.data?.readiness.paper_owner?.bot_name : null;
  const observation = usePaperObservation(bot, false);
  function refreshSettings() {
    void query.refetch();
    if (bot) void observation.refetch();
  }
  if (query.isPending) return <Loading label="Loading workspace settings" />;
  if (query.isError) return <QueryError query={query} retry={() => void query.refetch()} />;
  const settings = query.data;
  const tasks = settings.task_profiles ?? settings.budget.task_profiles ?? [];
  const errors = typeof settings.source_error === "string" ? settings.source_error.split(";") : [];
  const advisorMissing = errors.some(error => error.startsWith("advisor:")) ? "advisor source unavailable" : settings.advisor_enabled_error === "not a boolean" ? "v5_advisory /v1/advice/status enabled is invalid: not a boolean" : "advisor enabled not published";
  const tasksMissing = errors.some(error => error.startsWith("task_profiles:")) ? "task profiles source unavailable" : "polling state not published";
  return <><PageHeading title="Workspace settings" description={paper ? `Read-only configuration · paper owner reads: ${observation.summary.label.toLowerCase()}. ${observation.summary.reason}` : "Read-only configuration. Owner readiness is reported separately."} actions={<button className="v5-button" onClick={refreshSettings}><RotateCw size={15} />Refresh settings</button>} />
    <PaperIdentity paused={paused} />
    <div className="v5-settings-grid"><section className="v5-panel"><div className="v5-section-heading"><div><h2>{paper ? "Advisor runtime identity" : "Runtime identity"}</h2><p>Server-supplied workspace binding</p></div></div><div className="v5-settings-list"><DataValue label="Workspace" value={settings.identity.name} /><DataValue label="Host" value={settings.identity.host} /><DataValue label="Mode" value={settings.identity.mode} /><DataValue label={paper ? "Advisor execution" : "Execution"} value={settings.identity.execution_enabled ? "Enabled" : "Disabled"} /><DataValue label="Baseline binding" value={settings.identity.baseline_binding} /><DataValue label="Upstream revision" value={settings.identity.upstream_revision} /></div></section>
      <section className="v5-panel">
        <div className="v5-section-heading"><div><h2>Model budget</h2><p>Read-only advisor service data</p></div><Sparkles size={16} /></div>
        <h3>Advisor configuration and usage · v5_advisory /v1/advice/status · time not published</h3>
        <div className="v5-budget-grid">
          <DataValue label="Advisor enabled" value={typeof settings.budget.enabled === "boolean" ? `${settings.budget.enabled ? "Yes" : "No"} · source: v5_advisory /v1/advice/status enabled · time not published` : `— · ${advisorMissing}`} />
          <DataValue label="Configured model (model)" value={settings.budget.model} />
          <DataValue label="Calls today (calls_today)" value={settings.budget.calls_today} />
          <DataValue label="Spent (spent_usd)" value={money(settings.budget.spent_usd)} />
          <DataValue label="Reserved (reserved_usd)" value={money(settings.budget.reserved_usd)} />
        </div>
        <h3>Advisor scheduler and policy · v5_advisory /v1/tasks · time not published</h3>
        <div className="v5-budget-grid">
          <DataValue label="Automatic advisor polling" value={typeof settings.scheduler?.enabled === "boolean" ? `${settings.scheduler.enabled ? "Enabled" : "Disabled"} · source: v5_advisory /v1/tasks scheduler.enabled · time not published` : `— · ${tasksMissing}`} />
          <DataValue label="Pilot cap (budget_policy.pilot_usd)" value={money(settings.budget_policy?.pilot_usd)} />
          <DataValue label="Daily cap (budget_policy.daily_usd)" value={money(settings.budget_policy?.daily_usd)} />
          <DataValue label="Remaining pilot cap (budget_policy.remaining_pilot_usd)" value={money(settings.budget_policy?.remaining_pilot_usd)} />
          <DataValue label="Advisor policy ceiling" value={settings.budget_policy?.authorized_ceiling_usd == null ? `— · ${errors.some(error => error.startsWith("task_profiles:")) ? "task profiles source unavailable" : "policy ceiling not published"}` : `${settings.budget_policy.authorized_ceiling_usd} USD · source: v5_advisory service policy budget_policy.authorized_ceiling_usd · time not published`} />
        </div>
        <DataValue label="Provider billing balance" value="Unavailable" />
        <div className="v5-no-secret"><LockKeyhole size={15} /><span>Provider credentials are not exposed or editable in this dashboard.</span></div>
        <p className="v5-muted">Provider access is managed by the advisor service owner on Razer. Never enter credentials in this browser.</p>
        <p className="v5-muted">Polling last attempt: {formatTime(settings.scheduler?.last_attempt_ms, "invalid time from v5_advisory /v1/tasks scheduler.last_attempt_ms")} · {settings.scheduler?.last_status ?? "No status"} · source: v5_advisory /v1/tasks scheduler</p>
      </section>
    </div>
    <section className="v5-panel v5-task-profiles"><div className="v5-section-heading"><div><h2>Task profiles</h2><p>Model selection follows the configured task profile.</p></div></div>
      {tasks.length ? <div className="v5-profile-table"><div className="v5-profile-row v5-profile-head"><span>Task</span><span>Model</span><span>Enabled</span><span>Credential</span><span>Owner reason</span></div>{tasks.map((task, index) => <div className="v5-profile-row" key={task.task_id ?? `task-${index}`}><strong>{task.task_id ?? "Unavailable"}</strong><span>{task.model || "Unavailable"}</span><Status state={task.enabled ? "ready" : "blocked"} label={task.enabled ? "Enabled" : "Disabled"} /><span>{task.credential_status ?? "Unavailable"}</span><span>{task.reason || "No reason supplied"}</span></div>)}</div> : <EmptyState title="No task profiles returned" body="The advisor service did not provide task-specific models. No model or usage values are inferred." />}
    </section>
    <section className="v5-settings-note"><ShieldAlert size={17} /><div><strong>Budget and provider settings are read-only here</strong><p>Configure access and spend limits in the Razer service. RSI V5 does not collect API keys or save model credentials in the browser.</p></div></section>
  </>;
}
