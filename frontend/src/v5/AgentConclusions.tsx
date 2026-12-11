import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { NavLink } from "react-router-dom";
import { readWorkspace } from "./workspace-read";
import { advisorAttemptNote, agentSilence, scheduledAgentLines } from "./agent-status";
import { utcExact } from "./shown.mjs";
import { usePaperClock } from "./usePaperClock";

const activityFilters = ["All", "Agents", "Sessions"] as const;

/**
 * One line per scheduled agent for the Overview: the report's validity and the advisor's own one-line display text.
 * It never reads the owner by itself: every workspace read fans out to the owner services, so it shows what the Agents
 * views already read this session (same query key, "as read at"), and one read on request. The text is advisor output
 * that no bot reads.
 */
export function AgentConclusions() {
  const workspace = useQuery({ queryKey: ["v5-workspace"], queryFn: readWorkspace, enabled: false, retry: false });
  const [filter, setFilter] = useState<(typeof activityFilters)[number]>("All");
  const now = usePaperClock();
  const readAt = workspace.data && workspace.dataUpdatedAt ? new Date(workspace.dataUpdatedAt).toISOString().slice(0, 19).replace("T", " ") : null;
  const data = workspace.data;
  const old = !!data && workspace.isError;
  const lines = data ? scheduledAgentLines({ data }, now) : [];
  const attempt = data ? advisorAttemptNote({ data }, now) : null;
  const agents = data && Array.isArray(data.agents) ? data.agents : null;
  const sessions = data && Array.isArray(data.sessions) ? [...data.sessions].sort((a, b) => b.started_at_ms - a.started_at_ms) : null;
  const refresh = <button className="v5-button" type="button" disabled={workspace.isFetching} onClick={() => void workspace.refetch()}>{workspace.data ? "Refresh" : "Read now"}</button>;
  return <section className="v5-ops-section v5-ops-activity" aria-label="Agent conclusions">
    <header className="v5-ops-section-header">
      <h2>Agents and decisions</h2>
      <nav className="v5-ops-activity-links" aria-label="Decision records">
        <NavLink className="v5-ops-link" to="/agents/decisions">Decision history <ArrowRight size={15} aria-hidden="true" /></NavLink>
        <NavLink className="v5-ops-link" to="/decision-lineage">Research lineage <ArrowRight size={15} aria-hidden="true" /></NavLink>
      </nav>
    </header>
    <div className="v5m-card v5-ops-activity-panel">
    {data && !old && attempt && <p role="status" className="v5m-hint"><strong>{attempt.kind === "error" ? "Advisor scheduler error" : "Advisor result"}</strong> · {attempt.text}</p>}
    <p className="v5m-hint">Each conclusion is the advisor's own display text for its latest report. No bot reads it, and it places no orders.</p>
    {data && <p className="v5m-hint">{old && <><strong>Old data</strong> · </>}{readAt ? `As read at ${readAt} UTC` : "As last read"} · {refresh}</p>}
    {old && <p role="alert" className="v5m-hint">Refresh failed: {workspace.error?.message ?? "the workspace read failed"}.</p>}
    {workspace.isFetching && !workspace.data ? <p role="status" className="v5m-hint">Reading the agent reports…</p>
      : workspace.isError && !data ? <p role="alert" className="v5m-hint">Not read: {workspace.error?.message ?? "the workspace read failed"}. {refresh}</p>
      : !workspace.data ? <p className="v5m-hint">Open <NavLink to="/agents">Agents</NavLink> to read the latest reports. {refresh}</p>
      : <>
        <div className="v5-ops-filters" role="group" aria-label="Activity view">
          {activityFilters.map(value => <button key={value} type="button" aria-pressed={value === filter} onClick={() => setFilter(value)}>{value}</button>)}
        </div>
        <div className="v5-ops-activity-grid">
        {filter !== "Sessions" && <section className="v5-ops-list" aria-labelledby="agent-readings-heading">
        <h3 id="agent-readings-heading">Agent reports</h3>
        {lines.map(line => <div className="v5-ops-list-row" key={line.id}>
        <p className="v5m-hint"><NavLink to={`/agents/${line.id}`}>{line.name}</NavLink> · <strong>{old && line.state.startsWith("Current until ") ? "Marked current at last read" : line.state}</strong>
        {line.reportTime && <> · report {line.reportTime.slice(11, 19)} UTC ({line.reportAge})</>}
        </p>
        <p>{line.conclusion ? <q>{line.conclusion}</q> : "conclusion not published"}</p>
        </div>)}
        <details className="v5-ops-catalog">
          <summary>{agents ? `Agent catalog (${agents.length})` : "Agent catalog unavailable"}</summary>
          {agents?.length ? <ul>{agents.map(agent => <li key={agent.id}>
            <NavLink to={`/agents/${encodeURIComponent(agent.id)}`}>{agent.name}</NavLink>
            <span>{agent.status === "ready" ? (data ? agentSilence({ data }, agent.task_id, now) : null) ?? "Ready" : agent.status === "blocked" ? "Blocked" : "Unknown"}</span>
          </li>)}</ul> : <p>{agents ? "No agents recorded." : "The workspace did not publish an agent catalog."}</p>}
        </details>
        </section>}
        {filter !== "Agents" && <section className="v5-ops-list" aria-labelledby="session-activity-heading">
        <h3 id="session-activity-heading">Recent sessions</h3>
        {sessions?.length ? <ul>{sessions.slice(0, 5).map(session => <li className="v5-ops-list-row" key={session.id}>
          <NavLink to={`/sessions/${encodeURIComponent(session.id)}`}>{session.summary || "Session record"}</NavLink>
          <p className="v5m-hint">{session.status} · {utcExact(session.started_at_ms) ?? "Start time unavailable"}</p>
        </li>)}</ul> : <p className="v5m-hint">{sessions ? "No sessions were recorded." : "Session history was not published."}</p>}
        <NavLink className="v5-ops-link" to="/sessions">View session journal <ArrowRight size={15} aria-hidden="true" /></NavLink>
        </section>}
        </div>
      </>}
    </div>
  </section>;
}
