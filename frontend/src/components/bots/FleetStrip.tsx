import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Activity, BarChart3, Wallet } from 'lucide-react';
import type { BotsPageResponse } from '@/lib/api';
import { displayBotName, isPaperBot, type TradingVisualsSource } from '@/features/trading-visuals/sources';
import { ASSET_COLORS, formatDecimal, formatSigned, metricTone } from '@/features/quant-ops/format';
import { StateGlyph, Tag } from '@/features/quant-ops/primitives';
import type { PanelState } from '@/features/quant-ops/panel-state';
import type { OwnerReads } from './BotsRoster';
import { winRateText } from '@/features/bots/bot-net';
import { durationLabel, fleetBotFreshness, projectBotStats } from '@/features/bots/fleet-tiles';
import { botChartsHref } from '@/features/bots/chart-links';
import { currentControllerPolicy } from '@/features/bots/observed-policy';
import { inventoryStateLabel, inventoryValueText, projectBotInventory } from '@/features/bots/position-view';
import { holdingsPair } from '@/lib/fleet-holdings';
import './fleet-strip.css';
import { fleetInput } from './fleet-input';
import type { BotCard } from '@/lib/fleet-summary';
import { botTradingView, type BotTradingView } from '@/features/bots/summary-card';

const tone = (value: string | null | undefined) => (value ?? 'unknown').toLowerCase().split(/[\s:]/)[0];
const label = (value: string | null | undefined) => value?.replaceAll('_', ' ') || 'unknown';
const toneClass = (value: number | string | null | undefined) => metricTone(value) ? `q-${metricTone(value)}` : undefined;
const TRADING_TONE: Record<BotTradingView['level'], string> = { ok: 'ok', unverified: 'unknown', restricted: 'neutral', blocked: 'blocked' };

/** The fleet summary's per-bot cards, keyed by bot id, and when the server generated them. */
type SummaryCard = BotCard & { hold_until_ms?: number | null };
export type FleetSummaryCards = { cards: Record<string, SummaryCard>; generatedAtMs: number };

/** Trading capability in the app's words ("ETH-USDC buying restricted"). Shown only when the bot cannot fully trade or the claim expired. */
export function TradingPill({ view }: { view: BotTradingView | null }) {
  if (!view?.text) return null;
  return <span className="q-pill" data-tone={TRADING_TONE[view.level]} data-trading={view.level} data-attention={view.attention ? 'true' : 'false'}
    title={`${view.why ? `${view.why} · ` : ''}Trading capability from the fleet summary; process status is separate.`}>{view.text}</span>;
}

/** One compact card per registered bot: identity, lifecycle, operational counters and a small PnL chip (full PnL stays in Capital). */
function FleetBotCard({ source, reads, page, color, now, summary }: {
  source: TradingVisualsSource; reads: OwnerReads | undefined; page?: BotsPageResponse; color: string; now: number; summary?: FleetSummaryCards | null;
}) {
  const card = summary?.cards[source.bot];
  const trading = card && summary ? botTradingView(card, now, summary.generatedAtMs) : null;
  const status = reads?.status ?? page?.bots.find(item => item.bot_name === source.bot)?.status ?? null;
  const quant = reads?.quant ?? null;
  const stats = reads ? projectBotStats(fleetInput(reads), now) : null;
  const inventory = projectBotInventory(reads?.holdings ?? null, now, reads?.holdingsIssue ?? null);
  // Pair chips: owner plan fields from the quant summary (or the bootstrap rows); open-position PnL only from fleet holdings.
  const unrealized = (controllerId: string | null, pair: string) => inventory.entry ? holdingsPair(inventory.entry, controllerId, pair)?.unrealized_pnl_quote ?? null : null;
  const pairs = (quant?.pairs.length ? quant.pairs.map(row => ({ controllerId: row.controllerId, pair: row.pair, state: row.state, planMode: row.planMode, planNext: row.planNext, nextCondition: row.nextCondition }))
    : (reads?.view?.pairs ?? []).map(row => ({ controllerId: row.controllerId, pair: row.pair, state: row.phase ?? 'UNKNOWN', planMode: null, planNext: row.planNext, nextCondition: row.reason })))
    .map(row => ({ ...row, unrealized: unrealized(row.controllerId, row.pair) }));
  const freshness: PanelState = fleetBotFreshness(reads ? { view: reads.view, quant } : null, now);
  const stale = freshness.kind === 'stale';
  const observed = Date.parse(freshness.observedAt ?? reads?.view?.observedAt ?? '');
  const reportTime = Number.isFinite(observed) ? `${new Date(observed).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'time unknown';
  const held = status?.toLowerCase() === 'held' || card?.status?.toLowerCase() === 'held';
  const deadline = card?.hold_until_ms;
  const unconfirmed = held && !(typeof deadline === 'number' && Number.isSafeInteger(deadline) && deadline > now && Number.isFinite(new Date(deadline).getTime()));
  const lifecycle = label(status ?? card?.status).replace(/^./, initial => initial.toUpperCase());
  const paper = isPaperBot(source.bot) || card?.paper || inventory.paper || reads?.controller.simulated || quant?.executionMode === 'paper';
  const paused = (reads?.view?.pairs ?? []).filter(row => currentControllerPolicy(page, source.bot, row, now)?.fields
    .some(([field, value]) => field === 'New entries' && value === 'Paused'));
  const unverified = freshness.kind !== 'fresh' || !trading || trading.level === 'unverified';
  const canTrade = !unverified && trading.level === 'ok' && !trading.attention && !held && !paused.length && (status ?? card?.status) === 'running';
  const net = reads?.controller.total ?? null;
  const cycles = reads?.cycles ?? null;
  const bps = stats?.fees != null && stats.volume ? (stats.fees / stats.volume) * 10_000 : null;
  // A counter this bot has no source for is left out instead of printed as a placeholder.
  // The owner's third bucket stays visible: plain limit orders may rest or cross, so 0M/0T alone would misstate them.
  const maker = stats?.makers != null || stats?.takers != null ? `${stats.makers ?? 0}M/${stats.takers ?? 0}T${stats.liquidityUnclassified ? ` · ${stats.liquidityUnclassified} unclassified` : ''}` : '';
  type Cell = { title: string; value: ReactNode };
  const cells: Cell[] = [];
  const add = (present: boolean, title: string, value: () => ReactNode) => { if (present) cells.push({ title, value: value() }); };
  if (stats) {
    add(stats.executors != null, stats.executorsBasis === 'runtime' ? 'Active executors' : 'Last open cycles', () => stats.executors);
    add(stats.held != null, 'Positions', () => `${stats.held} / ${stats.registered}${stats.inventoryState === 'current' ? '' : ' · last known'}`);
    add(stats.orders != null, 'Working orders', () => stats.orders);
    add(stats.pendingEntries != null, 'Entries pending', () => `${stats.pendingEntries}${stats.unfilledEntries ? ` · ${stats.unfilledEntries} unfilled` : ''}`);
    add(stats.fills != null, 'Trades', () => `${stats.fills}${stats.opened24h ? ` · 24h ${stats.opened24h}` : ''}`);
    add(cycles != null, 'Win rate', () => `${winRateText(cycles!.stats)} · ${cycles!.stats.wins}W/${cycles!.stats.losses}L`);
    add(stats.fillRatio != null, 'Fill ratio', () => <>{(stats.fillRatio! * 100).toFixed(1)}%{maker && <small className="fs-liquidity">{maker}</small>}</>);
    add(stats.fees != null, 'Fees', () => `${formatDecimal(stats.fees!, 4)}${bps == null ? '' : ` · ${bps.toFixed(1)} bps`}`);
    add(stats.openLots != null, 'Oldest lot', () => stats.openLots === 0 ? 'none' : durationLabel(stats.oldestLotSeconds));
    add(stats.avgHoldSeconds != null, 'Avg hold', () => durationLabel(stats.avgHoldSeconds));
    add(stats.heartbeatAgeSeconds != null, 'Last report', () => <>{durationLabel(stats.heartbeatAgeSeconds)} ago{stats.sequence != null ? <small> · seq {stats.sequence}</small> : null}</>);
  }
  return <article className="q-card fs-card" data-state={freshness.kind} aria-label={`${source.bot} fleet card`} style={{ ['--fs-accent' as string]: color }}>
    <header className="fs-head">
      <div className="fs-id">
        <h3><i aria-hidden="true" />{displayBotName(source.bot)} <Tag lane={paper ? 'paper' : 'live'} /></h3>
        {paused.length > 0 && <p className="fs-pause">New buys paused by operator · {paused.map(row => row.pair).join(', ')} · Protective exits stay enabled.</p>}
        <p className="q-muted">{source.bot} · {source.server}{stats?.bootId ? ` · boot ${stats.bootId.slice(0, 8)}` : ''}</p>
      </div>
      <div className="fs-head__state">
        <StateGlyph state={freshness} />
        <span className="q-pill" data-tone={unconfirmed ? 'neutral' : stale || held ? 'unknown' : tone(status)}>
          {unconfirmed ? 'Hold unconfirmed' : held ? 'Held' : stale ? `${lifecycle} · last known · ${reportTime}` : lifecycle}
        </span>
        {unverified && <span className="q-pill" data-tone="unknown">Trading capability unverified</span>}
        {canTrade && <span className="q-pill" data-tone="ok">Can trade</span>}
        {trading?.text !== 'Trading status unknown' && <TradingPill view={trading} />}
      </div>
    </header>
    <div className="q-tags">
      <span className="q-tag">Spot</span>
      {pairs.length > 0 && <span className="q-tag">{pairs.length} pair{pairs.length === 1 ? '' : 's'}</span>}
      {quant?.controllerName && <span className="q-tag">{quant.controllerName}</span>}
      {quant?.profile && <span className="q-tag">Profile {quant.profile}</span>}
      {stats?.stackHeartbeat && <span className="q-tag" data-tone={stale ? 'unknown' : stats.stackHeartbeat === 'healthy' ? 'ok' : 'blocked'}>stack {stats.stackHeartbeat}</span>}
    </div>
    <dl className="fs-stats">
      {cells.map(cell => <div key={cell.title}><dt>{cell.title}</dt><dd>{cell.value}</dd></div>)}
      {reads && <div data-state={inventory.state}><dt title={`Fleet holdings · ${inventoryStateLabel(inventory)}`}>Holdings</dt><dd>{inventory.state === 'unavailable' ? <span title={inventoryStateLabel(inventory)}>Unavailable · {(inventory.reason ?? '').replaceAll('_', ' ')}</span> : <>{inventoryValueText(inventory, value => `${formatDecimal(value)} ${inventory.quote ?? ''}`.trim())}{inventory.state === 'stale' && <small> · last known</small>}{inventory.paper && <> <span className="q-pill" data-tone="blocked" title="Simulated paper holdings: never counted as capital.">paper</span></>}</>}</dd></div>}
      <div><dt title="Controller-report PnL; full PnL history is in Capital">PnL (controller)</dt><dd><span className={toneClass(net)}>{net == null ? '—' : `${formatSigned(net)} ${reads?.controller.quote ?? ''}`}</span>{net != null && reads?.controller.simulated && <> <span className="q-pill" data-tone="blocked" title="Simulated paper PnL: never counted as capital.">paper</span></>}</dd></div>
    </dl>
    {pairs.length > 0 && <ul className="fs-pairs" aria-label="Pairs">
      {pairs.map(pair => <li key={`${pair.controllerId ?? ''}:${pair.pair}`}>
        <Link to={botChartsHref(source.bot, pair.pair)} title={`${pair.pair} · ${label(pair.state)} · ${pair.planMode ?? ''} ${pair.planNext ?? pair.nextCondition ?? ''}`.trim()}>
          <strong>{pair.pair}</strong>
          <span className="q-pill" data-tone={stale ? 'unknown' : tone(pair.state)}>{label(pair.state).toLowerCase()}</span>
          <em className={toneClass(pair.unrealized)}>{pair.unrealized == null ? '' : formatSigned(pair.unrealized)}</em>
        </Link>
      </li>)}
    </ul>}
    <footer className="fs-actions">
      <Link className="q-chip" to={botChartsHref(source.bot)}><BarChart3 size={13} aria-hidden="true" /> Charts</Link>
      <Link className="q-chip" to={`/capital?bot=${encodeURIComponent(source.bot)}`}><Wallet size={13} aria-hidden="true" /> Capital</Link>
      <Link className="q-chip" to={`/operations?bot=${encodeURIComponent(source.bot)}`}><Activity size={13} aria-hidden="true" /> Operations</Link>
    </footer>
  </article>;
}

/** One card per registered bot; N bots flow across the row. Bots are discovered from the source registry, never named here. */
export function FleetStrip({ sources, readsByBot, page, now, summary }: {
  sources: TradingVisualsSource[]; readsByBot: Record<string, OwnerReads>; page?: BotsPageResponse; now: number; summary?: FleetSummaryCards | null;
}) {
  if (!sources.length) return null;
  return <section className="fs-grid" data-panel-id="B28" aria-label="Registered bots">
    {sources.map((source, index) => <FleetBotCard key={`${source.server}:${source.bot}`} source={source} reads={readsByBot[`${source.server}:${source.bot}`]}
      color={ASSET_COLORS[index % ASSET_COLORS.length]} now={now} page={page} summary={summary} />)}
  </section>;
}
