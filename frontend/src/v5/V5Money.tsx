import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { BarsChart, TimeSeriesChart } from "@/features/quant-ops/kit/charts";
import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { CHART, type ChartSeries } from "@/features/quant-ops/kit/series";
import { readCandleStore } from "./candle-store-api";
import { v5Api } from "./api";
import { dayCoverage, equityChange, holdReturn, latest, moneySinceStart, series, type DailyMoneyRow, type DailyRow, type MoneyRow } from "./money-model.mjs";
import { MARKET_COINS, REFERENCE } from "./market-model.mjs";
import { ownerTitleText, axis, compareDecimal, count, decimalPercentChange, fixed, ownerDisplay, pct, pnl, rationalPercent, signed, usdc, utcMin, type OwnerValueKind } from './format.mjs';
import { OwnerValue } from "./OwnerValue";
import { utcExact } from "./shown.mjs";
import { readMoney } from "./money-api";
import { useHeldCoinsMark } from "./useHeldCoinsMark";
export { readMoney } from "./money-api";
import "./market.css";

type CrossLine = { venue: string; lane: string; close: [number, number][] };
type Hold = { closes: Record<string, [number, number][] | undefined>; failures: Record<string, string> };
const RANGES = ["24h", "7d"] as const;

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
const dayShare = (row: DailyRow) => {
  if (!Number.isInteger(row.valid)) return "—";
  const slots = Math.min(288, row.valid);
  const percentage = rationalPercent(BigInt(slots) * 100n, 288n, 0);
  return percentage ? <span title={`${row.valid} / 288 slots${row.valid > 288 ? " (capped at 288)" : ""}; exact percentage ${ownerTitleText(percentage.exact)}`}>{fixed(percentage.value, 0)}%</span> : "—";
};
const at = (ms: number | null | undefined) => utcMin(ms) ?? "unknown time";
const exactCell = (value: string | null | undefined, text: string) => <span title={ownerTitleText(value ?? undefined)}>{text}</span>;

const dailyColumns: TableColumn<DailyRow>[] = [
  { id: "day", header: "Day (UTC)", value: row => new Date(row.day).toISOString().slice(0, 10), rowHeader: true, size: 100 },
  { id: "start", header: "Equity, first sample", value: row => num(row.equity_start), kind: "number", size: 120, cell: row => exactCell(row.equity_start, fixed(row.equity_start)), title: row => row.equity_first_at_ms != null ? `at ${at(row.equity_first_at_ms)}` : undefined },
  { id: "end", header: "Equity, last sample", value: row => num(row.equity_end), kind: "number", size: 120, cell: row => exactCell(row.equity_end, fixed(row.equity_end)), title: row => row.equity_last_at_ms != null ? `at ${at(row.equity_last_at_ms)}` : undefined },
  { id: "change", header: "Equity change", value: row => num(row.equity_change), kind: "number", size: 110, cell: row => exactCell(row.equity_change, pnl(row.equity_change).text), className: row => { const tone = pnl(row.equity_change).tone; return tone === "down" ? "is-down" : tone === "up" ? "is-up" : undefined; } },
  { id: "realized", header: "Closed-trade profit", value: row => num(row.realized_change), kind: "number", size: 120, cell: row => exactCell(row.realized_change, pnl(row.realized_change).text), title: () => "Change in lifetime realized P&L between the day's first and last sample with values" },
  { id: "coverage", header: "Day with values", value: row => dayCoverage(row), kind: "number", size: 100, cell: dayShare, title: row => `${row.valid} of 288 five-minute slots hold values · ${row.samples} samples recorded, ${row.gaps} of them gaps` },
];

const reportDayShare = (row: DailyMoneyRow) => {
  const slots = row.value_slots;
  if (!Number.isInteger(slots) || !Number.isInteger(row.expected_samples) || row.expected_samples <= 0) return "—";
  const percentage = rationalPercent(BigInt(slots) * 100n, BigInt(row.expected_samples), 0);
  return percentage ? <span title={`${slots} / ${row.expected_samples} slots; exact percentage ${ownerTitleText(percentage.exact)}`}>{fixed(percentage.value, 0)}%</span> : "—";
};

const equityTone = (row: DailyMoneyRow) => {
  const direction = compareDecimal(row.equity_change, "0");
  return direction === -1 ? "is-down" : direction === 1 ? "is-up" : undefined;
};

const REPORT_TITLE = "Daily report (profit and fees withheld until the owner proves continuity)";

// Sort amounts as decimals while keeping the exact strings in cells, filters and exports.
const reportColumns: TableColumn<DailyMoneyRow>[] = [
  { id: "date", header: "Day (UTC)", value: row => row.date, rowHeader: true, size: 110 },
  { id: "bot", header: "Bot", value: row => row.bot.toUpperCase(), size: 70 },
  { id: "unit", header: "Unit", value: row => row.unit, size: 100 },
  ...([
    ["equity_start", "Start equity"], ["equity_end", "End equity"],
    ["equity_change", "Equity change"], ["equity_change_pct", "Change %"],
    ["realized_pnl", "Realized PnL"], ["fees", "Fees"],
    ["unrealized_pnl_end", "Unrealized at end"], ["buys", "Buys"],
    ["sells", "Sells"], ["fills", "Fills"], ["cash_end", "Cash at end"],
    ["held_value_end", "Held value at end"],
  ] as const).map(([id, header]): TableColumn<DailyMoneyRow> => ({
    id, header, value: row => row[id], size: 155,
    sortAsDecimal: true,
    className: id === "equity_change" ? equityTone : undefined,
    sortGroup: row => row[id] === "UNAVAILABLE" ? 1 : 0,
    // Realized PnL and fees are withheld for every row; the row's data-quality note holds the reason.
    title: id === "realized_pnl" || id === "fees" ? (row: DailyMoneyRow) => row.data_quality : undefined,
  })),
  { id: "first", header: "First sample (UTC)", value: row => utcExact(row.first_at_ms) ?? "UNAVAILABLE", size: 210 },
  { id: "last", header: "Last sample (UTC)", value: row => utcExact(row.last_at_ms) ?? "UNAVAILABLE", size: 210 },
  { id: "coverage", header: "Samples recorded", value: row => row.value_slots / row.expected_samples, kind: "number", cell: reportDayShare, size: 120 },
  { id: "quality", header: "Data quality", value: row => row.data_quality, wrap: true, size: 330 },
];

/** The Money view; on Overview it is embedded under the bot cards (`embedded` turns its title into a section heading). */
export function V5Money({ embedded = false }: { embedded?: boolean } = {}) {
  const [range, setRange] = useState<(typeof RANGES)[number]>("7d");
  const money = useQuery({ queryKey: ["v5-money", range], queryFn: ({ signal }) => readMoney(range, signal), retry: false, refetchInterval: 60_000 });
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, retry: false });
  // Prices come from the candle store only where this deployment has one; otherwise the comparison says so.
  const candleConfigured = profile.data?.candle_store?.configured === true;
  const hold = useQuery({ queryKey: ["v5-money-hold"], queryFn: readHold, retry: false, refetchInterval: 15 * 60_000, enabled: candleConfigured });
  // The range picks the charts' window only. The latest figures (tiles, coins, Helm) always come from the 7-day read,
  // the same query key the Overview cards use, so choosing 24h never blanks a figure the 7-day record still holds.
  const latestRead = useQuery({ queryKey: ["v5-money", "7d"], queryFn: ({ signal }) => readMoney("7d", signal), retry: false, refetchInterval: 60_000 });
  const rows = money.data?.rows ?? [];
  // A failed latest read shows nothing older, like a failed range read ("Nothing older is shown"): react-query keeps the
  // previous data after a failed refetch, so it is dropped here rather than shown under an "unavailable" alert.
  const latestRows = latestRead.isError ? [] : latestRead.data?.rows ?? [];
  const v5 = latest(latestRows, "v5"), helm = latest(latestRows, "helm");
  const now = v5.withValues;
  const equity = now?.equity, funding = now?.initial_funding;
  const sinceStart = moneySinceStart(now);
  const sincePercent = sinceStart.value == null ? null : decimalPercentChange(equity, funding);
  const unit = now?.unit ?? "USDC";
  const equitySeries: ChartSeries[] = [{ id: "equity", label: "V5 wallet equity", color: CHART.blue, points: series(rows, "v5", "equity"), unit, format: (value, exact) => fixed(exact ?? value) }];
  const pnlSeries: ChartSeries[] = [
    { id: "realized", label: "Profit from closed trades", color: CHART.positive, points: series(rows, "v5", "realized"), format: (value, exact) => signed(exact ?? value) },
    { id: "unrealized", label: "Gain or loss on coins still held", color: CHART.negative, points: series(rows, "v5", "unrealized"), format: (value, exact) => signed(exact ?? value) },
  ];
  const coins = (now?.coins ?? {}) as Record<string, { realized: string | null; unrealized: string | null }>;
  const coinRows = Object.entries(coins).map(([coin, values]) => ({ label: coin, realized: num(values.realized), realizedExact: values.realized, unrealized: num(values.unrealized), unrealizedExact: values.unrealized }));
  const days = money.data?.daily ?? [];
  const report = money.data?.daily_report;
  const holdData = candleConfigured ? hold.data : undefined;
  const holdView = holdData ? holdReturn(holdData.closes) : null;
  // V5 over its own first and last sample in the 7-day rows. Its times are sample times; the price side is on 15-minute buckets.
  const v5View = money.data?.range === "7d" ? equityChange(rows, "v5") : null;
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
        <button className="v5m-refresh" onClick={() => { void money.refetch(); if (range !== "7d") void latestRead.refetch(); if (candleConfigured) void hold.refetch({ cancelRefetch: false }); }}><RotateCw size={14} />Refresh</button>
      </div>
    </header>
    {money.isPending ? <p role="status" className="v5m-status">Reading money samples…</p> : money.isError ? <p role="alert" className="v5m-status">{money.error.message}. Nothing older is shown.</p> : <>
      {!money.data.sampler && <p role="note" className="v5m-status">The money recorder is off in this deployment, so no new samples are being taken.</p>}
      {(money.data.recorder_errors?.count ?? 0) > 0 && <p role="alert" className="v5m-status">The recorder failed {count(money.data.recorder_errors.count)} time(s), last at {at(money.data.recorder_errors.at_ms)} ({money.data.recorder_errors.last}); those samples are missing and show as gaps.</p>}
      {latestRead.isPending ? <p role="status" className="v5m-status">Reading the latest figures…</p> : latestRead.isError && <p role="alert" className="v5m-status">Latest figures unavailable: {latestRead.error.message}. Nothing older is shown.</p>}
      {v5.newest?.gap && <p role="note" className="v5m-status">Latest V5 sample at {at(v5.newest.at_ms)} is a gap: {v5.newest.gap}. Tiles show the last sample with values{now ? ` (${at(now.at_ms)})` : ""}.</p>}

      <section className="v5m-section"><header><h2>V5 paper bot</h2><span>{now ? `as of ${at(now.at_ms)} · ${now.unit ?? "USDC"}` : latestRead.isError ? "latest figures unavailable" : latestRead.isPending ? "reading the latest figures…" : "no sample with values yet"}</span></header>
        <div className="v5m-stats v5m-stats--wide">
          <Stat label="Wallet equity" value={fixed(now?.equity)} owner={{value:now?.equity, kind:"usdc", unit:""}} unit={unit} note={sinceStart.value == null ? `Since start unavailable: ${sinceStart.reason}` : <><OwnerValue value={sinceStart.value} kind="pnl" exact={sinceStart.title} /> vs the <span title={ownerTitleText(funding ?? undefined)}>{usdc(funding, unit)}</span> start {sincePercent && <span title={`(${ownerTitleText(equity)} − ${ownerTitleText(funding)}) × 100 / ${ownerTitleText(funding)} = ${ownerTitleText(sincePercent.exact)}`}>({pct(sincePercent.value)})</span>}</>} warn={ownerDisplay(sinceStart.value, "pnl").tone === "down"} />
          <Stat label="Profit from closed trades" value={pnl(now?.realized).text} owner={{value:now?.realized, kind:"pnl"}} note="lifetime, owner accounting" />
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
            <Stat label="V5 wallet equity" value={pct(v5View?.pct)} title={v5View?.title} note={money.data.range !== "7d" ? "pick 7d to compare" : v5View?.pct == null ? "fewer than two samples with values in 7 days" : `from ${utcExact(v5View.startMs) ?? "unknown time"} to ${utcExact(v5View.endMs) ?? "unknown time"} · its own samples, not tied to the price buckets`} />
          </div>
          <p className="v5m-hint">Only the candle store's 7 days can be priced, so the comparison never reaches the trial start (2026-10-29).</p></article>
      </div>

      <section className="v5m-section"><header><h2>Day by day</h2><span>UTC days · first and last sample of each day · sort or filter any column</span></header>
        <div className="v5m-card">{days.length ? <DataTable rows={days} columns={dailyColumns} rowId={row => String(row.day)} label="V5 daily money" initialSort={{ id: "day", desc: true }} pageSize={14} dense exportName={`v5-money-daily-${range}`} /> : <p className="v5m-hint">No samples yet.</p>}</div>
      </section>

      <section className="v5m-section"><header><h2>{REPORT_TITLE}</h2><span>V5 and Helm · simulated spot money · up to 31 UTC days</span></header>
        <div className="v5m-card">{!report ? <p className="v5m-hint">UNAVAILABLE: daily report not returned by this dashboard.</p>
          : report.some(day => day.samples > 0) ? <DataTable rows={report} columns={reportColumns} rowId={row => `${row.date}-${row.bot}`} label={REPORT_TITLE} initialSort={{ id: "date", desc: true }} pageSize={14} dense exportName="daily-paper-money" />
          : <p className="v5m-hint">No samples in the report window.</p>}</div>
        <p className="v5m-hint">Equity change uses the first and last recorded samples and includes external cash flows. Amounts require the same quote unit across non-gap samples. Realized PnL and fees need restore-aware accounting lineage or authoritative interval totals from the owner.</p>
      </section>

      <section className="v5m-section"><header><h2>Helm paper bot</h2><span>{helm.newest ? `latest sample ${at(helm.newest.at_ms)}` : "no sample yet"}</span></header>
        <div className="v5m-card">{!helm.withValues ? <p className="v5m-hint">No Helm money yet{helm.newest?.gap ? `: ${helm.newest.gap.replaceAll("_", " ").toLowerCase()}` : ""}. Helm publishes profit and loss once it runs and has reports.</p> : <div className="v5m-stats">
          <Stat label="Profit from closed trades" value={pnl(helm.withValues.realized).text} owner={{value:helm.withValues.realized, kind:"pnl"}} note={`as of ${at(helm.withValues.at_ms)}`} />
          <Stat label="Gain or loss on coins still held" value={pnl(helm.withValues.unrealized).text} owner={{value:helm.withValues.unrealized, kind:"pnl"}} />
        </div>}</div>
      </section>
      <p className="v5m-hint">Limits: values come from the owners' own reads; the record starts when this dashboard's recorder started (no backfill); a missing sample stays a gap; nothing here is a trading signal.</p>
    </>}
  </div>;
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
