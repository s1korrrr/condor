import type { PanelState } from '@/features/quant-ops/panel-state';
import { formatDecimal } from '@/features/quant-ops/format';
import { projectBotInventory, type buildBotPositionView } from './position-view';
import type { BotHoldings, HoldingsState } from '@/lib/fleet-holdings';
import type { ExecutionStats, QuantBotSummary, QuantCycles } from './quant-roster';
import { paperHeartbeat, stackRestarts, type FleetHealth } from './fleet-health';
import { paperNote, splitPaper } from './fleet-inventory';

/**
 * Bot-focused fleet KPIs. Every tile is a sum or union over the registered LIVE bots, computed from the reads the
 * Bots page already holds; money PnL stays in Capital. Paper bots are never added in: they are counted in their
 * own "Paper bots" tile. Working orders distinguishes missing current lists from a verified zero.
 */

type View = Pick<ReturnType<typeof buildBotPositionView>, 'orders' | 'ordersStatus' | 'activeOrderCount' | 'activeExecutorCount' | 'stale' | 'expiresAt' | 'ageSeconds' | 'observedAt'>;

export type FleetBotInput = {
  bot: string; name: string; status: string | null;
  view: View | null;
  /** The bot's `fleet-holdings.v1` entry: the only source of held/registered pair counts. */
  holdings?: BotHoldings | null;
  quant: Pick<QuantBotSummary, 'freshness' | 'observedAt' | 'pairs' | 'cycleCounts'> & Partial<Pick<QuantBotSummary, 'admitted'>> | null;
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
  const observed = at(view?.observedAt);
  const runtimeCurrent = view && !view.stale && observed != null && observed <= now + 5_000
    && now < (view.expiresAt ?? observed + FLEET_FRESH_MS);
  const runtimeExecutors = runtimeCurrent ? view.activeExecutorCount : null;
  const lifecycleExecutors = cycles?.counts.open ?? quant?.cycleCounts.open ?? null;
  const executors = runtimeExecutors ?? lifecycleExecutors;
  // Held counts are the server's: `held_pair_count` is null unless the inventory is complete, and an unavailable
  // bot is not "0 of 0 pairs". The same projection feeds the fleet summary cards and the phone.
  const inventory = projectBotInventory(input.holdings ?? null, now);
  const held = inventory.heldPairCount, registered = inventory.registeredPairCount;
  const orders = runtimeCurrent && view.orders != null && view.ordersStatus.complete === true ? view.orders.length : null;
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
  const observedAt = quant?.observedAt ?? view?.observedAt ?? null;
  const observedMs = at(observedAt);
  const age = observedMs === null ? null : Math.max(0, (now - observedMs) / 1000);
  const paperClock = input.paperOwner ? paperHeartbeat(input.paperOwner.generatedAtMs, input.paperOwner.state, now) : null;
  // Fees: the owner's exact lifetime total when it publishes one in a known quote; when it withholds it (null, or
  // an `unknown` quote), the fill ledger stands in only if it is complete. Same precedence as the server summary,
  // so a value never appears from the ledger while cycles load and then vanishes when they land.
  const cycleQuote = cycles?.quote && cycles.quote !== 'unknown' ? cycles.quote : null;
  const ledger = input.fillTotals && !input.fillTotals.saturated ? input.fillTotals : null;
  const ownerFees = stats ? finite(stats.fees) : null;
  const feesBasis: BotStats['feesBasis'] = ownerFees !== null && cycleQuote !== null ? 'owner cycles' : ledger?.fees != null && ledger.quote ? 'fill ledger' : null;
  return {
    bot: input.bot, name: input.name, status: input.status,
    executors, executorsBasis: runtimeExecutors != null ? 'runtime' : lifecycleExecutors != null ? 'lifecycle' : null,
    held, registered, inventoryState: inventory.state, orders,
    pendingEntries: cycles ? cycles.counts.entry_pending ?? 0 : null,
    unfilledEntries: cycles ? cycles.counts.entry_unfilled ?? 0 : null,
    fills: stats?.fillCount ?? fillRows ?? ledger?.count ?? null, opened24h, closed24h,
    scored: stats ? stats.scored : null, wins: stats ? stats.wins : null, losses: stats ? stats.losses : null, breakeven: stats ? stats.breakeven : null,
    minSample: stats?.minSample ?? 0,
    avgHoldSeconds: stats && stats.scored > 0 ? stats.averageHoldingSeconds : null,
    oldestLotSeconds: oldestLot, openLots: lots ? lots.lots.length : null,
    ordersCreated: created, ordersFilled: stage(execution, 'orders_filled'), ordersCanceled: stage(execution, 'orders_canceled'), ordersRejected: stage(execution, 'orders_rejected'),
    fillRatio: execution?.fillRatio ?? null, makers: execution?.makerCount ?? null, takers: execution?.takerCount ?? null,
    liquidityUnclassified: execution?.liquidityUnclassifiedCount ?? null,
    orderSampleSufficient: execution?.orderSampleSufficient === true,
    fees: feesBasis === 'owner cycles' ? ownerFees : feesBasis === 'fill ledger' ? ledger!.fees : null,
    volume: feesBasis === 'fill ledger' ? ledger!.volume : stats ? finite(stats.grossVolume) : ledger?.volume ?? null,
    quote: feesBasis === 'fill ledger' ? ledger!.quote : cycleQuote ?? ledger?.quote ?? null,
    feesBasis, inexactFees: feesBasis === 'fill ledger' ? ledger!.inexactFees : 0,
    heartbeatAgeSeconds: paperClock ? paperClock.ageSeconds : age, heartbeatCurrent: paperClock ? paperClock.current : quant?.freshness === 'current', heartbeatRead: paperClock ? paperClock.ageSeconds !== null : quant !== null,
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

/**
 * The one freshness rule for a bot: the owner quant summary is current, the runtime view is not stale, and both
 * observations are inside the freshness window at `now`. A process heartbeat never substitutes for them.
 */
export function fleetBotFreshness(input: Pick<FleetBotInput, 'view' | 'quant'> | null, now: number): PanelState {
  if (!input || (!input.view && !input.quant)) return { kind: 'collecting', reason: 'Reading owner observations' };
  if (!input.view) return { kind: 'incomplete', reason: 'Runtime observation has not been read yet' };
  const age = (value: string | null | undefined) => { const time = value ? Date.parse(value) : NaN; return Number.isFinite(time) ? now - time : null; };
  const viewAge = age(input.view.observedAt), quantAge = age(input.quant?.observedAt);
  const current = input.quant?.freshness === 'current' && !input.view.stale
    && viewAge !== null && viewAge < FLEET_FRESH_MS && quantAge !== null && quantAge < FLEET_FRESH_MS;
  return current ? { kind: 'fresh', observedAt: input.quant!.observedAt }
    : { kind: 'stale', observedAt: input.quant?.observedAt ?? null, reason: 'Owner observation is not current; last-known values shown.' };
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
  const { live: inputs, paper } = splitPaper(allInputs);
  const paperTile: FleetTile[] = paper.length ? [{
    shelf: 'now', id: 'B01-paper', title: 'Paper bots', value: `+${paper.length}`, unit: 'paper',
    basis: 'simulated lanes · listed below, not counted in these tiles',
    perBot: paper.length > 1 ? paper.map(input => ({ bot: input.bot, name: input.name, text: (input.status ?? 'unverified').replaceAll('_', ' ') })) : [],
    state: fleetSummaryFreshness(paper.map(input => ({ name: input.name, state: fleetBotFreshness(input, now) }))),
  }] : [];
  const bots = inputs.map(input => projectBotStats(input, now));
  const total = bots.length;
  if (!total) return paperTile;
  const tiles: FleetTile[] = [];
  const per = (read: (stats: BotStats) => string | null) => bots.flatMap(stats => { const text = read(stats); return text == null ? [] : [{ bot: stats.bot, name: stats.name, text }]; });
  const withValue = (read: (stats: BotStats) => number | null) => bots.filter(stats => read(stats) != null).length;

  // Bots: lifecycle plus owner heartbeat.
  const running = bots.filter(stats => stats.status === 'running').length;
  const known = bots.filter(stats => stats.status != null && ['running', 'starting', 'stopping', 'stopped', 'exited'].includes(stats.status)).length;
  const fresh = bots.filter(stats => stats.heartbeatCurrent).length;
  const unread = bots.filter(stats => !stats.heartbeatRead).length;
  const staleRead = bots.filter(stats => stats.heartbeatRead && !stats.heartbeatCurrent).length;
  tiles.push({
    shelf: 'now', id: 'B01', title: 'Active bots', value: known === total ? `${running} / ${total}` : `${running} verified / ${total}`,
    basis: `${known === total ? `lifecycle status · heartbeat current ${fresh}/${total}` : `${total - known} bot${total - known === 1 ? '' : 's'} without a verified lifecycle · heartbeat current ${fresh}/${total}`}${paper.length ? ` · ${paperNote(paper.length)}` : ''}`,
    perBot: per(stats => `${(stats.status ?? 'unverified').replaceAll('_', ' ')}${stats.heartbeatCurrent ? '' : stats.heartbeatRead ? ' · heartbeat stale' : ' · heartbeat not read'}`),
    // Stale means an observed lifecycle or heartbeat is old; an owner summary that has not been read yet is incomplete.
    state: known === total && fresh === total ? { kind: 'fresh' }
      : known < total ? { kind: 'stale', reason: `Lifecycle status is stale or unknown for ${total - known} bot(s); only verified running bots are counted.` }
      : staleRead > 0 ? { kind: 'stale', reason: `${staleRead} bot heartbeat(s) are not current.` }
      : coverage(total - unread, total),
  });
  tiles.push(...paperTile);

  const runtime = bots.filter(stats => stats.executorsBasis === 'runtime');
  const cycles = bots.filter(stats => stats.executorsBasis === 'lifecycle');
  for (const group of [runtime, cycles]) {
    if (!group.length) continue;
    const active = group === runtime;
    const missing = bots.filter(stats => !group.includes(stats)).map(stats => stats.name);
    tiles.push({
      shelf: 'now', id: active || !runtime.length ? 'B26' : 'B26-cycles',
      title: active ? 'Active executors' : 'Open lifecycle cycles',
      value: String(sum(group.map(stats => stats.executors))),
      basis: (active ? 'runtime active executors' : 'last reported lifecycle counts') + (missing.length ? ' · not counted: ' + missing.join(', ') : ''),
      perBot: per(stats => group.includes(stats) ? String(stats.executors) : null),
      state: active ? coverage(group.length, total)
        : { kind: 'incomplete', reason: 'Lifecycle counts are not current runtime executors.' },
    });
  }

  const held = sum(bots.map(stats => stats.held));
  if (held !== null) {
    const readBots = bots.filter(stats => stats.held != null);
    const staleBots = readBots.filter(stats => stats.inventoryState !== 'current');
    tiles.push({
      shelf: 'now', id: 'B03', title: 'Open positions', value: `${held} / ${readBots.reduce((count, stats) => count + (stats.registered ?? 0), 0)}`,
      basis: `pairs holding units / registered pairs · fleet holdings${staleBots.length ? ` · ${staleBots.length} last known` : ''}`,
      perBot: per(stats => stats.held == null ? null : `${stats.held}/${stats.registered}${stats.inventoryState === 'current' ? '' : ' last known'}`),
      state: staleBots.length ? { kind: 'stale', reason: `Holdings of ${staleBots.map(stats => stats.name).join(', ')} are not current; their counts are last known.` } : coverage(readBots.length, total),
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
  if (pending !== null) {
    const unfilled = sum(bots.map(stats => stats.unfilledEntries)) ?? 0;
    tiles.push({
      shelf: 'now', id: 'B03-entries', title: 'Entries pending', value: String(pending), basis: `${unfilled} entr${unfilled === 1 ? 'y' : 'ies'} ended unfilled · lifecycle cycles`,
      perBot: per(stats => stats.pendingEntries == null ? null : `${stats.pendingEntries} pending · ${stats.unfilledEntries ?? 0} unfilled`), state: coverage(withValue(stats => stats.pendingEntries), total),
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

  const scored = sum(bots.map(stats => stats.scored));
  if (scored !== null) {
    const wins = sum(bots.map(stats => stats.wins)) ?? 0, losses = sum(bots.map(stats => stats.losses)) ?? 0, breakeven = sum(bots.map(stats => stats.breakeven)) ?? 0;
    const minSample = Math.max(0, ...bots.map(stats => stats.minSample));
    const sufficient = scored >= Math.max(1, minSample);
    tiles.push({
      shelf: 'recorded', id: 'B36', title: 'Win rate', value: sufficient ? percent(wins / scored) : `${wins}W / ${losses}L`,
      basis: `${wins}W / ${losses}L${breakeven ? ` / ${breakeven} even` : ''} · ${scored} scored closed cycle${scored === 1 ? '' : 's'}${sufficient ? '' : ` (rate after ${minSample})`}`,
      perBot: per(stats => stats.scored == null ? null : `${stats.wins}W/${stats.losses}L`),
      state: sufficient ? coverage(withValue(stats => stats.scored), total, 'Cycle projection') : { kind: 'collecting', sample: { have: scored, need: Math.max(1, minSample) }, reason: 'Scored closed cycles' },
    });
    const holdBots = bots.filter(stats => stats.avgHoldSeconds != null && (stats.scored ?? 0) > 0);
    const holdWeight = holdBots.reduce((count, stats) => count + stats.scored!, 0);
    if (holdBots.length && holdWeight > 0) {
      tiles.push({
        shelf: 'recorded', id: 'B36-hold', title: 'Average hold', value: durationLabel(holdBots.reduce((acc, stats) => acc + stats.avgHoldSeconds! * stats.scored!, 0) / holdWeight),
        basis: 'first fill to close · scored cycles, weighted',
        perBot: per(stats => stats.avgHoldSeconds == null ? null : durationLabel(stats.avgHoldSeconds)), state: coverage(holdBots.length, total, 'Holding time'),
      });
    }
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

  const created = sum(bots.map(stats => stats.ordersCreated));
  const filledOrders = sum(bots.map(stats => stats.ordersFilled));
  const ratios = bots.map(stats => stats.fillRatio);
  if (created !== null && created > 0 && filledOrders !== null) {
    const canceled = sum(bots.map(stats => stats.ordersCanceled)) ?? 0, rejected = sum(bots.map(stats => stats.ordersRejected)) ?? 0;
    const makers = sum(bots.map(stats => stats.makers)), takers = sum(bots.map(stats => stats.takers)), unclassified = sum(bots.map(stats => stats.liquidityUnclassified));
    const sufficient = bots.filter(stats => stats.ordersCreated != null).every(stats => stats.orderSampleSufficient);
    tiles.push({
      shelf: 'recorded', id: 'B37', title: 'Fill ratio', value: percent(filledOrders / created),
      basis: `${filledOrders}/${created} orders filled · ${canceled} canceled · ${rejected} rejected${makers != null || takers != null ? ` · maker ${makers ?? 0} / taker ${takers ?? 0}${unclassified ? ` · ${unclassified} unclassified` : ''}` : ''}`,
      perBot: per(stats => stats.fillRatio == null ? null : percent(stats.fillRatio)),
      state: !sufficient ? { kind: 'collecting', reason: 'Order sample is below the owner minimum for at least one bot; the ratio is provisional.' } : coverage(withValue(stats => stats.ordersCreated), total, 'Order funnel'),
    });
  } else if (ratios.some(ratio => ratio != null)) {
    const known = ratios.filter((ratio): ratio is number => ratio != null);
    tiles.push({
      shelf: 'recorded', id: 'B37', title: 'Fill ratio', value: percent(known.reduce((acc, ratio) => acc + ratio, 0) / known.length),
      basis: 'filled / placed orders · mean of per-bot ratios',
      perBot: per(stats => stats.fillRatio == null ? null : percent(stats.fillRatio)), state: coverage(known.length, total, 'Execution stats'),
    });
  }

  // Fees stay per quote currency; two quotes are shown side by side, never added.
  const feeBots = bots.filter(stats => stats.fees != null);
  if (feeBots.length) {
    const byQuote = new Map<string, { fees: number; volume: number | null }>();
    for (const stats of feeBots) {
      const key = stats.quote && stats.quote !== 'unknown' ? stats.quote : '';
      const entry = byQuote.get(key) ?? { fees: 0, volume: 0 };
      entry.fees += stats.fees!;
      entry.volume = entry.volume == null || stats.volume == null ? null : entry.volume + stats.volume;
      byQuote.set(key, entry);
    }
    const groups = [...byQuote.entries()];
    const bps = groups.length === 1 && groups[0][1].volume ? (groups[0][1].fees / groups[0][1].volume) * 10_000 : null;
    const inexact = feeBots.reduce((count, stats) => count + stats.inexactFees, 0);
    const legacy = inexact ? ` · includes ${inexact} legacy rounded fee receipt${inexact === 1 ? '' : 's'}` : '';
    tiles.push({
      shelf: 'recorded', id: 'B38', title: 'Lifetime fees', value: groups.map(([quote, entry]) => `${formatDecimal(entry.fees, 4)}${quote && groups.length > 1 ? ` ${quote}` : ''}`).join(' + '),
      unit: groups.length === 1 ? groups[0][0] || undefined : undefined,
      basis: `${bps == null ? 'native fill fees' : `${bps.toFixed(1)} bps of ${formatDecimal(groups[0][1].volume!, 0)} traded`}${legacy}`,
      perBot: per(stats => stats.fees == null ? null : `${formatDecimal(stats.fees, 4)}${stats.volume ? ` · ${((stats.fees / stats.volume) * 10_000).toFixed(1)} bps` : ''}${stats.feesBasis === 'fill ledger' ? ` · fill ledger${stats.inexactFees ? `, ${stats.inexactFees} legacy` : ''}` : ''}`), state: coverage(feeBots.length, total, 'Fee receipts'),
    });
  }

  const ages = bots.filter(stats => stats.heartbeatAgeSeconds != null);
  if (ages.length) {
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
