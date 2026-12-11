import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { BarsChart, TimeSeriesChart } from "@/features/quant-ops/kit/charts";
import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { CHART, type ChartSeries } from "@/features/quant-ops/kit/series";
import { readCandleStore } from "./candle-store-api";
import { v5Api } from "./api";
import { equityChange, holdReturn, latest, moneySinceStart, series, sessionBoundaries, type DailyMoneyRow, type MoneyRow } from "./money-model.mjs";
import { MARKET_COINS, REFERENCE } from "./market-model.mjs";
import { ownerTitleText, axis, compareDecimal, count, decimalPercentChange, fixed, ownerDisplay, pct, pnl, rationalPercent, signed, usdc, utcMin, type OwnerValueKind } from './format.mjs';
import { OwnerValue } from "./OwnerValue";
import { ownerGapWords } from "./owner-codes";
import { utcExact } from "./shown.mjs";
import { readMoney } from "./money-api";
import { useHeldCoinsMark } from "./useHeldCoinsMark";
export { readMoney } from "./money-api";
import "./market.css";

type CrossLine = { venue: string; lane: string; close: [number, number][] };
type Hold = { closes: Record<string, [number, number][] | undefined>; failures: Record<string, string> };
const RANGES = ["24h", "7d"] as const;
const DAY_MS = 86_400_000;

const HOLD_READS_IN_FLIGHT = 2;

/** Read the basket two at a time; a remounted observer rejoins the same in-flight query. */
async function readHold(): Promise<Hold> {
  // A failed coin keeps its key with no closes, so the basket is never quietly reduced to fewer coins.
  const closes: Hold["closes"] = Object.fromEntries(MARKET_COINS.map(coin => [coin, undefined])), failures: Hold["failures"] = {};
  const queue = [...MARKET_COINS];
  const worker = async () => {
    for (let coin = queue.shift(); coin; coin = queue.shift()) {
      try {
        closes[coin] = (await readCandleStore<{ series: CrossLine[] }>("cross", { asset: coin, segment: "spot", range: "7d" })).series.find(line => line.lane === REFERENCE.spot)?.close;
      } catch (error) {
        failures[coin] = error instanceof Error ? error.message : String(error);
      }
    }
  };
  await Promise.all(Array.from({ length: HOLD_READS_IN_FLIGHT }, worker));
  return { closes, failures };
}

const num = (value: string | null | undefined) => value != null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : null;
const at = (ms: number | null | undefined) => utcMin(ms) ?? "unknown time";
/** Slots to measure against: a day still in progress counts only the slots that have started; a finished day counts 288. */
const reportSlots = (row: DailyMoneyRow) => row.in_progress === true && Number.isInteger(row.elapsed_slots) ? row.elapsed_slots! : row.expected_samples;
const reportCoverage = (row: DailyMoneyRow) => {
  const slots = row.value_slots, expected = reportSlots(row);
  if (!Number.isInteger(slots) || !Number.isInteger(expected) || expected <= 0) return null;
  const percentage = rationalPercent(BigInt(slots) * 100n, BigInt(expected), 0);
  return percentage ? { text: `${fixed(percentage.value, 0)}%${row.in_progress === true ? " so far" : ""}`, exact: percentage.exact } : null;
};
const reportDayShare = (row: DailyMoneyRow) => {
  const coverage = reportCoverage(row);
  return coverage ? <span title={`${row.value_slots} / ${reportSlots(row)} slots${row.in_progress === true ? ` so far (the day is not over: ${row.expected_samples} slots in a full day)` : ""}; exact percentage ${ownerTitleText(coverage.exact)}`}>{coverage.text}</span> : "—";
};

const equityTone = (row: DailyMoneyRow) => {
  const direction = compareDecimal(row.equity_change, "0");
  return direction === -1 ? "is-down" : direction === 1 ? "is-up" : undefined;
};

// The first/last samples that carry equity, shown beside the boundary endpoints: a gap at 00:00 or 23:55 makes the
// endpoints UNAVAILABLE but does not hide the equity the owner did report inside the day.
const observedTitle = (ms: number | null | undefined) => {
  if (ms === undefined) return "Observed equity was not included in this report.";
  if (ms === null) return "no sample with equity in this day (or the unit is not verified)";
  return `observed at ${utcExact(ms)}`;
};

const DAY_TITLE = "Day by day";

// Sort amounts as decimals while keeping the exact strings in cells, filters and exports.
const reportColumns: TableColumn<DailyMoneyRow>[] = [
  { id: "date", header: "Day (UTC)", value: row => row.date, rowHeader: true, size: 110 },
  { id: "bot", header: "Bot", value: row => row.bot.toUpperCase(), size: 70 },
  { id: "unit", header: "Unit", value: row => row.unit, size: 100 },
  ...([
    ["equity_start", "Start equity"], ["equity_end", "End equity"],
    ["equity_change", "Equity change"], ["equity_change_pct", "Change %"],
    ["equity_first_observed", "First equity observed"], ["equity_last_observed", "Last equity observed"],
    ["realized_pnl", "Realized PnL"], ["fees", "Fees"],
    ["unrealized_pnl_end", "Unrealized at end"], ["buys", "Buys"],
    ["sells", "Sells"], ["fills", "Fills"], ["cash_end", "Cash at end"],
    ["held_value_end", "Held value at end"],
  ] as const).map(([id, header]): TableColumn<DailyMoneyRow> => ({
    id, header, value: row => row[id] ?? "UNAVAILABLE", size: 155,
    sortAsDecimal: true,
    className: id === "equity_change" ? equityTone : undefined,
    sortGroup: row => row[id] == null || row[id] === "UNAVAILABLE" ? 1 : 0,
    // Realized PnL and fees are withheld for every row; the row's data-quality note holds the reason.
    title: id === "realized_pnl" || id === "fees" ? (row: DailyMoneyRow) => row.data_quality
      : id === "equity_first_observed" ? (row: DailyMoneyRow) => observedTitle(row.equity_first_observed_at_ms)
      : id === "equity_last_observed" ? (row: DailyMoneyRow) => observedTitle(row.equity_last_observed_at_ms)
      : undefined,
  })),
  { id: "first", header: "First sample (UTC)", value: row => utcExact(row.first_at_ms) ?? "UNAVAILABLE", size: 210 },
  { id: "last", header: "Last sample (UTC)", value: row => utcExact(row.last_at_ms) ?? "UNAVAILABLE", size: 210 },
  { id: "coverage", header: "Slots with values", value: row => row.value_slots / reportSlots(row), kind: "number", cell: reportDayShare, size: 120 },
  { id: "quality", header: "Data quality", value: row => ownerGapWords(row.data_quality), wrap: true, size: 330 },
];
const reportExportColumns = [
  ...reportColumns.map(column => column.id === "coverage"
    ? { header: column.header, value: (row: DailyMoneyRow) => reportCoverage(row)?.text ?? "—" }
    : column),
  { header: "First equity observed at (UTC)", value: (row: DailyMoneyRow) => utcExact(row.equity_first_observed_at_ms) ?? "UNAVAILABLE" },
  { header: "Last equity observed at (UTC)", value: (row: DailyMoneyRow) => utcExact(row.equity_last_observed_at_ms) ?? "UNAVAILABLE" },
];

/** The Money view; on Overview it is embedded under the bot cards (`embedded` turns its title into a section heading). */
export function V5Money({ embedded = false }: { embedded?: boolean } = {}) {
  const [range, setRange] = useState<(typeof RANGES)[number]>("7d");
  // One read: the 7-day record, the same query key as the Overview and Bots pages. The server's 24h read differs only
  // by keeping the same rows from now_ms − 24 h, so the range picks the charts' window here, from this one response. The
  // tiles, the gap note and the charts therefore never come from two reads that disagree or fail separately.
  const money = useQuery({ queryKey: ["v5-money", "7d"], queryFn: ({ signal }) => readMoney("7d", signal), retry: false, refetchInterval: 60_000 });
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, retry: false });
  // Prices come from the candle store only where this deployment has one; otherwise the comparison says so.
  const candleConfigured = profile.data?.candle_store?.configured === true;
  const hold = useQuery({ queryKey: ["v5-money-hold"], queryFn: readHold, retry: false, refetchInterval: 15 * 60_000, enabled: candleConfigured });
  const record = money.data?.rows ?? [];
  const windowStart = range === "24h" && money.data ? money.data.now_ms - DAY_MS : null;
  const rows = windowStart === null ? record : record.filter(row => row.at_ms >= windowStart);
  const v5 = latest(record, "v5"), helm = latest(record, "helm");
  const helmBoundaries = sessionBoundaries(rows, "helm");
  const now = v5.withValues;
  const equity = now?.equity, funding = now?.initial_funding;
  const sinceStart = moneySinceStart(now);
  const sincePercent = sinceStart.value == null ? null : decimalPercentChange(equity, funding);
  const unit = now?.unit ?? "USDC";
  const equitySeries: ChartSeries[] = [{ id: "equity", label: "V5 wallet equity", color: CHART.blue, points: series(rows, "v5", "equity"), unit, format: (value, exact) => fixed(exact ?? value) }];
  const pnlSeries: ChartSeries[] = [
    { id: "realized", label: "Realized P&L, including paid fees", color: CHART.positive, points: series(rows, "v5", "realized"), format: (value, exact) => signed(exact ?? value) },
    { id: "unrealized", label: "Gain or loss on coins still held", color: CHART.negative, points: series(rows, "v5", "unrealized"), format: (value, exact) => signed(exact ?? value) },
  ];
  const coins = (now?.coins ?? {}) as Record<string, { realized: string | null; unrealized: string | null }>;
  const coinRows = Object.entries(coins).map(([coin, values]) => ({ label: coin, realized: num(values.realized), realizedExact: values.realized, unrealized: num(values.unrealized), unrealizedExact: values.unrealized }));
  const report = money.data?.daily_report;
  const reportTable = !!report && report.some(day => day.samples > 0);
  const holdData = candleConfigured ? hold.data : undefined;
  const holdView = holdData ? holdReturn(holdData.closes) : null;
  // V5 over its own first and last sample in the 7-day rows. Its times are sample times; the price side is on 15-minute buckets.
  const v5View = range === "7d" ? equityChange(rows, "v5") : null;
  const holdFailures = Object.entries(holdData?.failures ?? {});
  const holdEmpty = holdView?.missing.filter(coin => !holdData?.failures[coin]) ?? [];
  const holdUnavailable = [holdFailures.length ? `could not read 7-day closes for ${holdFailures.map(([coin, reason]) => `${coin} (${reason})`).join(", ")}` : "", holdEmpty.length ? `no 7-day closes for ${holdEmpty.join(", ")}` : ""].filter(Boolean).join("; ") || "the five coins share no first and last minute";
  // The owner publishes each 15-minute bucket under its opening time, with the bucket's last close.
  const holdNote: ReactNode = !candleConfigured ? (profile.isPending ? "Checking for the candle store…" : "No candle store in this deployment, so holding the coins cannot be priced.")
    : hold.isPending ? <span role="status">Reading 7 days of prices…</span>
    : holdView?.pct == null ? `Holding comparison unavailable: ${holdUnavailable}. The basket is never reduced to fewer coins.`
    : `from the last minute close available in the 15-minute bucket opening ${at(holdView.startS! * 1000)} to the last minute close available in the one opening ${at(holdView.endS! * 1000)}; the latest bucket may still be open.`;

  return <div className="v5m">
    <header className="v5m-head">
      <div>{embedded ? <h2>Money</h2> : <h1>Money</h1>}<p>Paper money for V5 and Helm at a glance. Recorded by this dashboard every 5 minutes{money.data?.started_at_ms ? ` since ${at(money.data.started_at_ms)}` : ""}; there is no record before that.</p></div>
      <div className="v5m-chips">
        <div role="group" aria-label="Range" className="v5m-seg">{RANGES.map(item => <button key={item} type="button" aria-pressed={range === item} onClick={() => setRange(item)}>{item}</button>)}</div>
        <button className="v5m-refresh" onClick={() => { void money.refetch(); if (candleConfigured) void hold.refetch({ cancelRefetch: false }); }}><RotateCw size={14} />Refresh</button>
      </div>
    </header>
    {money.isPending ? <p role="status" className="v5m-status">Reading money samples…</p> : money.isError ? <p role="alert" className="v5m-status">{money.error.message}. Nothing older is shown.</p> : <>
      {!money.data.sampler && <p role="note" className="v5m-status">The money recorder is off in this deployment, so no new samples are being taken.</p>}
      {(money.data.recorder_errors?.count ?? 0) > 0 && <p role="alert" className="v5m-status">The recorder failed {count(money.data.recorder_errors.count)} time(s), last at {at(money.data.recorder_errors.at_ms)} ({money.data.recorder_errors.last}); those samples are missing and show as gaps.</p>}
      {v5.newest?.gap && <p role="note" className="v5m-status">Latest V5 sample at {at(v5.newest.at_ms)} is a gap: {ownerGapWords(v5.newest.gap)}. Tiles show the last sample with values{now ? ` (${at(now.at_ms)})` : ""}.</p>}

      <section className="v5m-section"><header><h2>V5 paper bot</h2><span>{now ? `as of ${at(now.at_ms)} · ${now.unit ?? "USDC"}` : "no sample with values yet"}</span></header>
        <div className="v5m-stats v5m-stats--wide">
          <Stat label="Wallet equity" value={fixed(now?.equity)} owner={{value:now?.equity, kind:"usdc", unit:""}} unit={unit} note={sinceStart.value == null ? `Since start unavailable: ${sinceStart.reason}` : <><OwnerValue value={sinceStart.value} kind="pnl" exact={sinceStart.title} /> vs the <span title={ownerTitleText(funding ?? undefined)}>{usdc(funding, unit)}</span> start {sincePercent && <span title={`(${ownerTitleText(equity)} − ${ownerTitleText(funding)}) × 100 / ${ownerTitleText(funding)} = ${ownerTitleText(sincePercent.exact)}`}>({pct(sincePercent.value)})</span>}</>} warn={ownerDisplay(sinceStart.value, "pnl").tone === "down"} />
          <Stat label="Realized P&L, including paid fees" value={pnl(now?.realized).text} owner={{value:now?.realized, kind:"pnl"}} note="lifetime, owner accounting" />
          <HeldCoinsStat row={now} />
          <Stat label="Fees paid" value={fixed(now?.fees)} owner={{value:now?.fees, kind:"usdc", unit:""}} unit={unit} note="lifetime" />
        </div>
      </section>

      <div className="v5m-row">
        <article className="v5m-card"><h3>Wallet equity over time</h3><p className="v5m-hint">One point per 5-minute sample · lines break at gaps · hover for values</p>
          <TimeSeriesChart series={equitySeries} height={240} ariaLabel="V5 wallet equity over time" leftFormat={value => fixed(value)} leftTickFormat={value => axis(value)} emptyText="No samples in this range yet." /></article>
        <article className="v5m-card"><h3>Closed-trade profit and held-coin gain or loss</h3><p className="v5m-hint">Lifetime totals at each sample · hover for values</p>
          <TimeSeriesChart series={pnlSeries} height={240} zeroLine includeZero signed ariaLabel="V5 realized and unrealized P&L over time" leftFormat={value => signed(value)} leftTickFormat={value => axis(value, 2, true)} emptyText="No samples in this range yet." /></article>
      </div>

      <div className="v5m-row">
        <article className="v5m-card"><h3>By coin</h3><p className="v5m-hint">Lifetime closed-trade profit and held-coin gain or loss per coin, latest sample</p>
          <BarsChart rows={coinRows} bars={[{ id: "realized", label: "Closed-trade profit", color: CHART.positive }, { id: "unrealized", label: "Held-coin gain or loss", color: CHART.negative }]} height={200} ariaLabel="V5 P&L by coin" emptyText="No per-coin values in the latest sample." /></article>
        <article className="v5m-card"><h3>Against holding the five coins</h3><p className="v5m-hint">Equal weights in {MARKET_COINS.join(", ")} over the candle store's 7 days ({REFERENCE.venue} spot {REFERENCE.quote})</p>
          <div className="v5m-stats">
            <Stat label="Holding the five coins" value={pct(holdView?.pct)} title={holdView?.title} note={holdNote} />
            <Stat label="V5 wallet equity" value={pct(v5View?.pct)} title={v5View?.title} note={range !== "7d" ? "pick 7d to compare" : v5View?.pct == null ? "fewer than two samples with values in 7 days" : `from ${utcExact(v5View.startMs) ?? "unknown time"} to ${utcExact(v5View.endMs) ?? "unknown time"} · its own samples, not tied to the price buckets`} />
          </div>
          <p className="v5m-hint">Only the candle store's 7 days can be priced, so the comparison never reaches the trial start (2026-10-29).</p></article>
      </div>

      <section className="v5m-section"><header><h2>{DAY_TITLE}</h2><span>V5 and Helm · simulated spot money · the latest 31 UTC days · daily realized PnL and fees withheld until the owner proves continuity{reportTable ? " · sort or filter any column" : ""}</span></header>
        <div className="v5m-card">{!report ? <p className="v5m-hint">UNAVAILABLE: daily report not returned by this dashboard.</p>
          : reportTable ? <DataTable rows={report} columns={reportColumns} rowId={row => `${row.date}-${row.bot}`} label={DAY_TITLE} initialSort={{ id: "date", desc: true }} pageSize={14} dense exportName="daily-paper-money" exportColumns={reportExportColumns} />
          : <p className="v5m-hint">No samples in the report window.</p>}</div>
        <p className="v5m-hint">Equity change uses the first and last recorded samples and includes external cash flows. First and last equity observed are the day's first and last samples that carry equity (hover for the time); they show what the owner reported when a boundary sample is a gap, and are not a change basis. Amounts require the same quote unit across non-gap samples. Realized PnL and fees need restore-aware accounting lineage or authoritative interval totals from the owner.</p>
      </section>

      <section className="v5m-section"><header><h2>Helm paper bot</h2><span>{helm.newest ? `latest sample ${at(helm.newest.at_ms)}` : "no sample yet"}</span></header>
        <div className="v5m-card">{!helm.withValues ? <p className="v5m-hint">No Helm money yet{helm.newest?.gap ? `: ${helm.newest.gap.replaceAll("_", " ").toLowerCase()}` : ""}. Helm publishes profit and loss once it runs and has reports.</p> : <div className="v5m-stats">
          <Stat label="Realized P&L, including paid fees" value={pnl(helm.withValues.realized).text} owner={{value:helm.withValues.realized, kind:"pnl"}} note={`as of ${at(helm.withValues.at_ms)}`} />
          <Stat label="Gain or loss on coins still held" value={pnl(helm.withValues.unrealized).text} owner={{value:helm.withValues.unrealized, kind:"pnl"}} />
        </div>}
        {helm.withValues && <p className="v5m-hint" data-testid="helm-session">{helmSessionText(helm.withValues, helmBoundaries, rows.length !== record.length)}</p>}</div>
      </section>
      <p className="v5m-hint">Limits: values come from the owners' own reads; the record starts when this dashboard's recorder started (no backfill); a missing sample stays a gap; nothing here is a trading signal.</p>
    </>}
  </div>;
}

const shortId = (id: string) => id.length > 12 ? `${id.slice(0, 8)}…` : id;
const tagOf = (image: string | null) => image ? image.replace(/^.*:/, "").slice(0, 8) : null;

/** Which Helm run the latest values belong to, and where the record changes run (the runs share one series). */
function helmSessionText(row: MoneyRow, boundaries: ReturnType<typeof sessionBoundaries>, narrowed: boolean): string {
  const run = row.session_id ? `run ${shortId(row.session_id)}${tagOf(row.image_tag ?? null) ? ` (image ${tagOf(row.image_tag ?? null)})` : ""}` : "run id not recorded for this sample";
  const valued = row.valued_at_ms ? `, valued by Helm at ${at(row.valued_at_ms)}` : "";
  const changes = boundaries.length
    ? ` Run changes in this range: ${boundaries.map(item => `${at(item.at_ms)} (${shortId(item.from)}${tagOf(item.fromImage) ? ` image ${tagOf(item.fromImage)}` : ""} → ${shortId(item.to)}${tagOf(item.toImage) ? ` image ${tagOf(item.toImage)}` : ""})`).join("; ")}. Totals before and after a change belong to different runs.`
    : narrowed ? " No run change in this range." : " No run change recorded.";
  return `Latest values: ${run}${valued}.${changes}`;
}

function HeldCoinsStat({ row }: { row: MoneyRow | null }) {
  const { value, note } = useHeldCoinsMark(row);
  const shown = pnl(value);
  return <Stat label="Gain or loss on coins still held" value={shown.text} owner={{ value, kind: "pnl" }} note={note} warn={shown.tone === "down"} />;
}

function Stat({ label, value, unit, note, warn, owner, title }: { label: string; value: string; unit?: string; note?: ReactNode; warn?: boolean; owner?: { value: unknown; kind: OwnerValueKind; unit?: string }; title?: string }) {
  const tone = owner?.kind === "pnl" ? ownerDisplay(owner.value, owner.kind, { unit: owner.unit }).tone : null;
  return <div className={`v5m-stat${warn ? " is-warn" : ""}`}><span>{label}{unit && <em className="v5-phone-unit hidden not-italic"> ({unit})</em>}</span><strong title={ownerTitleText(title)} className={tone === "up" || tone === "down" ? `is-${tone}` : undefined}>{owner ? <OwnerValue {...owner} /> : value}{unit && value !== "—" && <em className="v5-desktop-unit not-italic"> {unit}</em>}</strong>{note && <small>{note}</small>}</div>;
}
