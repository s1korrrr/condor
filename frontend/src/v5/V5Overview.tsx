import { useQuery } from "@tanstack/react-query";
import { NavLink } from "react-router-dom";
import { helmHeadline } from "./helm-model.mjs";
import { latest } from "./money-model.mjs";
import { OwnerValue } from "./OwnerValue";
import { utcExact } from "./shown.mjs";
import { readHelm } from "./V5Helm";
import { useHelmClock } from "./useHelmClock";
import { readMoney, V5Money } from "./V5Money";
import "./market.css";
import { AgentConclusions } from "./AgentConclusions";
import { V5PauseNotice } from "./V5PauseNotice";

/**
 * Overview, the landing page: one status card per bot (V5 and Helm) plus a System card, on top of the Money view. The
 * money figures live once, in the Money tiles below; the V5 card only says when the newest sample was taken.
 */
export function V5Overview() {
  // Same query keys as the Money and Helm pages, so these cards add no reads of their own.
  const money = useQuery({ queryKey: ["v5-money", "7d"], queryFn: ({ signal }) => readMoney("7d", signal), retry: false, refetchInterval: 60_000 });
  const helm = useQuery({ queryKey: ["v5-helm"], queryFn: readHelm, retry: false, refetchInterval: 15_000 });
  const rows = money.data?.rows ?? [];
  const v5 = latest(rows, "v5"), helmRow = latest(rows, "helm");
  // The same live read clock as the Helm page, so a decision ages here exactly as it does there.
  const { nowS } = useHelmClock(helm.data, helm.dataUpdatedAt);
  const headline = helmHeadline(helm.data, { nowS });
  const helmMoney = helmRow.withValues;
  return <div className="v5m v5-overview">
    <header className="v5m-head"><div><h1>Overview</h1><p>Both paper bots and their money. Simulated wallets only; nothing here places orders.</p></div></header>
    <div className="v5m-row v5m-row--three">
      <article className="v5m-card">
        <h3><NavLink to="/bots">V5 paper bot</NavLink></h3>
        <V5PauseNotice />
        {money.isPending ? <p role="status" className="v5m-hint">Reading the money record…</p>
          : money.isError ? <p role="alert" className="v5m-hint">Money record unavailable: {money.error.message}.</p>
          : !v5.newest ? <p className="v5m-hint">Nothing recorded yet.</p>
          : <p className="v5m-hint">Newest money sample {utcExact(v5.newest.at_ms)}{v5.newest.gap ? ` · no values (${String(v5.newest.gap).replaceAll("_", " ")})` : ""}.</p>}
        <p className="v5m-hint"><NavLink to="/bots">Positions, trades and controls status →</NavLink></p>
      </article>
      <article className={`v5m-card ${headline.good === true ? "is-up" : headline.good === false ? "is-down" : ""}`}>
        <h3><NavLink to="/helm">Helm paper bot</NavLink></h3>
        {helm.isPending ? <p role="status" className="v5m-hint">Reading Helm status…</p>
          : helm.isError ? <p role="alert" className="v5m-hint">Helm status unavailable: {helm.error.message}.</p>
          : <><p><strong>{headline.text}</strong></p>{headline.detail && <p className="v5m-hint">{headline.detail}</p>}</>}
        <p className="v5m-hint">{money.isPending ? "Reading the money record…" : money.isError ? `Money record unavailable: ${money.error.message}.` : helmMoney ? <>Closed trades <OwnerValue value={helmMoney.realized} kind="signed" /> · still held <OwnerValue value={helmMoney.unrealized} kind="signed" /> USDC · as of {utcExact(helmMoney.at_ms)}</> : helmRow.newest?.gap ? `Money not published: ${String(helmRow.newest.gap).replaceAll("_", " ").toLowerCase()}.` : "Money not recorded yet."}</p>
        <p className="v5m-hint"><NavLink to="/helm">Helm status and coins →</NavLink></p>
      </article>
      {/* The "services running, checks need attention" sentence is derived inside the monitoring workspace from the paper
          operations export, which this page does not read; so the card links to it rather than adding a second read. */}
      <article className="v5m-card">
        <h3><NavLink to="/system/checks">System</NavLink></h3>
        <p className="v5m-hint"><NavLink to="/system/checks">Services, checks and alerts →</NavLink></p>
      </article>
    </div>
    <AgentConclusions />
    <V5Money embedded />
  </div>;
}
