import type { PanelState } from '@/features/quant-ops/panel-state';
import { formatDecimal } from '@/features/quant-ops/format';
import { projectBotInventory, type buildBotPositionView } from './position-view';
import { holdingsFreshness, type BotHoldings, type HoldingsState } from '@/lib/fleet-holdings';
import { knownLifecycle, nativeCurrent, safeStatus } from '@/lib/bot-monitoring';
import type { ExecutionStats, QuantBotSummary, QuantCycles } from './quant-roster';
import { paperHeartbeat, stackRestarts, type FleetHealth } from './fleet-health';
import { isPaperBot } from '@/features/trading-visuals/sources';
import type { BotCard } from '@/lib/fleet-summary';

/**
 * Bot-focused fleet KPIs. Every tile is a sum or union over the registered LIVE bots, computed from the reads the
 * Bots page already holds; money PnL stays in Capital. Paper bots are never added in: they are counted in their
 * own "Paper bots" tile. Working orders distinguishes missing current lists from a verified zero.
 */

type View = Pick<ReturnType<typeof buildBotPositionView>, 'orders' | 'ordersStatus' | 'activeOrderCount' | 'activeExecutorCount' | 'stale' | 'expiresAt' | 'ageSeconds' | 'observedAt'>;

export type LaneEvidence = {
  bot: string;
  quant?: Pick<QuantBotSummary, 'executionMode' | 'freshness' | 'observedAt' | 'admitted'> | null;
  holdings?: BotHoldings | null;
  controller?: { simulated?: boolean };
  summary?: Pick<BotCard, 'paper' | 'lane_at_ms'>;
};

export type FleetBotInput = {
  bot: string; name: string; status: string | null;
  statusAtMs?: number | null; statusThresholdSeconds?: number | null;
  view: View | null;
  /** The bot's `fleet-holdings.v1` entry: the only source of held/registered pair counts. */
  holdings?: BotHoldings | null;
  quant: Pick<QuantBotSummary, 'freshness' | 'observedAt' | 'pairs' | 'cycleCounts' | 'admitted' | 'executionMode'> | null;
  controller?: LaneEvidence['controller'];
  summary?: Pick<BotCard, 'paper' | 'lane_at_ms' | 'status' | 'status_at_ms' | 'status_stale_after_seconds' | 'status_current' | 'report_at_ms' | 'report_stale'>;
  summaryGeneratedAt?: number;
  cycles: QuantCycles | null;
  execution: ExecutionStats | null;
  health: FleetHealth | null;
  paperOwner?: { generatedAtMs: number | null; state: string };
  /** Lifetime totals from the owner's fill ledger; used where the owner publishes no lifetime fee/fill total. */
  fillTotals?: FillTotals | null;
};

export type FillTotals = {
  count: number; fees: number | null; volume: number | null; quote: string | null; sinceMs: number | null;
  /** The read returned as many rows as its page limit: a lower bound, never a lifetime total. */
  saturated: boolean;
  /** Rows whose fee is the legacy rounded projection rather than the exact receipt. */
  inexactFees: number;
};

/** Sums an owner's recorded fills. Fees and volume stay null when any row lacks a number, so a partial ledger is never presented as complete.
 * Mirrors the server fleet summary's `project_fill_totals`, including the page-limit saturation rule. */
export function fillTotals(rows: readonly { fee: string | null; volume: string | null; pair: string | null; timestamp: string | null; feeExact?: boolean }[], limit: number | null = null): FillTotals | null {
  if (!rows.length) return null;
  const quotes = new Set(rows.map(row => (row.pair ?? '').split('-')[1]).filter(Boolean));
  const sum = (pick: (row: (typeof rows)[number]) => string | null) => rows.every(row => finite(pick(row)) !== null) ? rows.reduce((total, row) => total + (finite(pick(row)) ?? 0), 0) : null;
  const times = rows.map(row => at(row.timestamp)).filter((value): value is number => value !== null);
  return {
    count: rows.length, fees: sum(row => row.fee), volume: sum(row => row.volume), quote: quotes.size === 1 ? [...quotes][0] : null, sinceMs: times.length ? Math.min(...times) : null,
    saturated: limit !== null && rows.length >= limit, inexactFees: rows.filter(row => row.feeExact === false && row.fee !== null).length,
  };
}

export type BotStats = {
  bot: string; name: string; status: string | null;
  freshness: PanelState;
  lane: ReturnType<typeof fleetLane>;
  executors: number | null; executorsBasis: 'runtime' | 'lifecycle' | null;
  /** Pairs holding units / registered pairs, from fleet holdings. Null held means unknown (unavailable or partial), never zero. */
  held: number | null; registered: number | null; inventoryState: HoldingsState;
  orders: number | null;
  pendingEntries: number | null; unfilledEntries: number | null;
  fills: number | null; opened24h: number | null; closed24h: number | null;
  scored: number | null; wins: number | null; losses: number | null; breakeven: number | null; minSample: number;
  avgHoldSeconds: number | null;
  oldestLotSeconds: number | null; openLots: number | null;
  ordersCreated: number | null; ordersFilled: number | null; ordersCanceled: number | null; ordersRejected: number | null;
  fillRatio: number | null; makers: number | null; takers: number | null; liquidityUnclassified: number | null; orderSampleSufficient: boolean;
  fees: number | null; volume: number | null; quote: string | null;
  /** Which source the fee total came from; `inexactFees` counts legacy rounded receipts inside a ledger total. */
  feesBasis: 'owner cycles' | 'fill ledger' | null; inexactFees: number;
  /** `heartbeatRead` is false until the owner summary has been read: unread is not stale. */
  heartbeatAgeSeconds: number | null; heartbeatCurrent: boolean; heartbeatRead: boolean; stackHeartbeat: string | null; bootId: string | null; sequence: number | null;
};

const DAY_MS = 86_400_000;
const finite = (value: unknown): number | null => {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const stage = (execution: ExecutionStats | null, name: string): number | null => execution?.funnel.find(row => row.stage === name)?.count ?? null;
const at = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
};

export function durationLabel(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86_400).toFixed(1)}d`;
}

/** One bot's counters from its own reads. Null means that bot has no source for the counter. */
export function projectBotStats(input: FleetBotInput, now: number): BotStats {
  const { view, quant, cycles, execution, health } = input;
  const { lane, runtimeCurrent, freshness, status, heartbeatAgeSeconds, heartbeatCurrent } = fleetBotEvidence(input, now);
  const runtimeAdmitted = runtimeCurrent && (admittedQuant(quant, now) || (lane === 'paper' && !quant));
  const runtimeExecutors = runtimeAdmitted ? view?.activeExecutorCount : null;
  const currentCounts = freshness.kind === 'fresh' && currentTime(at(cycles?.generatedAt), now) ? cycles?.counts : null;
  const lifecycleExecutors = cycles?.counts.open ?? quant?.cycleCounts.open ?? null;
  const executors = runtimeExecutors ?? lifecycleExecutors;
  // Held counts are the server's: `held_pair_count` is null unless the inventory is complete, and an unavailable
  // bot is not "0 of 0 pairs". The same projection feeds the fleet summary cards and the phone.
  const inventory = projectBotInventory(input.holdings ?? null, now);
  const held = inventory.heldPairCount, registered = inventory.registeredPairCount;
  const orders = runtimeAdmitted && view?.orders != null && view.ordersStatus.complete === true ? view.orders.length : null;
  const rows = cycles?.cycles ?? [];
  const since = now - DAY_MS;
  const opened24h = cycles ? rows.filter(row => { const time = at(row.firstFillAt ?? row.openedAt); return time !== null && time >= since && time <= now + 5_000; }).length : null;
  const closed24h = cycles ? rows.filter(row => { const time = at(row.closedAt); return time !== null && time >= since && time <= now + 5_000; }).length : null;
  const fillRows = rows.length ? rows.reduce((total, row) => total + row.fillCount, 0) : null;
  const stats = cycles?.stats ?? null;
  const lots = cycles?.inventoryAge ?? null;
  const ages = (lots?.lots ?? []).map(lot => lot.ageSeconds).filter((value): value is number => value != null);
  const oldestLot = lots ? lots.oldestSeconds ?? (ages.length ? Math.max(...ages) : null) : null;
  const created = stage(execution, 'orders_created');
  // Fees: the owner's exact lifetime total when it publishes one in a known quote; when it withholds it (null, or
  // an `unknown` quote), the fill ledger stands in only if it is complete. Same precedence as the server summary,
  // so a value never appears from the ledger while cycles load and then vanishes when they land.
  const cycleQuote = cycles?.quote && cycles.quote !== 'unknown' ? cycles.quote : null;
  const ledger = input.fillTotals && !input.fillTotals.saturated ? input.fillTotals : null;
  const ownerFees = stats ? finite(stats.fees) : null;
  const feesBasis: BotStats['feesBasis'] = ownerFees !== null && cycleQuote !== null ? 'owner cycles' : ledger?.fees != null && ledger.quote ? 'fill ledger' : null;
  return {
    bot: input.bot, name: input.name, status, freshness, lane,
    executors, executorsBasis: runtimeExecutors != null ? 'runtime' : lifecycleExecutors != null ? 'lifecycle' : null,
    held, registered, inventoryState: inventory.state, orders,
    pendingEntries: currentCounts?.entry_pending ?? null,
    unfilledEntries: currentCounts?.entry_unfilled ?? null,
    fills: stats?.fillCount ?? fillRows ?? ledger?.count ?? null, opened24h, closed24h,
    scored: stats ? stats.scored : null, wins: stats ? stats.wins : null, losses: stats ? stats.losses : null, breakeven: stats ? stats.breakeven : null,
    minSample: stats?.minSample ?? 0,
    avgHoldSeconds: stats?.scored != null && stats.scored > 0 ? stats.averageHoldingSeconds : null,
    oldestLotSeconds: oldestLot, openLots: lots ? lots.lots.length : null,
    ordersCreated: created, ordersFilled: stage(execution, 'orders_filled'), ordersCanceled: stage(execution, 'orders_canceled'), ordersRejected: stage(execution, 'orders_rejected'),
    fillRatio: execution?.fillRatio ?? null, makers: execution?.makerCount ?? null, takers: execution?.takerCount ?? null,
    liquidityUnclassified: execution?.liquidityUnclassifiedCount ?? null,
    orderSampleSufficient: execution?.orderSampleSufficient === true,
    fees: feesBasis === 'owner cycles' ? ownerFees : feesBasis === 'fill ledger' ? ledger!.fees : null,
    volume: feesBasis === 'fill ledger' ? ledger!.volume : stats ? finite(stats.grossVolume) : ledger?.volume ?? null,
    quote: feesBasis === 'fill ledger' ? ledger!.quote : cycleQuote ?? ledger?.quote ?? null,
    feesBasis, inexactFees: feesBasis === 'fill ledger' ? ledger!.inexactFees : 0,
    heartbeatAgeSeconds, heartbeatCurrent, heartbeatRead: heartbeatAgeSeconds !== null && (input.paperOwner != null || quant != null),
    stackHeartbeat: health?.heartbeat.state ?? null, bootId: health?.heartbeat.bootId ?? null, sequence: health?.heartbeat.sequence ?? null,
  };
}

export type FleetTile = {
  shelf: 'now' | 'recorded';
  id: string; title: string; value: string; unit?: string;
  /** Short, named basis shown under the value. */
  basis: string;
  /** Per-bot values for the hover/footnote; omitted for a single bot. */
  perBot: { bot: string; name: string; text: string }[];
  state: PanelState;
};

const sum = (values: (number | null)[]): number | null => {
  const known = values.filter((value): value is number => value != null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
};
const coverage = (known: number, total: number, source?: string): PanelState =>
  known >= total ? { kind: 'fresh' } : { kind: 'incomplete', reason: source
    ? `${source} read for ${known} of ${total} bots; the value covers those bots only.` : `${known} of ${total} owners` };
const percent = (ratio: number, digits = 1) => `${(ratio * 100).toFixed(digits)}%`;

/** Freshness window shared by bot cards and every summary over bots (matches the owner 30 second contract). */
export const FLEET_FRESH_MS = 30_000;

const validTime = (time: number | null, now: number): time is number => time !== null && Number.isSafeInteger(time) && time >= 0 && time <= now + 5_000;
const currentTime = (time: number | null, now: number) => validTime(time, now) && now - time < FLEET_FRESH_MS;
const admittedQuant = (quant: LaneEvidence['quant'], now: number) => quant?.admitted === true && quant.freshness === 'current' && currentTime(at(quant.observedAt), now);

export function fleetLane(input: LaneEvidence, now = Date.now()): 'paper' | 'live' | 'unknown' {
  const mode = input.quant?.executionMode;
  const paper = input.holdings?.entry.paper;
  if (isPaperBot(input.bot) || mode === 'paper' || input.controller?.simulated || paper === true || input.summary?.paper === true) return 'paper';
  if (mode === 'live' && admittedQuant(input.quant, now)) return 'live';
  if (paper === false && input.holdings && holdingsFreshness(input.holdings, now) === 'current') return 'live';
  return input.summary?.paper === false && currentTime(input.summary.lane_at_ms ?? null, now) ? 'live' : 'unknown';
}

export function splitFleetLanes<Owner extends LaneEvidence>(owners: readonly Owner[], now = Date.now()) {
  const lanes: Record<ReturnType<typeof fleetLane>, Owner[]> = { live: [], paper: [], unknown: [] };
  for (const owner of owners) lanes[fleetLane(owner, now)].push(owner);
  return lanes;
}

export function paperNote(count: number): string {
  return count > 0 ? `+${count} paper bot${count === 1 ? '' : 's'}, not counted` : '';
}

export function fleetBotEvidence(input: FleetBotInput, now: number) {
  const { view, quant, summary, paperOwner } = input;
  const lane = fleetLane(input, now);
  const runtime = at(view?.observedAt), heartbeat = at(quant ? quant.observedAt : view?.observedAt);
  const runtimeCurrent = view?.stale === false && currentTime(runtime, now) && (view.expiresAt == null || now < view.expiresAt);
  const quantCurrent = quant?.freshness === 'current' && currentTime(heartbeat, now);
  const paperClock = paperOwner && paperHeartbeat(paperOwner.generatedAtMs, paperOwner.state, now);
  const heartbeatAgeSeconds = paperClock ? paperClock.ageSeconds : quant?.admitted && validTime(heartbeat, now) ? Math.max(0, now - heartbeat) / 1000 : null;
  const primary = safeStatus(input.status), fallback = safeStatus(summary?.status);
  const report = summary?.report_at_ms ?? null;
  const validReport = validTime(report, now) && report <= (input.summaryGeneratedAt ?? now) + 5_000;
  const usesSummary = !primary || fallback === 'held';
  const stamp = (usesSummary ? summary?.status_at_ms : input.statusAtMs) ?? null;
  const threshold = usesSummary ? summary?.status_stale_after_seconds : input.statusThresholdSeconds;
  const validStamp = stamp != null && Number.isFinite(stamp) && stamp > 0 && stamp <= now + 5000 && (!usesSummary || stamp <= (input.summaryGeneratedAt ?? now) + 5000);
  const status = fallback === 'held' ? 'held' : primary ?? (validStamp || validReport ? fallback : null);
  const lifecycleCurrent = knownLifecycle(status) && validStamp && nativeCurrent(stamp / 1000, threshold, now)
    && (!usesSummary || summary?.status_current === true);
  const stale: number[] = [];
  if (!runtimeCurrent && validTime(runtime, now)) stale.push(runtime);
  if (quant && !quantCurrent && validTime(heartbeat, now)) stale.push(heartbeat);
  if (!lifecycleCurrent && validStamp) stale.push(stamp);

  let freshness: PanelState;
  if (stale.length) freshness = { kind: 'stale', observedAt: new Date(Math.min(...stale)).toISOString(), reason: 'Owner observation is not current; last-known values shown.' };
  else if (!view && !quant) freshness = { kind: 'collecting', reason: 'Reading owner observations' };
  else if (!runtimeCurrent || !quantCurrent || !lifecycleCurrent) freshness = { kind: 'incomplete', reason: 'Missing valid owner observation' };
  else if (quant?.admitted !== true || lane === 'unknown') freshness = { kind: 'incomplete', reason: 'Owner scope unverified' };
  else freshness = { kind: 'fresh', observedAt: quant.observedAt };
  return { lane, freshness, status, runtimeCurrent, heartbeatAgeSeconds, heartbeatCurrent: paperClock?.current ?? admittedQuant(quant, now) };
}

export function fleetBotFreshness(input: FleetBotInput | null, now: number): PanelState {
  return input ? fleetBotEvidence(input, now).freshness : { kind: 'collecting', reason: 'Reading owner observations' };
}

/** A summary over bots is never fresher than its members: any stale member keeps it stale, then missing evidence. */
export function fleetSummaryFreshness(members: readonly { name: string; state: PanelState }[]): PanelState {
  const named = (kind: PanelState['kind']) => members.filter(member => member.state.kind === kind).map(member => member.name);
  const stale = named('stale'), incomplete = named('incomplete'), collecting = named('collecting');
  if (stale.length) return { kind: 'stale', reason: `Owner observation is not current for ${stale.join(', ')}; this summary is no fresher than its cards.` };
  if (incomplete.length) return coverage(named('fresh').length, members.length);
  if (collecting.length) return { kind: 'collecting', reason: `Reading owner observations for ${collecting.join(', ')}.` };
  const observed = members.map(member => member.state.observedAt).filter((value): value is string => typeof value === 'string').sort();
  return { kind: 'fresh', observedAt: observed[0] ?? null };
}

/** Tiles over the live bots, plus a separate paper count. Empty when no bot is registered. */
export function projectFleetTiles(allInputs: readonly FleetBotInput[], now: number): FleetTile[] {
  const { live: inputs, paper, unknown } = splitFleetLanes(allInputs, now);
  const paperOwners = paper.map(input => ({ bot: input.bot, name: input.name, ...fleetBotEvidence(input, now) }));
  const paperTile: FleetTile[] = paper.length ? [{
    shelf: 'now', id: 'B01-paper', title: 'Paper bots', value: `+${paper.length}`, unit: 'paper',
    basis: 'simulated lanes · listed below, not counted in these tiles',
    perBot: paper.length > 1 ? paperOwners.map(({ bot, name, status, freshness }) => ({ bot, name, text: freshness.kind === 'fresh' && status ? status.replaceAll('_', ' ') : 'unverified' })) : [],
    state: fleetSummaryFreshness(paperOwners.map(owner => ({ name: owner.name, state: owner.freshness }))),
  }] : [];
  const bots = inputs.map(input => projectBotStats(input, now));
  const total = bots.length;
  if (!total) {
    if (!unknown.some(input => input.quant || input.view)) return paperTile;
    const unavailable = [['B01', 'Active bots'], ['B26', 'Active executors'], ['B27', 'Working orders'], ['B01-heartbeat', 'Last report']];
    return [...paperTile, ...unavailable.map(([id, title]): FleetTile => ({ shelf: 'now', id, title, value: '—', basis: 'No admitted live owners',
      perBot: [], state: { kind: 'unavailable', reason: 'No admitted live owners' } }))];
  }
  const tiles: FleetTile[] = [];
  const per = (read: (stats: BotStats) => string | null) => bots.flatMap(stats => { const text = read(stats); return text == null ? [] : [{ bot: stats.bot, name: stats.name, text }]; });
  const withValue = (read: (stats: BotStats) => number | null) => bots.filter(stats => read(stats) != null).length;

  // Bots: lifecycle plus owner heartbeat.
  const verified = bots.filter(stats => stats.freshness.kind === 'fresh');
  const running = verified.filter(stats => stats.status === 'running').length;
  const known = verified.length;
  const fresh = bots.filter(stats => stats.heartbeatCurrent).length;
  tiles.push({
    shelf: 'now', id: 'B01', title: 'Active bots', value: !known ? '—' : known === total ? `${running} / ${total}` : `${running} verified / ${total}`,
    basis: [known === total ? 'lifecycle status' : `${total - known} without a verified lifecycle`, `heartbeat current ${fresh}/${total}`,
      paperNote(paper.length), unknown.length ? `lane unknown: ${unknown.map(owner => owner.name).join(', ')} not counted` : ''].filter(Boolean).join(' · '),
    perBot: per(stats => `${verified.includes(stats) ? stats.status : 'unverified'}${stats.heartbeatCurrent ? '' : stats.heartbeatRead ? ' · heartbeat stale' : ' · heartbeat not read'}`),
    state: !known ? { kind: 'unavailable', reason: 'No verified lifecycle' }
      : bots.some(stats => stats.freshness.kind === 'stale') ? { kind: 'stale', reason: `${known} of ${total} owners current` } : coverage(known, total),
  });
  tiles.push(...paperTile);

  const runtime = bots.filter(stats => stats.executorsBasis === 'runtime');
  const cycles = bots.filter(stats => stats.executorsBasis === 'lifecycle');
  const missingRuntime = !runtime.length && inputs.some(input => input.view);
  if (missingRuntime) tiles.push({ shelf: 'now', id: 'B26', title: 'Active executors', value: '—', basis: 'runtime active executors',
    perBot: [], state: { kind: 'unavailable', reason: 'No admitted current runtime' } });
  for (const group of [runtime, cycles]) {
    if (!group.length) continue;
    const active = group === runtime;
    const missing = bots.filter(stats => !group.includes(stats)).map(stats => stats.name);
    tiles.push({
      shelf: active ? 'now' : 'recorded', id: active || (!runtime.length && !missingRuntime) ? 'B26' : 'B26-cycles',
      title: active ? 'Active executors' : 'Open lifecycle cycles',
      value: String(sum(group.map(stats => stats.executors))),
      basis: (active ? 'runtime active executors' : 'last reported lifecycle counts') + (missing.length ? ' · not counted: ' + missing.join(', ') : ''),
      perBot: per(stats => group.includes(stats) ? String(stats.executors) : null),
      state: active ? coverage(group.length, total)
        : { kind: 'incomplete', reason: 'Lifecycle counts are not current runtime executors.' },
    });
  }

  if (inputs.some(input => input.holdings)) {
    const readBots = bots.filter(stats => stats.held != null && stats.registered != null && stats.inventoryState === 'current');
    const held = sum(readBots.map(stats => stats.held));
    tiles.push({
      shelf: 'now', id: 'B03', title: 'Open positions', value: held === null ? '—' : `${held} / ${sum(readBots.map(stats => stats.registered))}`,
      basis: 'pairs holding units / registered pairs · current fleet holdings',
      perBot: per(stats => readBots.includes(stats) ? `${stats.held}/${stats.registered}` : null),
      state: held === null ? { kind: 'unavailable', reason: 'No current complete holdings' } : coverage(readBots.length, total),
    });
  }

  const orders = sum(bots.map(stats => stats.orders));
  if (inputs.some(input => input.view || input.quant)) {
    const missing = bots.filter(stats => stats.orders == null).map(stats => stats.name);
    tiles.push({
      shelf: 'now', id: 'B27', title: 'Working orders', value: orders === null ? '—' : String(orders),
      basis: 'complete current owner order lists' + (missing.length ? ' · missing: ' + missing.join(', ') : ''),
      perBot: per(stats => stats.orders == null ? null : String(stats.orders)),
      state: orders === null ? { kind: 'unavailable', reason: 'No current complete order lists' } : coverage(withValue(stats => stats.orders), total),
    });
  }

  const pending = sum(bots.map(stats => stats.pendingEntries));
  if (inputs.some(input => input.cycles)) {
    const reported = bots.filter(stats => stats.pendingEntries != null);
    const unfilled = reported.every(stats => stats.unfilledEntries != null) ? sum(reported.map(stats => stats.unfilledEntries)) : null;
    tiles.push({
      shelf: 'now', id: 'B03-entries', title: 'Entries pending', value: pending === null ? '—' : String(pending),
      basis: unfilled === null ? 'current lifecycle counts' : `${unfilled} entr${unfilled === 1 ? 'y' : 'ies'} ended unfilled · lifecycle cycles`,
      perBot: per(stats => stats.pendingEntries == null ? null : `${stats.pendingEntries} pending${stats.unfilledEntries == null ? '' : ` · ${stats.unfilledEntries} unfilled`}`),
      state: pending === null ? { kind: 'unavailable', reason: 'No current pending count' } : coverage(reported.length, total),
    });
  }

  const fills = sum(bots.map(stats => stats.fills));
  if (fills !== null) {
    const opened = sum(bots.map(stats => stats.opened24h)), closed = sum(bots.map(stats => stats.closed24h));
    tiles.push({
      shelf: 'recorded', id: 'B05', title: 'Trades', value: String(fills), unit: 'fills',
      basis: opened == null ? 'native fills, lifetime' : `lifetime fills · 24h ${opened} opened / ${closed ?? 0} closed cycles`,
      perBot: per(stats => stats.fills == null ? null : `${stats.fills} fills${stats.opened24h == null ? '' : ` · 24h ${stats.opened24h}/${stats.closed24h ?? 0}`}`), state: coverage(withValue(stats => stats.fills), total, 'Fill count'),
    });
  }

  const scoredBots = bots.filter(stats => stats.scored != null && stats.wins != null);
  const scored = sum(scoredBots.map(stats => stats.scored));
  if (scored !== null) {
    const wins = sum(scoredBots.map(stats => stats.wins))!;
    const losses = scoredBots.every(stats => stats.losses != null) ? sum(scoredBots.map(stats => stats.losses)) : '—';
    const breakeven = scoredBots.every(stats => stats.breakeven != null) ? sum(scoredBots.map(stats => stats.breakeven)) : null;
    const minSample = Math.max(0, ...scoredBots.map(stats => stats.minSample));
    const sufficient = scored >= Math.max(1, minSample);
    tiles.push({
      shelf: 'recorded', id: 'B36', title: 'Win rate', value: sufficient ? percent(wins / scored) : `${wins}W / ${losses}L`,
      basis: `${wins}W / ${losses}L${breakeven ? ` / ${breakeven} even` : ''} · ${scored} scored closed cycle${scored === 1 ? '' : 's'}${sufficient ? '' : ` (rate after ${minSample})`}`,
      perBot: per(stats => scoredBots.includes(stats) ? `${stats.wins}W/${stats.losses ?? '—'}L` : null),
      state: sufficient ? coverage(scoredBots.length, total) : { kind: 'collecting', sample: { have: scored, need: Math.max(1, minSample) }, reason: `Scored closed cycles · ${scoredBots.length} of ${total} owners` },
    });
  }
  const holdBots = bots.filter(stats => stats.avgHoldSeconds != null && (stats.scored ?? 0) > 0);
  const holdWeight = holdBots.reduce((count, stats) => count + stats.scored!, 0);
  if (holdWeight > 0) {
    tiles.push({
      shelf: 'recorded', id: 'B36-hold', title: 'Average hold', value: durationLabel(holdBots.reduce((acc, stats) => acc + stats.avgHoldSeconds! * stats.scored!, 0) / holdWeight),
      basis: 'first fill to close · scored cycles, weighted',
      perBot: per(stats => stats.avgHoldSeconds == null ? null : durationLabel(stats.avgHoldSeconds)), state: coverage(holdBots.length, total, 'Holding time'),
    });
  }

  const lotBots = bots.filter(stats => stats.openLots != null);
  if (lotBots.length) {
    const lots = lotBots.reduce((count, stats) => count + stats.openLots!, 0);
    const oldest = lotBots.reduce<number | null>((max, stats) => stats.oldestLotSeconds == null ? max : Math.max(max ?? 0, stats.oldestLotSeconds), null);
    if (lots === 0 || oldest !== null) {
      tiles.push({
        shelf: 'recorded', id: 'B39', title: 'Oldest open lot', value: lots === 0 ? 'No open lots' : durationLabel(oldest),
        basis: `${lots} open lot${lots === 1 ? '' : 's'} · from native fill times`,
        perBot: per(stats => stats.openLots == null ? null : stats.openLots === 0 ? 'none' : durationLabel(stats.oldestLotSeconds)), state: coverage(lotBots.length, total, 'Lot age'),
      });
    }
  }

  const orderBots = bots.filter(stats => stats.ordersCreated != null && stats.ordersFilled != null);
  const created = sum(orderBots.map(stats => stats.ordersCreated));
  const filledOrders = sum(orderBots.map(stats => stats.ordersFilled));
  if (created !== null && created > 0 && filledOrders !== null) {
    const count = (pick: (owner: BotStats) => number | null) => {
      const values = orderBots.map(pick).filter(value => value != null);
      return values.length ? `${sum(values)}${values.length < orderBots.length ? ` (${values.length} of ${orderBots.length} owners)` : ''}` : null;
    };
    const canceled = count(stats => stats.ordersCanceled), rejected = count(stats => stats.ordersRejected);
    const makers = count(stats => stats.makers), takers = count(stats => stats.takers), unclassified = count(stats => stats.liquidityUnclassified);
    const sufficient = orderBots.every(stats => stats.orderSampleSufficient);
    tiles.push({
      shelf: 'recorded', id: 'B37', title: 'Fill ratio', value: percent(filledOrders / created),
      basis: `${filledOrders}/${created} orders filled · ${canceled ?? '—'} canceled · ${rejected ?? '—'} rejected${makers || takers ? ` · maker ${makers ?? '—'} / taker ${takers ?? '—'}` : ''}${unclassified ? ` · ${unclassified} unclassified` : ''}`,
      perBot: per(stats => orderBots.includes(stats) && stats.ordersCreated ? percent(stats.ordersFilled! / stats.ordersCreated) : null),
      state: !sufficient ? { kind: 'collecting', reason: `Provisional order sample · ${orderBots.length} of ${total} owners` } : coverage(orderBots.length, total),
    });
  }

  // Fees stay per quote currency; two quotes are shown side by side, never added.
  const feeBots = bots.filter(stats => stats.fees != null);
  if (feeBots.length) {
    const byQuote = new Map<string, number>();
    for (const stats of feeBots) {
      const key = stats.quote && stats.quote !== 'unknown' ? stats.quote : '';
      byQuote.set(key, (byQuote.get(key) ?? 0) + stats.fees!);
    }
    const groups = [...byQuote.entries()];
    const rateBots = feeBots.filter(stats => stats.volume != null);
    const volume = sum(rateBots.map(stats => stats.volume));
    const bps = groups.length === 1 && groups[0][0] && volume ? (sum(rateBots.map(stats => stats.fees))! / volume) * 10_000 : null;
    const rateCoverage = rateBots.length < total ? ` (${rateBots.length} of ${total} owners)` : '';
    const inexact = feeBots.reduce((count, stats) => count + stats.inexactFees, 0);
    const legacy = inexact ? ` · includes ${inexact} legacy rounded fee receipt${inexact === 1 ? '' : 's'}` : '';
    tiles.push({
      shelf: 'recorded', id: 'B38', title: 'Lifetime fees', value: groups.map(([quote, fees]) => `${formatDecimal(fees, 4)}${quote && groups.length > 1 ? ` ${quote}` : ''}`).join(' + '),
      unit: groups.length === 1 ? groups[0][0] || undefined : undefined,
      basis: `${bps == null ? 'native fill fees' : `${bps.toFixed(1)} bps of ${formatDecimal(volume!, 0)} traded${rateCoverage}`}${legacy}`,
      perBot: per(stats => stats.fees == null ? null : `${formatDecimal(stats.fees, 4)}${stats.volume ? ` · ${((stats.fees / stats.volume) * 10_000).toFixed(1)} bps` : ''}${stats.feesBasis === 'fill ledger' ? ` · fill ledger${stats.inexactFees ? `, ${stats.inexactFees} legacy` : ''}` : ''}`), state: coverage(feeBots.length, total, 'Fee receipts'),
    });
  }

  const ages = bots.filter(stats => stats.heartbeatAgeSeconds != null);
  if (!ages.length && inputs.some(input => input.quant || input.paperOwner)) {
    tiles.push({ shelf: 'now', id: 'B01-heartbeat', title: 'Last report', value: '—', basis: 'oldest owner heartbeat', perBot: [],
      state: { kind: 'unavailable', reason: 'No valid heartbeat time' } });
  } else if (ages.length) {
    const oldest = ages.reduce((max, stats) => stats.heartbeatAgeSeconds! > max.heartbeatAgeSeconds! ? stats : max);
    const healthy = bots.filter(stats => stats.stackHeartbeat === 'healthy').length, observed = bots.filter(stats => stats.stackHeartbeat != null).length;
    tiles.push({
      shelf: 'now', id: 'B01-heartbeat', title: 'Last report', value: durationLabel(oldest.heartbeatAgeSeconds),
      basis: `oldest owner heartbeat${observed ? ` · stack heartbeat healthy ${healthy}/${observed}` : ''}`,
      perBot: per(stats => stats.heartbeatAgeSeconds == null ? null : `${durationLabel(stats.heartbeatAgeSeconds)} ago`),
      // Stale needs an observed old heartbeat (summary, or the runtime observation's age when the summary is unread).
      state: bots.some(stats => stats.heartbeatRead ? !stats.heartbeatCurrent : stats.heartbeatAgeSeconds != null && stats.heartbeatAgeSeconds >= 30)
        ? { kind: 'stale', reason: 'At least one owner heartbeat is older than its 30 second freshness contract.' }
        : coverage(bots.filter(stats => stats.heartbeatRead).length, total),
    });
  }

  const restarts = stackRestarts(inputs.map(input => input.health), now);
  if (restarts) {
    const covered = restarts.services > 0;
    const complete = covered && restarts.services === restarts.expected && inputs.every(({ health }) =>
      health?.freshness === 'current' && (health.restartExpected ?? health.expected).length > 0);
    tiles.push({
      shelf: 'now', id: 'B38-restarts', title: 'Service restarts', value: complete ? String(restarts.restarts) : '—',
      basis: complete
        ? `${restarts.restarted} of ${restarts.services} observed services restarted`
        : 'No current restart counts for the complete stack',
      perBot: per(stats => stats.bootId ? `boot ${stats.bootId.slice(0, 8)}${stats.sequence != null ? ` · seq ${stats.sequence}` : ''}` : null),
      state: complete ? coverage(inputs.filter(input => input.health !== null).length, total)
        : { kind: 'incomplete', reason: `${restarts.services} of ${restarts.expected || 'unknown'} expected services` },
    });
  }
  return tiles;
}

/** Per-tile footnote: the basis, then each bot's own value when more than one bot contributes. */
export function tileNote(tile: FleetTile): string {
  return tile.perBot.length > 1 ? `${tile.basis} · ${tile.perBot.map(row => `${row.name} ${row.text}`).join(' · ')}` : tile.basis;
}
