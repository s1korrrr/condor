import type { ReactNode } from "react";
import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { useQuery } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { ownerTitleText, age, count, utcMin } from './format.mjs';
import { tri } from "./shown.mjs";
import { helmCoinRow, helmCoinsNote, helmHeadline, helmLastDecision, helmRiskAmount } from "./helm-model.mjs";
import { useHelmClock } from "./useHelmClock";
import { readViewResponse } from "./money-api";
import { HelmExecutorsTable, HelmInputsList } from "./HelmDecisions";
import type { HelmExecutors, HelmInputs } from "./helm-decisions";
import { helmRailLimits } from "./risk-limits";
import { RailLimitsTable } from "./RailLimitsTable";
import "./market.css";

type Amount = number | string | null;
type HelmSignal = {
  policy?: "rsi_rebound" | "rsi_turn" | "breakout" | null;
  turn?: boolean | null; score?: number | null; minimum_score?: number | null;
  breakout?: boolean | null; trend_up?: boolean | null; require_uptrend?: boolean | null;
  at: number | null; candle_open: number | null; close: string | null;
  rsi: string | null; previous_rsi: string | null; rsi_length: number | null; oversold: string | null;
  atr_fraction: string | null; atr_length: number | null; min_atr_fraction: string | null; max_atr_fraction: string | null;
  decision: { enter: boolean | null; reason: string | null } | null;
};
export type HelmStatus = {
  generated_at: number; age_s: number; ready: boolean | null; failure: string | null; failure_reported: boolean; reasons: string[] | null;
  steps: Amount; actions: Amount; phase: string | null; profile_id: string | null; entries_held: string | null; operator_entry_paused: boolean | null;
  kill_switch: boolean | null; adaptive_actions: string | null; funding: string | null; image_tag: string | null;
  shutdown: { checkpoint: boolean | null; clean: boolean | null } | null;
  mandate: { mandate_id: string | null; revision: number | null; revocation_id: string | null; state: string | null; valid_until_ms: number | null; effective_until_ms?: number | null } | null;
  risk: { reason: string | null; latched: boolean | null; daily_loss_use: Amount; drawdown_use?: Amount; risk_reference_quote: Amount; unit: string | null; max_daily_loss_fraction?: string | null; max_drawdown_fraction?: string | null; configured_limits?: { max_daily_loss_fraction: string | null; max_drawdown_fraction: string | null } | null } | null;
  control_rejections: { count: Amount; recent: ({ action: string | null; at_ms: number | null; reason: string | null } | null)[] } | null;
  recipe_version: string | null;
  boot_id?: string | null;
  executors?: HelmExecutors | null;
  inputs?: HelmInputs | null;
  evidence?: HelmEvidence | null;
  gates: ({ gate: string | null; note: string | null } | null)[];
  symbols: { pair: string; active_amounts?: (string | null)[] | null; status: string | null; candidate_hold: string | null; bag: { held_amount: Amount; breakeven_price: Amount } | [] | null; last_decision: { at: number | null; reason: string | null } | null; signal: HelmSignal | null }[];
  withheld: number;
};
type Num = number | null;
export type HelmEvidence = {
  paper_label: string | null; image_sha256: string | null; session_checkpoint_close: string | null; restored: boolean | null;
  risk_detail: { observed_at_ms: Num; day: Num; day_baseline_pnl: string | null; peak_pnl: string | null; native_marked_pnl: string | null; protected_exits: string | null; scope_of_latch: string | null; complete: boolean | null;
    acknowledgements: { count: number; recent: ({ action: string | null; status: string | null; effective_at_ms: Num } | null)[] } | null };
  liquidity: { pairs: { pair: string; book_age_seconds: Num; age_malformed: boolean; book_received_at: Num; trade_received_at: Num; subscribed: boolean | null }[]; messages: Amount; failures: Amount;
    failures_by_stage: { connect: Amount; receive: Amount } | null; fresh_book_pairs: Amount; acknowledged_pairs: Amount; stale_inputs: Amount;
    books5: { count: Amount; mean_seconds: Num; rolling_p95_seconds: Num; max_seconds: Num } | null; trades: { count: Amount; mean_seconds: Num; rolling_p95_seconds: Num; max_seconds: Num } | null } | null;
  candle_transport: { sessions: Amount; failures: Amount } | null;
  assumptions: { book_depth: Amount; queue_priority_verified: boolean | null; quote: Amount; trade_participation: Amount } | null;
  controls: { bound: boolean | null; last_sequence: Amount } | null;
  marks: { pair: string | null; availability: string | null; price: Amount; observed_at: Num; contradiction: boolean }[];
  twin_divergence_keys: Num;
};
export type HelmRead = { state: "FRESH" | "STALE" | "UNAVAILABLE" | "UNBOUND"; reason: string; bot: string | null; observed_at?: number; status: HelmStatus | null };

export async function readHelm(): Promise<HelmRead> {
  const response = await fetch("/api/v5/helm", { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(14_000) });
  return readViewResponse<HelmRead>(response, "Helm");
}

/** Owner codes as words; anything that is not text is shown as missing, never coerced. */
const words = (value: unknown) => typeof value === "string" && value ? value.replaceAll("_", " ") : "—";
const at = (ms: number | null | undefined) => utcMin(ms) ?? "unknown time";
/** The runtime's effective end (earliest of mandate, authorization and eligibility) when it publishes one, else the mandate's own end, named as such. */
const mandateEnd = (mandate: NonNullable<HelmStatus["mandate"]>) => {
  const effectiveEnd = utcMin(mandate.effective_until_ms);
  return effectiveEnd ? `until ${effectiveEnd}` : `mandate ends ${at(mandate.valid_until_ms)} (effective end unavailable)`;
};

type CoinRow = ReturnType<typeof helmCoinRow> & { lastDecision: string };

const coinColumns: TableColumn<CoinRow>[] = [
  { id: "pair", header: "Pair", value: row => row.pair, size: 110 },
  { id: "rule", header: "Buy rule", value: row => row.rule, wrap: true, size: 175 },
  { id: "signal", header: "Where it is now", value: row => [row.rsi, row.atr, row.decision, row.owner, row.sample].join(" · "), cell: row => <CoinSignal row={row} />, wrap: true, size: 245 },
  { id: "last", header: "Last decision", value: row => row.lastDecision, cell: row => <Decision text={row.lastDecision} />, wrap: true, size: 170 },
  { id: "active", header: "Active tranches", value: row => row.active, wrap: true, size: 180 },
  { id: "bag", header: "Recovery bag", value: row => [row.held, row.bagNote].join(" "), wrap: true, size: 150,
    cell: row => <><span title={row.heldTitle}>{row.held}</span>{row.bagNote && <small>{row.bagNote}</small>}</> },
  { id: "breakeven", header: "Breakeven", value: row => row.breakeven, wrap: true, size: 150,
    cell: row => <span title={row.breakevenTitle}>{row.breakeven}</span> },
];

/** Helm page: the Helm paper bot's own published runtime state, read-only. Nothing here sends a control command. */
export function V5Helm() {
  const helm = useQuery({ queryKey: ["v5-helm"], queryFn: readHelm, retry: false, refetchInterval: 15_000 });
  const { read, ageS, nowS } = useHelmClock(helm.data, helm.dataUpdatedAt);
  const status = read?.status;
  const fresh = read?.state === "FRESH";
  // A coin row carries its own decision: rows are not unique by pair, so a pair-keyed lookup would overwrite one with another.
  const coins = status?.symbols.map(row => {
    const coin = helmCoinRow(row, { fresh: fresh && nowS != null, nowS });
    const breakeven = coin.breakeven === "—" ? "—" : `${coin.breakeven} ${row.pair.split("-")[1]}`;
    return { ...coin, breakeven, lastDecision: helmLastDecision(row, { nowS }) };
  }) ?? [];
  const coinsNote = helmCoinsNote(coins, status?.withheld);
  const rejectionCount = status?.control_rejections?.count;
  const noRejections = rejectionCount === 0 || typeof rejectionCount === "string" && /^-?0+(?:\.0+)?$/.test(rejectionCount);
  const lastAt = at(status ? status.generated_at * 1000 : null);
  const { text: headline, good, detail } = helmHeadline(read, { nowS });
  const dailyLoss = helmRiskAmount(status?.risk?.daily_loss_use);
  const riskReference = helmRiskAmount(status?.risk?.risk_reference_quote, status?.risk?.unit ?? "");
  return <div className="v5m">
    <header className="v5m-head">
      <div><h1>Helm</h1>
        {helm.isError ? <p role="alert" className="v5m-status">{helm.error.message}. Nothing older is shown.</p>
          : <p>Helm paper bot ({read?.bot ?? "helm_v5_paper"}) · its own published runtime state · read-only, no controls on this page.</p>}
      </div>
      <div className="v5m-chips"><button className="v5m-refresh" onClick={() => void helm.refetch()}><RotateCw size={14} />Refresh</button></div>
    </header>
    {helm.isPending ? <p role="status" className="v5m-status">Reading Helm status…</p> : !helm.isError && <>
      <section className={`v5m-card v5m-helm-head ${good === true ? "is-up" : good === false ? "is-down" : ""}`}>
        <strong>Helm paper bot: {headline}</strong>
        {detail && <p>{detail}</p>}
        {read!.state === "UNBOUND" ? <p>{read!.reason}. The Helm status file has to be mounted read-only into the dashboard; no state is inferred.</p> : read!.reason === "HELM_STATUS_MISSING" ? <p>No Helm status file exists in its state directory. The runtime may be stopped or still starting; nothing is shown until it publishes.</p> : status && <p>
          Last status {age(ageS ?? status.age_s)} ago{status.reasons == null ? " · reasons not published" : status.reasons.length ? ` · ${status.reasons.map(words).join(", ")}` : ""}
          {status.shutdown ? ` · shutdown ${tri(status.shutdown.clean, "clean", "not clean")}, checkpoint ${tri(status.shutdown.checkpoint, "saved", "missing")}` : ""}
          {status.failure ? ` · failure: ${status.failure}` : status.failure_reported ? " · a failure was reported but cannot be shown safely" : ""}.
        </p>}
      </section>
      {status && <>
        {!fresh && <p className="v5m-hint" role="note">Values below are as last published at {lastAt}, not the current state.</p>}
        {status.withheld > 0 && <p className="v5m-hint" role="note">{count(status.withheld)} published value(s) did not match their expected form and are not shown.</p>}
        <div className="v5m-stats v5m-stats--wide">
          <Stat label="New entries" value={status.operator_entry_paused === true ? "Paused" : status.entries_held ? "Held" : status.operator_entry_paused === false ? "Not paused" : "Not published"} note={status.entries_held ? words(status.entries_held) : status.operator_entry_paused === false ? "no entry hold published" : "pause state not published"} warn={!!status.entries_held || status.operator_entry_paused !== false} />
          <Stat label="Mandate" value={words(status.mandate?.state)} note={status.mandate ? <><span>{status.mandate.mandate_id ?? "id not published"}</span> · revision {status.mandate.revision == null ? "not published" : count(status.mandate.revision)} · {mandateEnd(status.mandate)}</> : "not published"} title={status.mandate?.revocation_id ? `Revocation id ${status.mandate.revocation_id} (shared by the mandate and its authorization)` : undefined} />
          <Stat label="Risk latch" value={tri(status.risk?.latched, "Latched", "Clear")} note={words(status.risk?.reason)} warn={status.risk?.latched !== false} />
          <Stat label="Daily loss used" value={<span className="owner-value" title={dailyLoss.exact ?? undefined} data-tone={dailyLoss.tone}>{dailyLoss.text}</span>} note={<>of the <span title={riskReference.exact ?? undefined}>{riskReference.text}</span> risk reference</>} />
          <Stat label="Kill switch" value={tri(status.kill_switch, "On", "Off")} warn={status.kill_switch !== false} />
          <Stat label="Phase · profile" value={status.phase ?? "—"} note={status.profile_id ?? undefined} />
          <Stat label="Runtime actions" value={count(status.actions)} note={`${count(status.steps)} engine steps`} />
          <Stat label="Funding" value={words(status.funding)} note={`adaptive actions ${words(status.adaptive_actions)}`} />
        </div>
        <section className="v5m-section"><header><h2>Coins</h2><span>Entry checks, active tranches and strategy recovery bags</span></header>
          {coins.length ? <>
            <p className="v5m-hint">Active tranches show remaining amounts per executor. Recovery bags and their breakeven are separate strategy readings, not a reconciliation of report-wide P&amp;L. Signals are subject to volatility checks and entry gates.</p>
            {coinsNote && <p className="v5m-hint" role="note">{coinsNote}</p>}
            <div className="v5m-card v5m-helm-table"><div className="v5m-helm-coins">
              <DataTable rows={coins} columns={coinColumns} rowId={(row, index) => `${row.pair}-${index}`} label="Helm coins" dense />
            </div></div>
            <div className="v5m-helm-mobile">{coins.map((row, index) => <article className="v5m-card v5m-helm-coin" key={index}>
              <h3>{row.pair}</h3>{row.signalPublished && <p>{row.rule}</p>}<CoinSignal row={row} />
              <dl className="v5m-kv"><dt>Last decision</dt><dd><Decision text={row.lastDecision} /></dd><dt>Active tranches</dt><dd>{row.active}</dd><dt>Recovery bag</dt><dd title={row.heldTitle}>{row.held}{row.bagNote && <small>{row.bagNote}</small>}</dd><dt>Breakeven</dt><dd title={row.breakevenTitle}>{row.breakeven}</dd></dl>
            </article>)}</div>
          </> : <p className="v5m-hint">No per-coin state published.</p>}
        </section>
        <section className="v5m-section"><header><h2>Entries and exits</h2><span>Every entry bid, fill and exit Helm published, newest first</span></header>
          <HelmExecutorsTable executors={status.executors} />
        </section>
        <section className="v5m-section"><header><h2>Decision inputs</h2><span>Grants, admission, target and faults, as Helm publishes them</span></header>
          <div className="v5m-card"><HelmInputsList inputs={status.inputs} adaptiveActions={status.adaptive_actions} /></div>
        </section>
        <section className="v5m-section"><header><h2>Loss limits</h2><span>Configured limit against use</span></header>
          <div className="v5m-card">{helmRailLimits(status.risk).length ? <RailLimitsTable rows={helmRailLimits(status.risk)} label="Helm loss limits" /> : <p className="v5m-hint">Helm did not publish its risk block.</p>}</div>
        </section>
        {!noRejections && <section className="v5m-section"><header><h2>Refused control commands</h2><span>{status.control_rejections == null ? "not published" : status.control_rejections.count == null ? "count not published" : `${count(status.control_rejections.count)} in total`} · newest first · the runtime's own reasons</span></header>
          <div className="v5m-card">{status.control_rejections?.recent.filter(Boolean).length ? <ul className="v5m-list">{status.control_rejections.recent.filter(Boolean).map((row, index) => <li key={index}><b>{words(row!.action)}</b> at {at(row!.at_ms)}: {row!.reason ?? "reason not shown"}</li>)}</ul> : <p className="v5m-hint">Not published by this runtime.</p>}</div>
        </section>}
        <p className="v5m-hint">Image {status.image_tag ?? "not published"} · status written {lastAt}.</p>
      </>}
    </>}
  </div>;
}

function CoinSignal({ row }: { row: ReturnType<typeof helmCoinRow> }) {
  if (!row.signalPublished) return <div className="v5m-helm-signal"><span className="v5m-muted">—</span><small>{row.owner}</small></div>;
  return <div className="v5m-helm-signal"><span className={row.rsi.startsWith("—") ? "v5m-muted" : undefined} title={ownerTitleText(row.rsiTitle)}>{row.rsi}</span><span className={row.atr.startsWith("—") ? "v5m-muted" : undefined}>{row.atr}</span><small>{row.decision}</small><small>{row.owner}</small><small>{row.sample}</small></div>;
}

/** One coin's last decision as Helm published it; "not published" is muted so it never reads as a value. */
function Decision({ text = "not published" }: { text?: string }) {
  return <span className={text === "not published" ? "v5m-muted" : undefined}>{text}</span>;
}

function Stat({ label, value, note, warn, title }: { label: string; value: ReactNode; note?: ReactNode; warn?: boolean; title?: string }) {
  return <div className={`v5m-stat${warn ? " is-warn" : ""}`} title={ownerTitleText(title)}><span>{label}</span><strong>{value}</strong>{note && <> <small>{note}</small></>}</div>;
}
