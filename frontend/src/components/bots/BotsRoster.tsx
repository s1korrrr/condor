import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { BotsPageResponse } from '@/lib/api';
import { authFetch } from '@/lib/auth-token';
import { transientReadFailure } from '@/lib/read-continuity';
import { useServer } from '@/hooks/useServer';
import { useServers } from '@/hooks/useServers';
import { displayBotName, parseTradingVisualsSources, sourcesForServer, type TradingVisualsSource } from '@/features/trading-visuals/sources';
import { buildBotPositionView, inventoryStateLabel, inventoryValueText, mixedOperationalLabel, type BotPairPosition } from '@/features/bots/position-view';
import { botHoldings, type BotHoldings } from '@/lib/fleet-holdings';
import { holdingsIssue as holdingsReadIssue, useFleetHoldings } from '@/features/quant-ops/use-fleet-holdings';
import { projectExecutionStats, projectFills, projectLifecycleDecisions, projectQuantBotSummary, projectQuantCycles, projectQuantExecution, projectRecordedDecisions, type ExecutionStats, type LifecycleDecision, type QuantBotSummary, type QuantCycles } from '@/features/bots/quant-roster';
import { formatDecimal, formatSigned, metricTone } from '@/features/quant-ops/format';
import { Heatmap, Histogram, LifecycleCounts, MetricCard, PanelFrame, RailBar, StateGlyph } from '@/features/quant-ops/primitives';
import { TileGrid } from '@/features/quant-ops/kit/grid';
import { TruthBar } from '@/features/quant-ops/kit/TruthBar';
import { DataTable } from '@/features/quant-ops/kit/DataTable';
import { FleetStrip, TradingPill, type FleetSummaryCards } from './FleetStrip';
import { useFleetSummary } from '@/features/quant-ops/use-fleet-summary';
import { botDayView, botTradingView, type BotDayView } from '@/features/bots/summary-card';
import { fleetInput } from './fleet-input';
import { StrategyChartsSlot } from './StrategyChartsSlot';
import { FleetFillsPanel } from './FleetFillsPanel';
import { botChartsHref } from '@/features/bots/chart-links';
import { projectFleetHealth, type FleetHealth } from '@/features/bots/fleet-health';
import { durationLabel, fillTotals, fleetBotFreshness, fleetLane, fleetSummaryFreshness, paperNote, projectBotStats, projectFleetTiles, splitFleetLanes, tileNote, type FleetBotInput, type FillTotals } from '@/features/bots/fleet-tiles';
import { projectFleetAggregates } from '@/features/bots/fleet-inventory';
import { pnlSeries, type PnlSeries } from '@/features/bots/pnl-series';
import { botNet, botSourceFreshness, ownerReadsFingerprint, winRateText, winRateValue } from '@/features/bots/bot-net';
import { knownLifecycle, nativeCurrent, safeStatus } from '@/lib/bot-monitoring';
import { projectBotPnl } from '@/features/bots/controller-pnl';
import { rowsPanelState, type PanelState } from '@/features/quant-ops/panel-state';
import { PriceLevels } from './NativeBotPositions';
import { BotDraftWizard } from './BotDraftWizard';
import '@/features/quant-ops/quant-ops.css';
import './bots-roster.css';

const amount = (value: unknown, unit: string | null = '') => {
  if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) return 'Unavailable';
  const decimal = formatDecimal(value, 18);
  return decimal === 'Unavailable' ? decimal : `${decimal}${unit ? ` ${unit}` : ''}`;
};
const stateLabel = (value: string | null) => safeStatus(value)?.replaceAll('_', ' ') || 'Unverified';
const ageLabel = (seconds: number | null | undefined) => seconds == null ? 'Unavailable' : seconds < 3600 ? `${Math.round(seconds / 60)}m` : seconds < 86400 ? `${(seconds / 3600).toFixed(1)}h` : `${(seconds / 86400).toFixed(1)}d`;
const stamp = (iso: string | null | undefined) => iso ? `${iso.replace('T', ' ').slice(0, 19)} UTC` : '—';
const tone = (value: string | null | undefined) => (safeStatus(value) ?? 'unknown').split(/[\s:]/)[0];
function nativeStatus(owner: BotsPageResponse['bots'][number] | undefined, now: number) {
  const status = safeStatus(owner?.status);
  return knownLifecycle(status) && !nativeCurrent(owner?.status_received_at, owner?.status_stale_after_seconds, now) ? 'stale' : status;
}
async function read(path: string, signal: AbortSignal) {
  const response = await authFetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), cache: 'no-store' });
  if (!response.ok) throw Object.assign(new Error(`Bot observation request failed (${response.status}).`), { status: response.status });
  return response.json();
}
async function readOptional(path: string, signal: AbortSignal) {
  try {
    const response = await authFetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), cache: 'no-store' });
    if (!response.ok) return { payload: null, issue: response.status === 401 || response.status === 403 ? `Access denied (${response.status})` : response.status === 404 ? 'Endpoint unavailable (404)' : `Read failed (${response.status})` };
    return { payload: await response.json(), issue: null };
  } catch {
    return { payload: null, issue: 'Read unavailable' };
  }
}

function dcaLabel(row: BotPairPosition, reportedLevel?: string | null) {
  if (reportedLevel) return `Owner stage ${reportedLevel}`;
  if (row.targetBase !== null) return `Target ${row.targetBase} ${row.baseAsset}`;
  return 'No plan stage reported';
}

export type OwnerReads = {
  bot: string; server: string; status: string | null; view: ReturnType<typeof buildBotPositionView> | null;
  statusAtMs?: number | null; statusThresholdSeconds?: number | null;
  /** This bot's `fleet-holdings.v1` entry (the only inventory source) and, without one, why. */
  holdings: BotHoldings | null; holdingsIssue: string | null;
  controller: ReturnType<typeof projectBotPnl>;
  quant: QuantBotSummary | null; cycles: QuantCycles | null; execution: ExecutionStats | null; decisions: LifecycleDecision[];
  /** Stack heartbeat and service restarts from the operations read; null until that read lands. */
  health: FleetHealth | null;
  fillTotals: FillTotals | null;
  day: PnlSeries; week: PnlSeries;
};

/** All pair rows stay in page flow. Selecting a row never hides the rest. */
export function RosterObservation({ payload, bot, now, lifecycleStatus = null, summary: summaryPayload, events, execution, cycles: cyclesPayload, day, week, dayChange, controllerTotal = null, controllerQuote = null, summaryIssue, eventsIssue, executionIssue, holdings = null, holdingsIssue = null }: {
  payload: unknown; bot: string; now: number; controllerTotal?: number | null; controllerQuote?: string | null;
  holdings?: BotHoldings | null; holdingsIssue?: string | null;
  lifecycleStatus?: string | null;
  summary?: unknown; events?: unknown; execution?: unknown; cycles?: unknown;
  day?: PnlSeries; week?: PnlSeries;
  /** This bot's 24h change from the fleet summary (`pnl_day`); `undefined` until the summary is read. */
  dayChange?: BotDayView | null;
  summaryIssue?: string | null; eventsIssue?: string | null; executionIssue?: string | null;
}) {
  let view;
  try { view = buildBotPositionView(payload, bot, now, { allowStale: true, holdings, holdingsIssue }); }
  catch (error) { return <p className="q-empty" role="status">{error instanceof Error ? error.message : 'Bot state could not be read.'}</p>; }
  const quant = projectQuantBotSummary(summaryPayload, bot, now);
  const { inventory } = view;
  const journal = projectRecordedDecisions(events, bot, now) ?? [];
  const lifecycle = projectLifecycleDecisions(events, bot, now) ?? [];
  const histogram = projectQuantExecution(execution, bot);
  const stats = projectExecutionStats(execution, bot);
  const cycles = projectQuantCycles(cyclesPayload, bot);
  const completeOrders = !view.stale && view.orders !== null && view.ordersStatus.complete === true;
  const quantPair = (row: BotPairPosition) => quant?.pairs.find(pair => pair.pair === row.pair && (pair.controllerId === row.controllerId || !pair.controllerId)) ?? null;
  const quote = inventory.quote;
  const regimes = [...new Set((quant?.pairs ?? []).map(row => row.regime).filter(Boolean))] as string[];
  const openPairs = inventory.heldPairCount;
  const entryPairs = (quant?.pairs ?? []).filter(row => row.planMode === 'ENTRIES').length;
  const exitPairs = (quant?.pairs ?? []).filter(row => row.planMode === 'EXITS').length;
  const nextConditions = [...new Set<string>(view.pairs.flatMap((row: BotPairPosition) => typeof row.planNext === 'string' && row.planNext.length > 0 ? [row.planNext] : []))];
  const nextCondition: string = nextConditions.length > 1 ? 'MIXED · see per-pair conditions' : nextConditions[0] ?? 'No owner condition recorded; see per-pair rows.';
  const retainedReport = quant?.retainedPositionNetPnl;
  const retainedValue = retainedReport?.value ?? retainedReport?.lastKnown ?? null;
  const pairPnl = inventory.unrealized;
  const dayPoints = (day?.points ?? []).map(point => point.value).filter((value): value is number => value != null);
  const trailing = view.pairs.flatMap(row => row.executors.map(executor => ({ pair: row.pair, activation: Number(executor.distance_to_trailing_activation_pct), trigger: Number(executor.distance_to_trailing_trigger_pct), state: typeof executor.trailing_state === 'string' ? executor.trailing_state : null })).filter(item => Number.isFinite(item.activation) || Number.isFinite(item.trigger)));
  const nearest = trailing.filter(item => Number.isFinite(item.activation)).sort((a, b) => a.activation - b.activation)[0] ?? null;
  const tightest = quant?.riskRails.tightest ?? null;
  const cycleState: PanelState = cycles?.stats.scored == null ? { kind: 'unavailable', reason: 'Scored cycles not reported.' } : cycles.stats.scored < cycles.stats.minSample ? { kind: 'collecting', sample: { have: cycles.stats.scored, need: cycles.stats.minSample }, reason: 'Scored closed cycles' } : { kind: 'fresh' };
  const decisionRows = journal.length ? journal.map(row => ({ key: `${row.ownerBootId}:${row.decisionId}`, at: row.occurredAt, action: row.action, id: `${row.decisionId.slice(0, 12)} · ${row.controllerId} · boot ${row.ownerBootId.slice(0, 8)}`, pair: row.pair, reasons: [...row.reasonCodes, ...row.gateResults.map(gate => [gate.name, gate.result].filter(Boolean).join(': ')).filter(Boolean)].join(' · '), links: row.linkage === 'owner' ? `Order IDs ${row.orderIds.join(', ') || '—'} · fill IDs ${row.fillIds.join(', ') || '—'}` : 'Unlinked · no owner order/fill IDs', outcome: null as string | null }))
    : lifecycle.map(row => ({ key: row.decisionId, at: row.occurredAt, action: row.action, id: `executor ${row.executorId.slice(0, 10)}…`, pair: row.pair, reasons: [...row.reasonCodes, row.decisionPrice ? `decision price ${row.decisionPrice}` : '', row.netPnl ? `net ${formatSigned(row.netPnl)}` : ''].filter(Boolean).join(' · '), links: row.linkage === 'owner' ? `${row.orderIds.length} order ID${row.orderIds.length === 1 ? '' : 's'} · ${row.fillIds.length ? `fill IDs ${row.fillIds.join(', ')}` : 'no fill'}` : 'Unlinked · no owner order IDs', outcome: row.outcome }));
  const inventoryBanner = inventory.state !== 'current' ? <p className="q-notice" role="status" data-state={inventory.state}><StateGlyph state={inventory.state === 'stale' ? { kind: 'stale', observedAt: inventory.observedAtMs === null ? null : new Date(inventory.observedAtMs).toISOString(), reason: 'Fleet holdings are not current' } : { kind: 'unavailable', reason: inventory.reason ?? 'Fleet holdings unavailable' }} /> Inventory {inventoryStateLabel(inventory)}.{inventory.state === 'stale' ? ' Units, values and PnL below are the last known holdings.' : ' Units, values and PnL are withheld.'}</p> : null;
  const staleBanner = view.stale ? <p className="q-notice" role="status" data-state="stale"><StateGlyph state={{ kind: 'stale', observedAt: view.observedAt, reason: 'Owner observation is not current' }} /> Owner observation is not current: last published {stamp(view.observedAt)} · {ageLabel(view.ageSeconds)} ago. Every value on this card is that last observation; nothing below is live.</p> : null;
  return <div className="q-bot-card" data-state={view.stale || inventory.state === 'stale' ? 'stale' : 'fresh'}>
    {staleBanner}
    {inventoryBanner}
    <div className="q-state-ribbon" data-panel-id="B11">
      <div><span>Signal regime</span><strong>{regimes.length ? <span className="q-pill" data-tone={tone(regimes.length > 1 ? 'mixed' : regimes[0])}>{regimes.length > 1 ? `MIXED · ${regimes.join(' / ')}` : regimes[0]}</span> : 'Not reported'}{quant?.lastKnown && <small className="q-block">last known</small>}</strong></div>
      <div><span>State</span><strong><span className="q-pill" data-tone={tone(mixedOperationalLabel(view.pairs))}>{mixedOperationalLabel(view.pairs)}</span></strong></div>
      <div data-panel-id="B12" data-state={inventory.state}><span>Reported inventory value</span><strong>{inventoryValueText(inventory, value => amount(value, quote))}</strong><small className="q-block">{openPairs === null ? 'Open pair count unavailable' : `${openPairs} open pair${openPairs === 1 ? '' : 's'}`} · marked PnL {pairPnl === null ? 'Unknown basis' : amount(pairPnl, quote ?? '')}</small></div>
      <div data-panel-id="B13"><span>DCA plan</span><strong>{quant?.pairs.length ? `${entryPairs} entering · ${exitPairs} exiting` : 'No plan reported'}</strong><small className="q-block">{quant?.pairs.length ? 'Per-pair target, anchor and next step in the ladder below' : 'Owner plan fields absent from this observation'}</small></div>
      <div data-panel-id="B14"><span>Inventory age</span><strong>{cycles?.inventoryAge.availability === 'available' ? `${ageLabel(cycles.inventoryAge.oldestSeconds)} oldest` : cycles ? 'No open lots' : 'Not readable'}</strong><small className="q-block">{cycles?.inventoryAge.availability === 'available' ? `value-weighted ${ageLabel(cycles.inventoryAge.weightedSeconds)} · ${cycles.inventoryAge.lots.length} lot${cycles.inventoryAge.lots.length === 1 ? '' : 's'} · from native fill times` : cycles?.inventoryAge.reason ?? 'Cycle projection not readable'}</small></div>
      <div data-panel-id="B15"><span>Trailing arm distance</span><strong>{nearest ? `${nearest.pair} ${(nearest.activation * 100).toFixed(2)}%` : trailing.length ? 'Armed' : 'No trailing executor'}</strong><small className="q-block">{nearest ? `to trailing activation · ${nearest.state ?? 'state unavailable'}` : 'Profit capture needs a marked intracycle path; the owner records only the trailing state.'}</small></div>
      <div data-panel-id="B16"><span>Risk rail use</span><strong>{tightest && tightest.limit ? `${tightest.utilization == null ? 'Usage unavailable' : `${(tightest.utilization * 100).toFixed(1)}%`} of ${formatDecimal(tightest.limit)} ${tightest.unit ?? ''}` : quant ? 'No current limit' : 'Not readable'}</strong><small className="q-block">{tightest ? `${tightest.name.replaceAll('_', ' ')} · ${tightest.state} · ${tightest.source ?? ''}` : 'No current rail observation'}</small></div>
    </div>
    <div className="q-bot-mid">
      <div data-panel-id="B17">
        <span className="q-muted">Bot PnL · controller report · full history lives in <Link to={`/capital?bot=${encodeURIComponent(bot)}`}>Capital</Link></span>
        <p className={metricTone(controllerTotal) ? `q-${metricTone(controllerTotal)}` : undefined} style={{ fontSize: 18, fontWeight: 600 }}>
          {controllerTotal === null ? '—' : formatSigned(controllerTotal)} {controllerTotal === null ? '' : controllerQuote ?? ''}
          {dayChange?.change != null && <small className={`q-kpi-delta${metricTone(dayChange.change) ? ` q-${metricTone(dayChange.change)}` : ''}`} style={{ marginLeft: 8 }} title="24h change from the fleet summary, the same figure the app shows">{formatSigned(dayChange.change)}{dayChange.unit ? ` ${dayChange.unit}` : ''} 24h{dayChange.note ? ` · ${dayChange.note}` : ''}</small>}
        </p>
        <p className="q-empty">{dayPoints.length >= 2 ? `${dayPoints.length} saved 24h observations` : day?.reason ?? 'Performance history requires a timestamped, comparable series.'}{dayChange?.change != null ? '' : ` · 24h change unavailable: ${dayChange ? dayChange.reason ?? 'not in the fleet summary' : 'fleet summary not read'}`}</p>
        <details className="q-source-details"><summary>Accounting and observation details</summary><p className="q-empty">Controller report is the headline PnL source shared with Capital. Retained-position net diagnostic: {retainedValue === null ? 'Unavailable' : `${formatSigned(retainedValue)} ${retainedReport?.unit ?? ''}`}; this excludes completed executor history and is not controller lifecycle PnL. Fee basis: {retainedReport?.feeBasis ? retainedReport.feeBasis.replaceAll('_', ' ') : 'unavailable'}. Snapshot observed {retainedReport?.observedAt ?? quant?.observedAt ?? 'Unavailable'}. 7d change {week?.change == null ? 'needs an unbroken saved week' : `${formatSigned(week.change)} ${week.quote ?? ''}`}. Open-position marked PnL: {pairPnl === null ? 'Unknown basis' : amount(pairPnl, quote ?? '')}.</p></details>
      </div>
      <div data-panel-id="B18">
        <span className="q-muted">Cycles <StateGlyph state={cycleState} /></span>
        {cycles ? <>
          <div className="q-stacked" role="img" aria-label="Cycle outcomes" style={{ marginTop: 6 }}>{(() => { const total = Object.values(cycles.counts).reduce((sum, value) => sum + value, 0) || 1; const colors: Record<string, string> = { open: 'var(--q-blue)', closed_scored: 'var(--q-positive)', ownership_transfer: 'var(--q-violet)', entry_pending: 'var(--q-cyan)', entry_unfilled: 'var(--q-neutral)', unclassified: 'var(--q-warning)' }; return Object.entries(cycles.counts).filter(([, count]) => count > 0).map(([key, count]) => <span key={key} style={{ width: `${(count / total) * 100}%`, background: colors[key] ?? 'var(--q-neutral)' }} title={`${key.replaceAll('_', ' ')} ${count}`} />); })()}</div>
          <p>{Object.entries(cycles.counts).map(([key, count]) => `${key.replaceAll('_', ' ')} ${count}`).join(' · ')}</p>
          <p className="q-empty">{cycles.stats.scored ?? '—'} scored · {cycles.stats.wins ?? '—'}W / {cycles.stats.losses ?? '—'}L{cycles.stats.winRate != null ? ` · win rate ${(cycles.stats.winRate * 100).toFixed(1)}%` : ''}{cycles.stats.expectancy ? ` · expectancy ${formatSigned(cycles.stats.expectancy)}` : ''} · {cycles.stats.fillCount ?? 'Unavailable'} fills. Transfers and unfilled entries are never wins or losses.</p>
        </> : <p className="q-empty">Cycle projection is not readable for this owner.</p>}
      </div>
      <div data-panel-id="B19">
        <span className="q-muted">Next condition</span>
        <p>{nextCondition}</p>
        <p className="q-empty">Conditions remain per pair in the inventory table. A threshold has no predicted execution time and is not a working order.</p>
      </div>
    </div>
    <div className="q-bot-cols">
      <PanelFrame panelId="B20" title="Recorded decisions" scopeLabel={journal.length ? 'Owner decision journal · stable IDs' : lifecycle.length ? 'Derived from executor lifecycle · ID-linked orders and fills' : 'Decision journal unavailable'} state={journal.length ? { kind: 'fresh' } : lifecycle.length ? { kind: 'incomplete', reason: 'No owner decision journal; entries and exits are reconstructed from executor rows linked by IDs. HOLD/BLOCKED live in the per-pair gates.' } : { kind: 'unavailable', reason: eventsIssue ?? 'No journal and no lifecycle rows.' }}>
        <DataTable label="Recorded decisions" rowId={row => row.key} rows={decisionRows} initialSort={{ id: 'at', desc: true }} pageSize={8} exportName={`${bot}-decisions.csv`}
          emptyText={`No identity-validated recorded decision journal is available${eventsIssue ? ` (${eventsIssue})` : ''}. Current state and next conditions are shown above and are not decisions.`}
          columns={[
            { id: 'at', header: 'Time (UTC)', value: row => row.at, cell: row => stamp(row.at), size: 150 },
            { id: 'action', header: 'Action', value: row => row.action, size: 150, cell: row => <><span className="q-pill" data-tone={row.action === 'BUY' ? 'holding' : row.action === 'CANCEL' ? 'flat' : row.action === 'TRANSFER' ? 'neutral' : 'building'}>{stateLabel(row.action)}</span>{row.outcome && <small className="q-block">{row.outcome}</small>}<small className="q-block" title={row.key}>{row.id}</small></>, wrap: true },
            { id: 'pair', header: 'Pair', value: row => row.pair ?? 'Unavailable', size: 90 },
            { id: 'reasons', header: 'Reasons and gates', value: row => row.reasons || 'No reason or gate details recorded.', size: 240, wrap: true },
            { id: 'links', header: 'Evidence links', value: row => row.links, size: 200, wrap: true },
          ]} />
        <p className="q-empty">Decision IDs and owner boot IDs define journal records; lifecycle records use executor IDs. Missing order/fill links stay unlinked; no nearest-time join is used.</p>
      </PanelFrame>
      <PanelFrame panelId="B21" title="Execution quality" scopeLabel={stats?.benchmarkBasis ?? 'Adverse slippage · bps'} state={histogram ? (stats && stats.sampleCount < stats.minSample ? { kind: 'collecting', sample: { have: stats.sampleCount, need: stats.minSample }, reason: 'Benchmarked fills' } : { kind: 'fresh' }) : stats ? { kind: 'collecting', sample: { have: stats.sampleCount, need: stats.minSample }, reason: `Benchmarked fills · excluded ${Object.entries(stats.excludedReasons).map(([key, count]) => `${count} ${key.toLowerCase().replaceAll('_', ' ')}`).join(', ') || 'none'}` } : { kind: 'unavailable', reason: executionIssue ?? 'no valid owner-scoped benchmark cohort' }}>
        {histogram ? <><Histogram bins={histogram.bins} unit="bps" sampleCount={histogram.sampleCount} excludedCount={histogram.excludedCount} /><p className="q-empty">{histogram.paperExcluded} simulated fills excluded{stats && Object.keys(stats.excludedReasons).length ? ` · not benchmarked: ${Object.entries(stats.excludedReasons).map(([key, count]) => `${count} ${key.toLowerCase().replaceAll('_', ' ')}`).join(', ')}` : ''}. Mean {stats?.meanBps == null ? '—' : formatSigned(stats.meanBps)} bps · median {stats?.medianBps == null ? '—' : formatSigned(stats.medianBps)} bps.</p></> : <p className="q-empty">Slippage histogram waits for fills with owner-recorded decision marks{stats ? ` (${stats.sampleCount}/${stats.minSample})` : ''}.</p>}
        {stats && <ul className="q-diag" style={{ marginTop: 8 }}>
          <li><span>Fill ratio</span><strong>{stats.fillRatio == null ? '—' : `${(stats.fillRatio * 100).toFixed(1)}%`}{!stats.orderSampleSufficient && <small> · n&lt;{stats.minSample}</small>}</strong></li>
          <li><span>Cancel / reject</span><strong>{stats.cancelRate == null ? '—' : `${(stats.cancelRate * 100).toFixed(1)}%`} / {stats.rejectRate == null ? '—' : `${(stats.rejectRate * 100).toFixed(1)}%`}</strong></li>
          <li><span>Median decision→recorded fill</span><strong>{stats.latencyMedianSeconds == null ? '—' : `${stats.latencyMedianSeconds.toFixed(1)}s`} <small>n={stats.latencySamples}</small></strong></li>
          <li><span>Maker / taker</span><strong>{stats.makerCount ?? '—'} / {stats.takerCount ?? '—'}{stats.liquidityUnclassifiedCount ? <small title="Plain limit orders may rest or cross; only post-only and market orders prove liquidity."> · {stats.liquidityUnclassifiedCount} unclassified</small> : null}</strong></li>
        </ul>}
        {stats && <p className="q-empty">Decision→recorded fill includes owner observation delay. Attested exchange execution times are shown separately in Fleet fills.</p>}
      </PanelFrame>
      <PanelFrame panelId="B22" title="Bot diagnostics" scopeLabel="Each row has its own freshness">
        <ul className="q-diag">
          <li><span>Lifecycle</span><strong>{lifecycleStatus ? stateLabel(lifecycleStatus) : 'Unavailable'}</strong></li>
          <li><span>Quant operational state</span><strong>{quant?.freshness === 'current' ? quant.state : quant?.lastKnown ? `${quant.state} · stale` : 'Unavailable / stale'}</strong></li>
          <li><span>Owner heartbeat</span><strong>{quant?.observedAt ?? 'Unavailable'}</strong></li>
          <li><span>Quant summary</span><strong>{quant?.freshness ?? summaryIssue ?? 'Unavailable'}</strong></li>
          <li><span>Execution mode</span><strong>{quant?.executionMode ?? 'Unavailable'}</strong></li>
          <li><span>Ownership evidence</span><strong>{quant?.ownershipBasis ?? 'Unavailable'}</strong></li>
          <li><span>Working orders</span><strong>{completeOrders ? String(view.orders!.length) : 'Incomplete'}</strong></li>
          <li><span>Inventory</span><strong>{inventoryStateLabel(inventory)}{inventory.paper ? ' · paper (simulated)' : ''}</strong></li>
          <li><span>Risk rails</span><strong>{quant?.riskRails.availability === 'available' ? `${quant.riskRails.rails.filter(rail => rail.limit !== null).length} published · ${quant.riskRails.rails.filter(rail => rail.state === 'absent').length} absent` : 'No current limit'}</strong></li>
          <li><span>Wallet valuation</span><strong>{quant?.wallet?.availability === 'available' ? `${quant.wallet.currency} declared` : quant?.wallet?.reason?.replaceAll('_', ' ').toLowerCase() ?? 'Unavailable'}</strong></li>
        </ul>
        {quant?.riskRails.rails.map(rail => <RailBar key={rail.name} name={rail.name} used={rail.used} limit={rail.limit} unit={rail.unit} state={rail.state} utilization={rail.utilization} />)}
        {quant?.riskRails.retained.map(rail => <p key={rail.name} className="q-muted">
          Last known · {rail.name.replaceAll('_', ' ')} · {rail.state} · {rail.used ?? '—'} / {rail.limit ?? '—'} {rail.unit}
          {' · '}{rail.utcDay != null && rail.utcDay <= 100_000_000 ? new Date(rail.utcDay * 86_400_000).toISOString().slice(0, 10) + ' UTC' : 'UTC day unknown'}
          {' · observed '}{rail.observedAt ?? 'time unknown'}
        </p>)}
      </PanelFrame>
    </div>
    <div data-panel-id="B12-pairs" data-state={inventory.state}>
      <h3 className="q-table-title">Per-pair inventory · {displayBotName(bot)}</h3>
      <DataTable<BotPairPosition> label={`Per-pair inventory · ${displayBotName(bot)}`} rowId={row => row.id} rows={view.pairs} initialSort={{ id: 'value', desc: true }} pageSize={20} exportName={`${bot}-pairs.csv`}
        emptyText="No controller positions are included in this observation."
        columns={[
          { id: 'pair', header: 'Pair', rowHeader: true, value: row => row.pair, size: 110, cell: row => <><Link to={botChartsHref(bot, row.pair)}>{row.pair}</Link>{!row.uniquePair && <small> {row.controllerId || row.id}</small>}</> },
          { id: 'state', header: 'State', value: row => stateLabel(row.phase), size: 130, cell: row => <span className="q-pill" data-tone={tone(row.phase)}>{stateLabel(row.phase)}</span> },
          { id: 'units', header: 'Units', kind: 'number', value: row => row.quantity, cell: row => row.quantity === null ? 'Unavailable' : `${row.quantity} ${row.baseAsset}`, size: 150 },
          { id: 'entry', header: 'Entry', kind: 'number', value: row => row.breakeven, cell: row => row.breakeven == null ? (row.quantity === '0' ? '—' : 'Unknown basis') : amount(row.breakeven, row.quote), size: 160 },
          { id: 'mark', header: 'Mark', kind: 'number', value: row => row.price, cell: row => amount(row.price, row.quote), size: 130 },
          { id: 'value', header: 'Marked value', kind: 'number', value: row => row.markValue, cell: row => amount(row.markValue, row.quote), size: 170 },
          { id: 'pnl', header: 'Open-position PnL', kind: 'number', value: row => row.bagPnl, cell: row => row.bagPnl == null ? (row.quantity === '0' ? '—' : 'Unknown basis') : amount(row.bagPnl, row.quote), className: row => metricTone(row.bagPnl) ? `q-${metricTone(row.bagPnl)}` : undefined, size: 180 },
          { id: 'dca', header: 'DCA', value: row => dcaLabel(row, quantPair(row)?.dcaLevel), size: 160, wrap: true },
          { id: 'plan', header: 'Plan', value: row => { const q = quantPair(row); return q?.planMode ? `${q.planMode} · target ${q.planTarget ?? '—'}${q.execs ? ` · ${q.execs}` : ''}` : null; }, cell: row => { const q = quantPair(row); return q?.planMode ? `${q.planMode} · target ${q.planTarget ?? '—'}${q.execs ? ` · ${q.execs}` : ''}` : '—'; }, size: 180, wrap: true },
          { id: 'next', header: 'Next condition', value: row => row.planNext || row.reason || row.hold ? stateLabel(row.planNext || row.reason || row.hold) : 'Owner has not reported a next condition.', size: 220, wrap: true },
          { id: 'gate', header: 'Gate', value: row => quantPair(row)?.gate ?? null, cell: row => { const gate = quantPair(row)?.gate; return gate ? <span className="q-pill" data-tone={gate === 'ready' ? 'ok' : 'blocked'} title={gate}>{gate.split(':')[0]}</span> : '—'; }, size: 110 },
          { id: 'working', header: 'Working', value: row => row.executors.length || row.pendingSells?.length ? `${row.executors.length} executor · ${row.pendingSells?.length ?? 0} sell request` : 'None reported', size: 150 },
        ]} />
    </div>
    {view.pairs.filter(row => row.price !== null).map(row => <PriceLevels key={`levels-${row.id}`} row={row}/>)}
    <section aria-label={`${bot} working orders`}>
      <h3>Owner-reported working orders</h3>
      {completeOrders ? view.orders!.length ? <ul>{view.orders!.map((order, index) => <li key={String(order.order_id ?? index)}>{String(order.pair ?? '')} {String(order.side ?? '')} {amount(order.remaining_amount_base ?? order.amount_base)}</li>)}</ul> : <p className="q-empty">No active orders in this owner observation.</p> : <p role="status" className="q-empty">No complete current owner order list. A limit-order count excludes market orders.</p>}
    </section>
    <details><summary>Source and accounting details</summary><p className="q-empty">Units, mark, marked value, entry and open-position PnL are the reporting owner's fleet holdings, the one inventory projection shared with the fleet summary and the phone. Small holdings stay in the pair table. Whole-account holdings stay in <Link to="/capital">Capital</Link>.</p></details>
  </div>;
}

/** Fill-ledger page size; a read this long is a lower bound (see `fillTotals`). */
const FILL_LEDGER_LIMIT = 500;

function useOwnerReads(source: TradingVisualsSource, page: BotsPageResponse | undefined, now: number): { reads: OwnerReads; raw: { bootstrap: ReturnType<typeof useQuery>; summary: { payload: unknown; issue: string | null } | undefined; events: { payload: unknown; issue: string | null } | undefined; execution: { payload: unknown; issue: string | null } | undefined; cycles: { payload: unknown; issue: string | null } | undefined } } {
  const encoded = encodeURIComponent(source.bot);
  const bootstrap = useQuery({ queryKey: ['native-position-observation', source.server, source.bot], queryFn: ({ signal }) => read(`/api/v1/trading-visuals/bootstrap?bot=${encoded}`, signal), refetchInterval: 10_000, retry: false });
  const summary = useQuery({ queryKey: ['native-quant-summary', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/quant-summary?bot=${encoded}`, signal), refetchInterval: 10_000, retry: false });
  const events = useQuery({ queryKey: ['native-quant-events', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/quant-events?bot=${encoded}`, signal), refetchInterval: 15_000, retry: false });
  const execution = useQuery({ queryKey: ['native-quant-execution', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/quant-execution?bot=${encoded}`, signal), refetchInterval: 30_000, retry: false });
  const cycles = useQuery({ queryKey: ['native-quant-cycles', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/quant-cycles?bot=${encoded}`, signal), refetchInterval: 30_000, retry: false });
  const day = useQuery({ queryKey: ['native-pnl-history', source.server, source.bot, '1D'], queryFn: ({ signal }) => readOptional(`/api/v1/servers/${encodeURIComponent(source.server)}/bots/${encoded}/performance-history?range=1D`, signal), refetchInterval: 30_000, retry: false });
  const week = useQuery({ queryKey: ['native-pnl-history', source.server, source.bot, '1W'], queryFn: ({ signal }) => readOptional(`/api/v1/servers/${encodeURIComponent(source.server)}/bots/${encoded}/performance-history?range=1W`, signal), refetchInterval: 60_000, retry: false });
  const holdingsQuery = useFleetHoldings(source.server);
  const holdings = botHoldings(holdingsQuery.data, source.bot), holdingsIssue = holdingsReadIssue(holdingsQuery, source.bot);
  const fills = useQuery({ queryKey: ['native-fill-ledger', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/fills?bot=${encoded}&limit=${FILL_LEDGER_LIMIT}`, signal), refetchInterval: 60_000, retry: false });
  const operations = useQuery({ queryKey: ['native-operations', source.server, source.bot], queryFn: ({ signal }) => readOptional(`/api/v1/trading-visuals/operations?bot=${encoded}`, signal), refetchInterval: 15_000, retry: false });
  const owner = page?.bots.find(item => item.bot_name === source.bot);
  let view: OwnerReads['view'] = null;
  try { if (bootstrap.data) view = buildBotPositionView(bootstrap.data, source.bot, Math.max(now, bootstrap.dataUpdatedAt), { allowStale: true, holdings, holdingsIssue }); } catch { view = null; }
  const reads: OwnerReads = {
    bot: source.bot, server: source.server, status: nativeStatus(owner, now), view, holdings, holdingsIssue,
    statusAtMs: typeof owner?.status_received_at === 'number' ? owner.status_received_at * 1000 : null, statusThresholdSeconds: owner?.status_stale_after_seconds,
    controller: projectBotPnl(page, bootstrap.data, source.bot, now),
    quant: projectQuantBotSummary(summary.data?.payload, source.bot, Math.max(now, summary.dataUpdatedAt)),
    cycles: projectQuantCycles(cycles.data?.payload, source.bot),
    execution: projectExecutionStats(execution.data?.payload, source.bot),
    decisions: projectLifecycleDecisions(events.data?.payload, source.bot, Math.max(now, events.dataUpdatedAt)) ?? [],
    health: projectFleetHealth(operations.data?.payload, source.bot, Math.max(now, operations.dataUpdatedAt)),
    fillTotals: fillTotals(projectFills(fills.data?.payload, source.bot), FILL_LEDGER_LIMIT),
    day: pnlSeries(day.data?.payload, source.bot, now, '1D'), week: pnlSeries(week.data?.payload, source.bot, now, '1W'),
  };
  return { reads, raw: { bootstrap, summary: summary.data, events: events.data, execution: execution.data, cycles: cycles.data } };
}

/** Keeps a filtered-out bot's reads (and staleness clock) live so fleet totals never freeze on a hidden owner. Same query keys as its card, so no extra requests. */
function OwnerReadsFeed({ source, page, onReads }: { source: TradingVisualsSource; page?: BotsPageResponse; onReads: (reads: OwnerReads) => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const { reads } = useOwnerReads(source, page, now);
  useEffect(() => { onReads(reads); }, [onReads, reads]);
  return null;
}

function OwnerCard({ source, page, logs, controls, onReads, summary }: { source: TradingVisualsSource; page?: BotsPageResponse; logs: ReactNode; controls?: ReactNode; onReads: (reads: OwnerReads) => void; summary: FleetSummaryCards | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const { reads, raw } = useOwnerReads(source, page, now);
  const { bootstrap } = raw;
  useEffect(() => { onReads(reads); }, [onReads, reads]);
  const pairs = reads.view?.pairs ?? [];
  const card = summary?.cards[source.bot];
  const lane = fleetLane({ ...reads, summary: card }, now);
  // A summary that does not list this bot gives no day change; a summary not yet read stays "not read".
  const dayChange = summary ? card ? botDayView(card) : null : undefined;
  return <article className="q-card q-bot-card" aria-label={`${source.bot} roster card`}>
    <header className="q-bot-head" data-panel-id="B09">
      <div>
        <h2>{displayBotName(source.bot)}</h2>
        <p className="q-muted">{source.bot} · {source.server} · {reads.quant?.ownershipBasis ?? 'ownership basis unavailable'}</p>
        <div className="q-tags">
          <span className="q-tag">{lane === 'unknown' ? 'lane unknown' : lane}</span>
          <span className="q-tag">Spot</span>
          {new Set(pairs.map(row => row.pair)).size > 1 && <span className="q-tag">Multi-pair · {new Set(pairs.map(row => row.pair)).size}</span>}
          <span className="q-tag">{reads.quant?.controllerName ? `Controller ${reads.quant.controllerName}` : 'Controller unavailable'}</span>
          <span className="q-tag">{reads.quant?.profile ? `Profile ${reads.quant.profile}` : 'Profile unavailable'}</span>
        </div>
      </div>
      <div className="q-chip-row">
        <span className="q-muted">{reads.status ? <><span className="q-pill" data-tone={tone(reads.status)}>{stateLabel(reads.status)}</span> status {reads.statusAtMs && Number.isFinite(new Date(reads.statusAtMs).getTime()) ? new Date(reads.statusAtMs).toISOString() : 'time unavailable'}</> : 'Lifecycle unavailable'}</span>
        <TradingPill view={card && summary ? botTradingView(card, now, summary.generatedAtMs) : null} />
        {controls}
        <button type="button" disabled title="Pause entries needs a verified native entry-control route. Process stop is a different operation and is not used here." data-panel-id="B10">Pause entries</button>
        <button type="button" disabled title="Settings shows effective configuration only after an owner schema inspector is enabled. Writes stay off.">Settings</button>
      </div>
    </header>
    <StrategyChartsSlot bot={source.bot} server={source.server} />
    {bootstrap.isPending ? <p className="q-empty" role="status">Reading the current bot inventory and order observation…</p> : bootstrap.isError ? <p className="q-empty" role="alert">{(bootstrap.error as Error & { status?: number }).status === 401 || (bootstrap.error as Error & { status?: number }).status === 403 ? `Owner read denied (${(bootstrap.error as Error & { status?: number }).status}).` : (bootstrap.error as Error).message} Cached inventory is withheld. <button type="button" onClick={() => void bootstrap.refetch()}>Check now</button></p> : <RosterObservation payload={bootstrap.data} lifecycleStatus={reads.status} summary={raw.summary?.payload} bot={source.bot} now={Math.max(now, bootstrap.dataUpdatedAt)} events={raw.events?.payload} execution={raw.execution?.payload} cycles={raw.cycles?.payload} day={reads.day} week={reads.week} dayChange={dayChange} controllerTotal={reads.controller.total} controllerQuote={reads.controller.quote} summaryIssue={raw.summary?.issue} eventsIssue={raw.events?.issue} executionIssue={raw.execution?.issue} holdings={reads.holdings} holdingsIssue={reads.holdingsIssue} />}
    {logs && <details><summary>Recent owner logs</summary>{logs}</details>}
  </article>;
}

const percentText = (ratio: number | null | undefined) => ratio == null ? '—' : `${(ratio * 100).toFixed(1)}%`;

function performanceFleetState(fleet: OwnerReads[], scopedCount: number): { state: PanelState; summary: string } {
  if (fleet.length !== scopedCount || scopedCount === 0) return {
    state: { kind: 'collecting', sample: { have: fleet.length, need: scopedCount || 1 }, reason: 'Bots read' },
    summary: `${fleet.length} / ${scopedCount} bots read`,
  };
  const { live, paper, unknown } = splitFleetLanes(fleet);
  const liveCurrent = live.every(reads => reads.quant?.admitted && Object.values(botSourceFreshness(reads)).every(Boolean));
  const paperCurrent = paper.every(reads => reads.status === 'reporting_only'
    && reads.view !== null && !reads.view.stale
    && reads.quant?.freshness === 'current' && reads.quant.admitted && reads.quant.executionMode === 'paper');
  if (!liveCurrent || !paperCurrent) {
    const issues = [
      !liveCurrent ? 'Live lifecycle, performance, or quant source stale or not reporting' : null,
      !paperCurrent ? 'Paper reporting runtime or qualified quant source stale or not reporting; paper native lifecycle unverified' : null,
    ].filter((issue): issue is string => issue !== null);
    return { state: { kind: 'stale', reason: issues.join('; ') }, summary: issues.join('; ') };
  }
  if (unknown.length) return { state: { kind: 'incomplete', reason: 'Lane unknown' }, summary: `Lane unknown: ${unknown.map(reads => reads.bot).join(', ')}` };
  if (paper.length) return {
    state: { kind: 'incomplete', reason: 'Live sources and paper reporting observations are current. Paper native controller performance and lifecycle are not available from this source.' },
    summary: `${live.length ? 'Live lifecycle, performance, and quant sources current; ' : ''}paper reporting runtime and quant current; paper native controller performance and lifecycle unverified`,
  };
  return { state: { kind: 'fresh' }, summary: 'Lifecycle, performance, and quant sources current' };
}

export function BotPerformanceFrame({ fleet, scopedCount, children }: { fleet: OwnerReads[]; scopedCount: number; children: ReactNode }) {
  const { state } = performanceFleetState(fleet, scopedCount);
  const paperScope = splitFleetLanes(fleet).paper.length ? ' · live lifecycle and paper reporting freshness assessed separately; paper native controller performance and lifecycle unverified' : '';
  return <PanelFrame panelId="B29" title="Bot performance" scopeLabel={`One row per registered bot · operations and execution quality${paperScope} · PnL in Capital`} state={state}>{children}</PanelFrame>;
}

export function BotPnlCell({ reads }: { reads: OwnerReads | undefined }) {
  if (!reads) return <>—</>;
  const net = botNet(reads.controller.total);
  const paper = fleetLane(reads) === 'paper';
  if (net.value == null) return paper ? <span title={reads.controller.reason ?? 'Paper simulated runtime PnL unavailable'}>Paper PnL unavailable</span> : <>—</>;
  return <>{formatSigned(net.value)} {reads.controller.quote ?? ''}{paper ? ' · paper (simulated)' : ''}</>;
}

export function FleetOverview({ inputs, now, pending }: { inputs: FleetBotInput[]; now: number; pending?: boolean }) {
  const owners = inputs.map(input => ({ name: input.name, state: fleetBotFreshness(input, now) }));
  const current = owners.filter(owner => owner.state.kind === 'fresh').length;
  const worst: PanelState = owners.length ? fleetSummaryFreshness(owners)
    : pending ? { kind: 'loading', reason: 'Discovering owners' } : { kind: 'unavailable', reason: 'No owners to report' };
  const count = `${current} of ${owners.length} owners current`;
  const showCoverage = owners.length > 0 && worst.kind !== 'fresh';
  const tiles = projectFleetTiles(inputs, now);
  return <>
    <TruthBar worst={showCoverage ? { ...worst, reason: count } : worst} owners={owners}
      sentence={!owners.length ? 'Owner coverage unknown.' : showCoverage ? 'Check each tile for coverage.' : `${count}.`} />
    {(['now', 'recorded'] as const).map(shelf => <div className="bot-roster__shelf" key={shelf}>
      <div className="bot-roster__shelf-head">
        <h2>{shelf === 'now' ? 'Now' : 'Recorded'}</h2>
        <span className="q-muted">{shelf === 'now' ? 'Owner observations · check coverage and age' : 'Saved records · not a current status'}</span>
      </div>
      <TileGrid label={`Fleet ${shelf}`} min={170} max={7} panelId={shelf === 'now' ? 'B-fleet-tiles' : 'B-fleet-recorded'}>
        {tiles.filter(tile => tile.shelf === shelf).map(tile => <MetricCard key={tile.id} panelId={tile.id} title={tile.title} value={tile.value} unit={tile.unit}
          state={shelf === 'recorded' && tile.state.kind === 'fresh' ? undefined : tile.state} note={tileNote(tile)} />)}
      </TileGrid>
    </div>)}
  </>;
}

export function BotsRoster({ page, renderControls, renderLogs, allowDrafts = true, ownerUnavailableReason }: { allowDrafts?: boolean; ownerUnavailableReason?: string; page?: BotsPageResponse; renderControls?: (bot: string) => ReactNode; renderLogs: (bot: string) => ReactNode }) {
  const { server } = useServer();
  const servers = useServers();
  const [search, setSearch] = useState('');
  const [lifecycle, setLifecycle] = useState('all');
  const [compact, setCompact] = useState(false);
  const [grid, setGrid] = useState(true);
  const [draft, setDraft] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const [readsByBot, setReadsByBot] = useState<Record<string, OwnerReads>>({});
  const onReads = useMemo(() => (reads: OwnerReads) => setReadsByBot(current => {
    const key = `${reads.server}:${reads.bot}`;
    if (current[key] && ownerReadsFingerprint(current[key]) === ownerReadsFingerprint(reads)) return current;
    return { ...current, [key]: reads };
  }), []);
  // Day change and trading capability come from the server's fleet summary, the same source the app reads.
  const fleetSummary = useFleetSummary(server ?? null, 'full');
  const summaryCards = useMemo<FleetSummaryCards | null>(() => fleetSummary.data ? { cards: Object.fromEntries(fleetSummary.data.bots.map(card => [card.bot, card])), generatedAtMs: fleetSummary.data.generated_at_ms } : null, [fleetSummary.data]);
  const sources = useQuery({ queryKey: ['native-command-desk-sources'], queryFn: async ({ signal }) => parseTradingVisualsSources(await read('/api/v1/trading-visuals/sources', signal)), retry: false, refetchInterval: 30_000 });
  const visible = !sources.isError || transientReadFailure(sources.error) ? sources.data ?? [] : [];
  const scoped = sourcesForServer(visible, server, servers.data ?? []);
  const query = search.trim().toLowerCase();
  const filtered = scoped.filter(source => {
    const controllerMatches = (page?.controllers ?? []).some(row => row.bot_name === source.bot
      && [row.controller_id, row.controller_name, row.trading_pair].some(value => value?.toLowerCase().includes(query)));
    if (query && !source.bot.toLowerCase().includes(query) && !displayBotName(source.bot).toLowerCase().includes(query) && !controllerMatches) return false;
    const owner = page?.bots.find(item => item.bot_name === source.bot);
    if (lifecycle !== 'all') return nativeStatus(owner, now) === lifecycle;
    return true;
  });
  const readsFor = (source: TradingVisualsSource) => {
    const reads = readsByBot[`${source.server}:${source.bot}`];
    return reads && { ...reads, summary: summaryCards?.cards[source.bot] };
  };
  const fleet = scoped.map(readsFor).filter(Boolean);
  const complete = fleet.length === scoped.length && scoped.length > 0;
  // Whole-fleet KPIs: every registered LIVE bot contributes, whether or not it passes the page filter. Paper bots keep
  // their cards and table rows but are only counted separately.
  const inputs = scoped.map(source => fleetInput(source.bot, readsByBot[`${source.server}:${source.bot}`], page, summaryCards));
  const statsFor = (source: TradingVisualsSource) => { const reads = readsByBot[`${source.server}:${source.bot}`]; return reads ? projectBotStats(fleetInput(source.bot, reads, page, summaryCards), now) : null; };
  const netFor = (reads: OwnerReads) => botNet(reads.controller.total);
  const { live, paper, unknown } = splitFleetLanes(inputs, now);
  const { assets, heatCells, funnel, inventory: inventoryRows, inventoryTotal, incomplete, quotes } = projectFleetAggregates(inputs.map(input => ({ ...input, holdings: input.holdings ?? null })), now);
  const liveScope = (paper.length ? ` · live bots only, ${paperNote(paper.length)}` : '') + (unknown.length ? ` · ${unknown.length} lane unknown, not counted` : '');
  const inventoryScope = liveScope + (incomplete.length ? ' · stale or incomplete: ' + incomplete.join(', ') : '')
    + (quotes.length > 1 ? ' · different quotes, no common total' : quotes.length ? ' · ' + quotes[0] : '');
  const inventoryState: PanelState = incomplete.length ? { kind: 'incomplete', reason: 'Missing current, complete holdings: ' + incomplete.join(', ') }
    : heatCells.length ? { kind: 'fresh' } : { kind: 'unavailable', reason: 'No current pair inventory.' };
  const ladder = fleet.flatMap(reads => (reads.quant?.pairs ?? []).map(pair => ({ bot: reads.bot, ...pair })));
  const staleOwners = fleet.filter(reads => reads.quant != null && reads.quant.freshness !== 'current').map(reads => ({ name: displayBotName(reads.bot), observedAt: reads.quant!.observedAt ?? null }));
  const rowsState = (count: number, emptyReason: string): PanelState => rowsPanelState(count, emptyReason, staleOwners);
  const events = fleet.flatMap(reads => reads.decisions.map(row => ({ ...row, bot: reads.bot }))).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 40);
  const performance = performanceFleetState(fleet, scoped.length);
  const botIds = scoped.map(source => source.bot);
  // Live and paper fills are two separate feeds; a paper bot is never a chip of the live one.
  const liveBotIds = live.map(input => input.bot), paperBotIds = paper.map(input => input.bot);
  return <div className={`bot-roster${compact ? ' bot-roster--compact' : ''}`} data-quant-ops="bots">
    <header className="q-page-head">
      <div>
        <p className="q-muted" data-panel-id="S01">{ownerUnavailableReason ? "Bots · native owner unbound" : <>Bots · {scoped.length} registered</>}</p>
        <h1>Bots</h1>
        <p className="q-kicker" data-panel-id="S02">Operations across the whole bot set: executors, positions, orders, trades, fees and execution quality. Money PnL and wallet history live in Capital.</p>
      </div>
      <div className="q-chip-row" data-panel-id="B06">
        <input className="q-search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search bots, pairs, incidents" aria-label="Search bots" data-panel-id="S04" />
        <select aria-label="Lifecycle filter" value={lifecycle} onChange={event => setLifecycle(event.target.value)}>
          <option value="all">All bots</option>
          <option value="running">Running</option>
          <option value="stopped">Stopped</option>
        </select>
        {(search || lifecycle !== 'all') && <button type="button" className="q-chip" onClick={() => { setSearch(''); setLifecycle('all'); }}>Reset</button>}
        <button type="button" className="q-chip" aria-pressed={grid} onClick={() => setGrid(value => !value)} title="Grid shows the bot cards; list shows only the performance table." data-panel-id="S07">{grid ? 'Grid' : 'List'}</button>
        <button type="button" className="q-chip" aria-pressed={compact} onClick={() => setCompact(value => !value)} title="Changes local display density only." data-panel-id="B07">{compact ? 'Comfortable density' : 'Compact density'}</button>
        {allowDrafts && <button type="button" className="q-chip" onClick={() => setDraft(true)} title="New Bot prepares a local draft with execution_authorized=false. Live launch is a separate sealed deployment." data-panel-id="B08">+ New Bot</button>}
      </div>
    </header>
    <FleetOverview inputs={inputs} now={now} pending={sources.isPending} />
    {sources.isError && <p role="alert" className="q-notice">{sources.error.message} <button type="button" onClick={() => void sources.refetch()}>Check now</button></p>}
    {sources.isPending && <p className="q-empty" role="status">Discovering authorized bot owners…</p>}
    {!sources.isPending && !filtered.length && <p className="q-empty" role="status">{ownerUnavailableReason ?? "No authorized bot source is available for this selection."}</p>}
    {scoped.length > 0 && !complete && <p className="q-empty" role="status">Reading owner observations: {fleet.length} of {scoped.length} bots read. Tiles cover the bots read so far.</p>}
    <FleetStrip sources={grid ? filtered : []} readsByBot={readsByBot} page={page} now={now} summary={summaryCards} />
    {scoped.length > 0 && <StrategyChartsSlot bots={botIds} server={server ?? null} />}
    <BotPerformanceFrame fleet={fleet} scopedCount={scoped.length}>
      <DataTable label="Bot performance" rowId={source => `${source.server}:${source.bot}`} rows={filtered} initialSort={{ id: 'bot', desc: false }} exportName="bot-performance.csv" emptyText="No registered bot matches the filter."
        columns={[
          { id: 'bot', header: 'Bot', rowHeader: true, value: source => displayBotName(source.bot), size: 150 },
          { id: 'status', header: 'Status', value: source => readsByBot[`${source.server}:${source.bot}`]?.status ?? null, size: 130, cell: source => { const reads = readsByBot[`${source.server}:${source.bot}`]; const card = summaryCards?.cards[source.bot]; const trading = card && summaryCards ? botTradingView(card, now, summaryCards.generatedAtMs) : null; return <><span className="q-pill" data-tone={tone(reads?.status ?? 'unknown')}>{stateLabel(reads?.status ?? null)}</span>{reads?.view?.stale && <small className="q-block">observation {ageLabel(reads.view.ageSeconds)} old</small>}{trading?.text && <small className="q-block"><TradingPill view={trading} /></small>}</>; } },
          { id: 'controller', header: 'Controller', value: source => readsByBot[`${source.server}:${source.bot}`]?.quant?.controllerName ?? '—', size: 150 },
          { id: 'executors', header: 'Executors / cycles', value: source => {
            const stats = statsFor(source);
            return stats?.executors == null ? null : stats.executors + (stats.executorsBasis === 'runtime' ? ' active executors' : ' last open cycles');
          }, size: 150 },
          { id: 'positions', header: 'Positions', kind: 'number', value: source => statsFor(source)?.held ?? null, cell: source => { const stats = statsFor(source); return stats?.held == null ? '—' : `${stats.held} / ${stats.registered}`; }, size: 90 },
          { id: 'orders', header: 'Orders', kind: 'number', value: source => statsFor(source)?.orders ?? null, size: 80 },
          { id: 'pending', header: 'Entries pending', kind: 'number', value: source => statsFor(source)?.pendingEntries ?? null, size: 110 },
          { id: 'trades', header: 'Trades', kind: 'number', value: source => statsFor(source)?.fills ?? null, size: 80 },
          { id: 'win', header: 'Win rate %', kind: 'number', value: source => { const stats = readsByBot[`${source.server}:${source.bot}`]?.cycles?.stats; return stats ? winRateValue(stats) : null; }, cell: source => { const cycles = readsByBot[`${source.server}:${source.bot}`]?.cycles; return cycles ? `${winRateText(cycles.stats)} · ${cycles.stats.wins ?? '—'}W/${cycles.stats.losses ?? '—'}L` : '—'; }, size: 120 },
          { id: 'fill', header: 'Fill ratio %', kind: 'number', value: source => { const ratio = statsFor(source)?.fillRatio; return ratio == null ? null : Number((ratio * 100).toFixed(1)); }, cell: source => percentText(statsFor(source)?.fillRatio), size: 90 },
          { id: 'fees', header: 'Fees', kind: 'number', value: source => statsFor(source)?.fees ?? null, cell: source => { const stats = statsFor(source); return stats?.fees == null ? '—' : `${formatDecimal(stats.fees, 4)}${stats.volume ? ` · ${((stats.fees / stats.volume) * 10_000).toFixed(1)} bps` : ''}`; }, size: 130 },
          { id: 'latency', header: 'Decision→recorded (s)', kind: 'number', value: source => readsByBot[`${source.server}:${source.bot}`]?.execution?.latencyMedianSeconds ?? null, cell: source => { const value = readsByBot[`${source.server}:${source.bot}`]?.execution?.latencyMedianSeconds; return value == null ? '—' : `${value.toFixed(1)}s`; }, title: () => 'Decision→recorded fill includes owner observation delay; it is not exchange execution latency.', size: 150 },
          { id: 'heartbeat', header: 'Last report', kind: 'number', value: source => { const age = statsFor(source)?.heartbeatAgeSeconds; return age == null ? null : Math.round(age); }, cell: source => { const age = statsFor(source)?.heartbeatAgeSeconds; return age == null ? '—' : `${durationLabel(age)} ago`; }, size: 100 },
          { id: 'pnl', header: 'PnL (Capital has detail)', kind: 'number', value: source => { const reads = readsByBot[`${source.server}:${source.bot}`]; return reads ? netFor(reads).value : null; }, cell: source => <BotPnlCell reads={readsFor(source)} />, className: source => { const reads = readsByBot[`${source.server}:${source.bot}`]; const toneName = metricTone(reads ? netFor(reads).value : null); return toneName ? `q-${toneName}` : undefined; }, size: 150 },
        ]} />
      <p className="q-empty">Decision→recorded fill includes owner observation delay. Attested exchange execution times are shown separately in Fleet fills.</p>
    </BotPerformanceFrame>
    {liveBotIds.length > 0 && server && <FleetFillsPanel server={server} bots={liveBotIds} />}
    {paperBotIds.length > 0 && server && <FleetFillsPanel server={server} bots={paperBotIds} scope="paper" />}
    {allowDrafts && draft && <BotDraftWizard bots={scoped.map(item => item.bot)} onClose={() => setDraft(false)} />}
    {filtered.map(source => <OwnerCard key={`${source.server}:${source.bot}`} source={source} page={page} logs={renderLogs(source.bot)} controls={renderControls?.(source.bot)} onReads={onReads} summary={summaryCards}/>)}
    {scoped.filter(source => !filtered.includes(source)).map(source => <OwnerReadsFeed key={`${source.server}:${source.bot}:feed`} source={source} page={page} onReads={onReads} />)}
    <div className="q-bot-cols">
      <PanelFrame panelId="B30" title="Position inventory by symbol" scopeLabel={`Bot-owned units and marked value · wallet remainder stays in Capital${inventoryScope}`} state={inventoryState}>
        <DataTable label="Position inventory by symbol" rowId={([asset]) => asset} rows={inventoryRows} initialSort={{ id: 'value', desc: true }} dense emptyText="No owned units reported."
          columns={[
            { id: 'asset', header: 'Symbol', rowHeader: true, value: ([asset]) => asset, size: 80 },
            { id: 'positions', header: 'Positions', kind: 'number', value: ([, row]) => row.positions, size: 80 },
            { id: 'units', header: 'Units', kind: 'number', value: ([, row]) => row.units, cell: ([, row]) => formatDecimal(row.units, 8), size: 110 },
            { id: 'value', header: 'Value', kind: 'number', value: ([, row]) => row.value, cell: ([, row]) => row.value == null ? 'Mark incomplete' : formatDecimal(row.value), size: 90 },
            { id: 'share', header: '% of owned', kind: 'number', value: ([, row]) => row.value == null || !inventoryTotal ? null : Number(((row.value / inventoryTotal) * 100).toFixed(1)), cell: ([, row]) => row.value == null || !inventoryTotal ? '—' : `${((row.value / inventoryTotal) * 100).toFixed(1)}%`, size: 90 },
            { id: 'oldest', header: 'Oldest lot (h)', kind: 'number', value: ([, row]) => row.oldest == null ? null : Number((row.oldest / 3600).toFixed(1)), cell: ([, row]) => row.oldest == null ? '—' : `${(row.oldest / 3600).toFixed(1)}h`, title: ([, row]) => row.oldest == null ? undefined : ageLabel(row.oldest), size: 100 },
          ]} />
      </PanelFrame>
      <PanelFrame panelId="B24" title="Symbol exposure heatmap" scopeLabel={`Marked owned value per bot and asset · hatched = no mark${inventoryScope}`} state={inventoryState}>
        {heatCells.length ? <Heatmap mode="magnitude" metricLabel="Owned exposure" unitLabel="marked quote value in each bot’s quote currency" rows={[...new Set(heatCells.map(cell => cell.row))]} columns={assets} cells={heatCells} /> : <p className="q-empty">No marked owned value to plot.</p>}
      </PanelFrame>
      <PanelFrame panelId="B31" title="Order lifecycle event counts" scopeLabel={`Independent lifetime counts · no joined cohort or conversion rate${liveScope}`} state={funnel.length ? { kind: 'fresh' } : { kind: 'unavailable', reason: 'No lifecycle rows are readable yet.' }}>
        <LifecycleCounts stages={funnel} />
      </PanelFrame>
    </div>
    <div className="q-bot-cols">
      <PanelFrame panelId="B32" title="DCA ladder state" scopeLabel="Owner plan per pair · mode, target, anchor, next step" state={rowsState(ladder.length, 'No owner plan fields in the current observation.')}>
        <DataTable label="DCA ladder state" rowId={row => `${row.bot}:${row.controllerId ?? row.pair}`} rows={ladder} dense emptyText="No plan rows."
          columns={[
            { id: 'pair', header: 'Pair', rowHeader: true, value: row => row.pair, cell: row => <Link to={botChartsHref(row.bot, row.pair)}>{row.pair}</Link>, size: 90 },
            { id: 'mode', header: 'Mode', value: row => row.planMode ?? '—', cell: row => <span className="q-pill" data-tone={row.planMode === 'EXITS' ? 'holding' : 'building'}>{row.planMode ?? '—'}</span>, size: 90 },
            { id: 'target', header: 'Target', kind: 'number', value: row => row.planTarget ?? null, cell: row => row.planTarget ?? '—', size: 90 },
            { id: 'anchor', header: 'Anchor', kind: 'number', value: row => row.planAnchor ?? null, cell: row => row.planAnchor ?? '—', size: 90 },
            { id: 'slice', header: 'Slice', value: row => row.dcaLevel ?? '—', size: 70 },
            { id: 'next', header: 'Next', value: row => row.planNext ?? '—', size: 140, wrap: true },
            { id: 'score', header: 'Score', kind: 'number', value: row => row.score ?? null, cell: row => row.score ?? '—', size: 70 },
            { id: 'execs', header: 'Execs', value: row => row.execs ?? '—', size: 70 },
          ]} />
      </PanelFrame>
      <PanelFrame panelId="B33" title="Next conditions" scopeLabel="Owner-recorded conditions and gates · not forecasts" state={rowsState(ladder.length, 'No owner conditions in the current observation.')}>
        <DataTable label="Next conditions" rowId={row => `${row.bot}:${row.controllerId ?? row.pair}:next`} rows={ladder} dense emptyText="No conditions."
          columns={[
            { id: 'bot', header: 'Bot', value: row => displayBotName(row.bot), size: 110 },
            { id: 'pair', header: 'Pair', rowHeader: true, value: row => row.pair, size: 90 },
            { id: 'state', header: 'State', value: row => stateLabel(row.state), cell: row => <span className="q-pill" data-tone={tone(row.state)}>{stateLabel(row.state)}</span>, size: 110 },
            { id: 'condition', header: 'Condition', value: row => row.planNext ?? row.nextCondition ?? '—', size: 170, wrap: true },
            { id: 'gate', header: 'Gate', value: row => row.gate ?? '—', cell: row => row.gate === 'ready' ? <span className="q-pill" data-tone="ok">ready</span> : <span className="q-pill" data-tone="blocked" title={row.gate ?? ''}>{row.gate ? row.gate.split(':')[0] : '—'}</span>, size: 100 },
          ]} />
      </PanelFrame>
      <PanelFrame panelId="B22-fleet" title="Bot health" scopeLabel="One line per bot · independent states">
        <ul className="q-diag">
          {fleet.map(reads => <li key={`${reads.server}:${reads.bot}`}><span>{displayBotName(reads.bot)}</span><strong>{reads.quant?.freshness === 'current' ? 'heartbeat fresh' : 'heartbeat stale'} · {reads.quant?.riskRails.availability === 'available' ? 'rails published' : 'no rails'} · {reads.view ? `${reads.view.pairs.length} pairs${reads.view.stale ? ` (last known ${ageLabel(reads.view.ageSeconds)} ago)` : ''}` : 'inventory unread'} · {reads.execution?.fillRatio == null ? 'no fills' : `fill ${(reads.execution.fillRatio * 100).toFixed(0)}%`}{reads.health?.heartbeat.bootId ? ` · boot ${reads.health.heartbeat.bootId.slice(0, 8)}` : ''}</strong></li>)}
          {!fleet.length && <li><span>No bot read yet</span><strong>—</strong></li>}
        </ul>
      </PanelFrame>
    </div>
    <PanelFrame panelId="B25" title="Recorded behavior timeline" scopeLabel="Decision → order → fill → exit · linked by owner IDs" state={events.length ? { kind: 'fresh' } : { kind: 'unavailable', reason: 'No lifecycle records are readable yet.' }}>
      <ol className="q-timeline">
        {events.slice(0, 12).map(row => <li key={`${row.bot}:${row.decisionId}`}><span>{stamp(row.occurredAt)}</span><span className="q-pill" data-tone={row.action === 'BUY' ? 'holding' : row.action === 'CANCEL' ? 'flat' : 'building'}>{row.action}</span><span>{row.pair ?? '—'}</span><span>{row.orderIds.length} order{row.orderIds.length === 1 ? '' : 's'} → {row.fillIds.length} fill{row.fillIds.length === 1 ? '' : 's'}{row.outcome ? ` → ${row.outcome}` : ''}{row.netPnl ? ` · net ${formatSigned(row.netPnl)}` : ''}<small className="q-block">{displayBotName(row.bot)} · executor {row.executorId.slice(0, 10)}…</small></span></li>)}
        {!events.length && <li><span>—</span><span /><span /><span>No lifecycle records.</span></li>}
      </ol>
    </PanelFrame>
    <PanelFrame panelId="B34" title="Recent decisions & events" scopeLabel="Lifecycle records across bots · newest first · bounded to 40" state={events.length ? { kind: 'fresh' } : { kind: 'unavailable', reason: 'No lifecycle records are readable yet.' }}>
      <DataTable label="Recent decisions and events" rowId={row => `log:${row.bot}:${row.decisionId}`} rows={events} initialSort={{ id: 'at', desc: true }} pageSize={15} exportName="bot-events.csv" emptyText="No lifecycle records yet."
        columns={[
          { id: 'at', header: 'Time (UTC)', value: row => row.occurredAt, cell: row => stamp(row.occurredAt), size: 160 },
          { id: 'type', header: 'Type', value: row => row.action, cell: row => <span className="q-pill" data-tone={row.action === 'BUY' ? 'holding' : row.action === 'CANCEL' ? 'flat' : row.action === 'TRANSFER' ? 'neutral' : 'building'}>{row.action}</span>, size: 100 },
          { id: 'bot', header: 'Bot', value: row => displayBotName(row.bot), size: 130 },
          { id: 'pair', header: 'Pair', value: row => row.pair ?? '—', size: 100 },
          { id: 'outcome', header: 'Outcome', value: row => row.outcome ?? 'recorded', size: 130 },
          { id: 'price', header: 'Decision price', kind: 'number', value: row => row.decisionPrice ?? null, cell: row => row.decisionPrice ?? '—', size: 120 },
          { id: 'amount', header: 'Base amount', kind: 'number', value: row => row.amountBase ?? null, cell: row => row.amountBase ?? '—', size: 120 },
          { id: 'net', header: 'Net', kind: 'number', value: row => row.netPnl ?? null, cell: row => row.netPnl ? formatSigned(row.netPnl) : '—', className: row => metricTone(row.netPnl) ? `q-${metricTone(row.netPnl)}` : undefined, size: 90 },
          { id: 'reasons', header: 'Reasons', value: row => row.reasonCodes.join(', ') || '—', size: 200, wrap: true },
        ]} />
    </PanelFrame>
    <footer className="q-footer" data-panel-id="S06"><span className="q-footer-state" data-state={performance.state.kind}>{performance.summary}</span><span>{server ?? 'Server not selected'} · UTC</span><span><Link to="/capital">Open Capital</Link></span></footer>
  </div>;
}
