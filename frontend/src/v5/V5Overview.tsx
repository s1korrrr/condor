import { useQuery } from "@tanstack/react-query";
import { Activity, ArrowRight, Bot, Compass, Database, GitBranch, ListChecks } from "lucide-react";
import { NavLink } from "react-router-dom";
import { v5Api } from "./api";
import { helmHeadline } from "./helm-model.mjs";
import { latest } from "./money-model.mjs";
import { OwnerValue } from "./OwnerValue";
import { HelmMoneyEvidence } from "./HelmMoney";
import { ownerGapWords } from "./owner-codes";
import { utcExact } from "./shown.mjs";
import { readHelm } from "./V5Helm";
import { useHelmClock } from "./useHelmClock";
import { usePaperClock } from "./usePaperClock";
import { readMoney, V5Money } from "./V5Money";
import "./market.css";
import { AgentConclusions } from "./AgentConclusions";
import { V5PauseNotice } from "./V5PauseNotice";
import "./overview.css";

const flow = [
  { title: "Market inputs", description: "Candle coverage and engine inputs", to: "/system/data-feeds", icon: Database },
  { title: "Paper decisions", description: "Bot decisions and resulting activity", to: "/bots", icon: Compass },
  { title: "Release checks", description: "Readiness and open gates", to: "/system/readiness", icon: ListChecks },
  { title: "Research", description: "Experiments and explicit lineage", to: "/decision-lineage", icon: GitBranch },
  { title: "Agent review", description: "Advisor reports and reason codes", to: "/agents/decisions", icon: Bot },
];
const OWNER_MAX_AGE_S = 30; // condor/v5/paper.py
const OWNER_FUTURE_SKEW_S = 5;

/**
 * Overview, the landing page: one status card per bot (V5 and Helm) plus a System card, on top of the Money view. The
 * money figures live once, in the Money tiles below; the V5 card only says when the newest sample was taken.
 */
export function V5Overview() {
  // Same query keys as the Money and Helm pages, so these cards add no reads of their own.
  const money = useQuery({ queryKey: ["v5-money", "7d"], queryFn: ({ signal }) => readMoney("7d", signal), retry: false, refetchInterval: 60_000 });
  const helm = useQuery({ queryKey: ["v5-helm"], queryFn: readHelm, retry: false, refetchInterval: 15_000 });
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, retry: false });
  const rows = money.data?.rows ?? [];
  const v5 = latest(rows, "v5"), helmRow = latest(rows, "helm");
  const { read: helmRead, nowS } = useHelmClock(helm.data, helm.dataUpdatedAt);
  const headline = helmHeadline(helmRead, { nowS });
  const helmMoney = helmRow.withValues;
  const owner = profile.isError ? undefined : profile.data?.readiness.paper_owner;
  const nowMs = usePaperClock();
  const generated = owner?.generated_at;
  const ownerAgeS = typeof generated === "number" && Number.isFinite(generated) && generated > 0
    ? nowMs / 1000 - generated : null;
  const ownerFresh = owner?.state === "FRESH" && ownerAgeS !== null && ownerAgeS >= -OWNER_FUTURE_SKEW_S && ownerAgeS <= OWNER_MAX_AGE_S;
  const ownerReady = ownerFresh && owner.ready === true;
  const ownerStale = owner?.state === "STALE" || (owner?.state === "FRESH" && ownerAgeS !== null && ownerAgeS > OWNER_MAX_AGE_S);
  const ownerLabel = profile.isPending ? "Reading status" : ownerReady ? "Owner ready"
    : ownerFresh && owner.ready === false ? "Owner reports not ready"
    : ownerStale ? "Owner status stale" : "Owner status unavailable";
  const mandateUntil = !helm.isError && helmRead?.state === "FRESH"
    ? utcExact(helmRead.status?.mandate?.effective_until_ms) : null;
  return <div className="v5m v5-overview v5-ops-overview">
    <header className="v5-ops-header">
      <div>
        <h1>Operations overview</h1>
        <p>V5 and Helm paper trading, agent reviews, and release evidence.</p>
      </div>
      <NavLink className="v5-ops-link v5-ops-primary" to="/system/readiness">Open readiness checks <ArrowRight size={16} aria-hidden="true" /></NavLink>
    </header>
    <section className="v5-ops-section" aria-labelledby="paper-status-heading">
    <h2 id="paper-status-heading">Paper status</h2>
    <div className="v5m-row v5m-row--three v5-ops-status">
      <article className="v5m-card v5-ops-status-card">
        <h3><NavLink to="/bots">V5 paper bot</NavLink></h3>
        <V5PauseNotice />
        <p className="v5-ops-indicator" data-tone={ownerReady ? "positive" : "neutral"}><i aria-hidden="true" />{ownerLabel}</p>
        {money.isPending ? <p role="status" className="v5m-hint">Reading the money record…</p>
          : money.isError ? <p role="alert" className="v5m-hint">Money record unavailable: {money.error.message}.</p>
          : !v5.newest ? <p className="v5m-hint">Nothing recorded yet.</p>
          : <p className="v5m-hint">Newest money sample {utcExact(v5.newest.at_ms)}{v5.newest.gap ? ` · no values (${ownerGapWords(v5.newest.gap)})` : ""}.</p>}
        <p className="v5m-hint v5-ops-card-end"><NavLink to="/bots">Positions, trades and controls status →</NavLink></p>
      </article>
      <article className="v5m-card v5-ops-status-card">
        <h3><NavLink to="/helm">Helm paper bot</NavLink></h3>
        {helm.isPending ? <p role="status" className="v5m-hint">Reading Helm status…</p>
          : helm.isError ? <p role="alert" className="v5m-hint">Helm status unavailable: {helm.error.message}.</p>
          : <><p className="v5-ops-indicator" data-tone={headline.good === true ? "positive" : headline.good === false ? "attention" : "neutral"}><i aria-hidden="true" /><strong>{headline.text}</strong></p>{headline.detail && <p className="v5m-hint">{headline.detail}</p>}</>}
        {mandateUntil && <p className="v5m-hint">Effective mandate end {mandateUntil}</p>}
        {money.isPending ? <p className="v5m-hint">Reading the money record…</p> : money.isError ? <p className="v5m-hint">Money record unavailable: {money.error.message}.</p> : <>
          <HelmMoneyEvidence {...helmRow} />
          {helmMoney ? <p className="v5m-hint">Runtime realized <OwnerValue value={helmMoney.realized} kind="signed" /> · unrealized <OwnerValue value={helmMoney.unrealized} kind="signed" /> USDC</p> : !helmRow.newest && <p className="v5m-hint">Money not recorded yet.</p>}
        </>}
        <p className="v5m-hint v5-ops-card-end"><NavLink to="/helm">Helm status and coins →</NavLink></p>
      </article>
      {/* The "services running, checks need attention" sentence is derived inside the monitoring workspace from the paper
          operations export, which this page does not read; so the card links to it rather than adding a second read. */}
      <article className="v5m-card v5-ops-status-card">
        <h3><NavLink to="/system/checks">System</NavLink></h3>
        <p className="v5-ops-indicator" data-tone="neutral"><Activity size={15} aria-hidden="true" />Service monitoring</p>
        <ul className="v5-ops-plain-links">
          <li><NavLink to="/system/checks">Services, checks and alerts →</NavLink></li>
          <li><NavLink to="/system/operations">Incident history <ArrowRight size={14} aria-hidden="true" /></NavLink></li>
          <li><NavLink to="/system/engine-inputs">Engine input health <ArrowRight size={14} aria-hidden="true" /></NavLink></li>
        </ul>
      </article>
    </div>
    </section>
    <section className="v5-ops-section" aria-labelledby="workflow-heading">
      <h2 id="workflow-heading">Operating flow</h2>
      <ol className="v5-ops-flow">
        {flow.map(({ icon: Icon, title, description, to }) => <li key={to}>
          <NavLink to={to} className="v5-ops-flow-card">
            <Icon size={18} aria-hidden="true" /><strong>{title}</strong>
            <span>{description}</span><ArrowRight size={15} className="v5-ops-flow-arrow" aria-hidden="true" />
          </NavLink>
        </li>)}
      </ol>
    </section>
    <AgentConclusions />
    <V5Money embedded />
  </div>;
}
