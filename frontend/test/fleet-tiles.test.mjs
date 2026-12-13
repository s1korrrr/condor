import test from 'node:test';
import assert from 'node:assert/strict';
import { frontendModules } from './helpers/frontend-module.mjs';
import { botHoldingsAt, holdingsEntry, unavailableEntry } from './helpers/holdings.mjs';

const { load } = frontendModules();
const lib = load('lib/fleet-holdings.ts');
const { projectFleetTiles, projectBotStats, tileNote, durationLabel, fillTotals } = load('features/bots/fleet-tiles.ts');
const { projectFleetHealth, stackRestarts } = load('features/bots/fleet-health.ts');
const now = Date.parse('2026-10-01T12:00:00Z');
const ago = seconds => new Date(now - seconds * 1000).toISOString();
// Fleet holdings with hand-written units; `held` is the server's held_pair_count for those units.
const holdingsOf = (name, units, held, over = {}) => botHoldingsAt(lib, holdingsEntry(name, units.map((value, index) => ({ pair: `P${index}-USDC`, units: value, marked_value_quote: value })), { held, value: null, known: '0', ...over }), now);

const funnel = (created, filled, canceled = 0, rejected = 0) => [{ stage: 'orders_created', count: created }, { stage: 'orders_filled', count: filled }, { stage: 'orders_canceled', count: canceled }, { stage: 'orders_rejected', count: rejected }];
const cycle = (over = {}) => ({ cycleId: 'c', pair: 'BTC-USDC', controllerId: 'btc', side: 'buy', outcome: 'closed_scored', result: 'win', openedAt: ago(7200), firstFillAt: ago(7000), closedAt: ago(3600), holdingSeconds: 3400, netPnl: '1', fees: '0.1', grossVolume: '100', fillCount: 2, closeType: null, closeReason: null, ...over });
const health = (restart = 0, bootId = 'fa3b7a25-4557', state = 'healthy') => ({ state: 'healthy', mode: 'running', generatedAt: ago(2), freshness: 'current', heartbeat: { state, bootId, lifecycleState: 'running', sequence: 12 }, services: [{ id: 'api', state: 'healthy', detail: '', restartCount: restart, startedAt: ago(9000), observedAt: ago(2) }, { id: 'exec', state: 'healthy', detail: '', restartCount: 0, startedAt: ago(9000), observedAt: ago(2) }], expected: ['api', 'exec'] });

function bot(name, over = {}) {
  return {
    bot: name, name: name.toUpperCase(), status: 'running', statusAtMs: now - 1000, statusThresholdSeconds: 30,
    view: { orders: [{}, {}], ordersStatus: { complete: true }, activeOrderCount: 2, activeExecutorCount: 3, stale: false, ageSeconds: 1, observedAt: ago(1) },
    holdings: holdingsOf(name, ['1', '0', '2'], 2),
    quant: { freshness: 'current', admitted: true, executionMode: 'live', observedAt: ago(4), pairs: [{ units: '1', workingOrders: 1 }], cycleCounts: { open: 9 } },
    cycles: { generatedAt: ago(2), quote: 'USDC', counts: { open: 2, closed_scored: 6, entry_pending: 1, entry_unfilled: 2 },
      cycles: [cycle(), cycle({ cycleId: 'old', firstFillAt: ago(100000), openedAt: ago(100100), closedAt: ago(95000), fillCount: 3 }), cycle({ cycleId: 'open', closedAt: null, outcome: 'open', fillCount: 1 })],
      stats: { scored: 6, minSample: 5, wins: 4, losses: 2, breakeven: 0, winRate: 4 / 6, averageHoldingSeconds: 3600, fees: '1.5', grossVolume: '1000', fillCount: 20 },
      inventoryAge: { availability: 'available', oldestSeconds: 86400 * 2, lots: [{ ageSeconds: 86400 * 2 }, { ageSeconds: 3600 }] } },
    execution: { fillRatio: 0.75, makerCount: 5, takerCount: 1, orderSampleSufficient: true, funnel: funnel(8, 6, 2, 0) },
    health: health(), ...over,
  };
}
const byId = tiles => Object.fromEntries(tiles.map(tile => [tile.id, tile]));

test('only an allowed lifecycle with its own unexpired clock admits a verified bot', () => {
  for (const over of [{ status: 'stale' }, { status: 'mystery' }, { statusAtMs: null }, { statusAtMs: now - 30000 },
    { statusThresholdSeconds: 1 }, { statusAtMs: now + 5001 }, { status: null, summaryGeneratedAt: now,
      summary: { status: 'running', report_at_ms: now, report_stale: false, paper: false, trading: 'can_trade' } }]) {
    const owner = bot('alpha', over);
    assert.notEqual(projectBotStats(owner, now).freshness.kind, 'fresh');
    assert.equal(byId(projectFleetTiles([owner], now)).B01.value, '—');
  }
  assert.equal(byId(projectFleetTiles([bot('alpha')], now)).B01.value, '1 / 1');
});

test('shadow_v4 without mode proof is not live even with legacy false flags', () => {
  const shadow = bot('shadow_v4', { quant: null, holdings: botHoldingsAt(lib, unavailableEntry('shadow_v4'), now), summary: { paper: false } });
  assert.equal(projectBotStats(shadow, now).lane, 'unknown');
  assert.equal(byId(projectFleetTiles([bot('alpha'), shadow], now)).B27.value, '2');
});

test('ratios use matched owners and do not invent missing outcomes', () => {
  const first = bot('A'), second = bot('B');
  first.execution.funnel = funnel(10, 8).slice(0, 2);
  second.execution.funnel = funnel(90, 0).slice(0, 1);
  delete second.cycles.stats.wins;
  delete second.cycles.stats.grossVolume;
  const tiles = byId(projectFleetTiles([first, second], now));
  assert.match(tiles.B37.value, /^80(?:\.0)?%$/);
  assert.match(tiles.B37.basis, /8\/10 orders filled/);
  assert.doesNotMatch(tiles.B37.basis, /0 canceled|0 rejected/);
  for (const tile of [tiles.B37, tiles.B36]) assert.match(tile.state.reason, /1 of 2/);
  assert.match(tiles.B36.value, /^66\.7%$/);
  assert.match(tiles.B38.basis, /15\.0 bps.*1 of 2 owners/);
});
const noUnavailable = tiles => { for (const tile of tiles) { assert.doesNotMatch(`${tile.title} ${tile.value} ${tile.basis}`, /unavailable/i, tile.id); assert.notEqual(tile.value, ''); } };

test('pending requires a current lifecycle response and admitted current observations', () => {
  const { projectQuantCycles } = load('features/bots/quant-roster.ts');
  const cycles = (seconds, counts = { entry_pending: 3, open: 4 }) => projectQuantCycles({ bot_id: 'alpha', execution_authorized: false,
    generated_at: ago(seconds), source: 'executor_lifecycle', cycles: [], cycle_counts: counts }, 'alpha');
  const owner = bot('alpha', { cycles: cycles(1) });
  for (const input of [{ ...owner, cycles: cycles(86400) }, { ...owner, cycles: cycles(30) }, { ...owner, cycles: cycles(-6) },
    { ...owner, cycles: { ...owner.cycles, generatedAt: null } }, { ...owner, quant: { ...owner.quant, admitted: false } },
    { ...owner, view: { ...owner.view, stale: true } }, { ...owner, quant: { ...owner.quant, freshness: 'stale' } }]) {
    const tile = byId(projectFleetTiles([input], now))['B03-entries'];
    assert.deepEqual([tile.value, tile.state.kind], ['—', 'unavailable']);
    assert.equal(projectBotStats(input, now).pendingEntries, null);
    const mixed = byId(projectFleetTiles([input, bot('beta')], now))['B03-entries'];
    assert.deepEqual([mixed.value, mixed.state.reason], ['1', '1 of 2 owners']);
  }
  assert.equal(projectBotStats(owner, now).pendingEntries, 3);
  assert.equal(projectBotStats(owner, now + 29_000).pendingEntries, null);
});

test('a missing lifecycle counter is unavailable, an explicit zero is a value', () => {
  const owner = bot('alpha');
  owner.cycles.counts = {};
  const pending = () => byId(projectFleetTiles([owner], now))['B03-entries'];
  assert.deepEqual([pending().value, pending().state.kind], ['—', 'unavailable']);
  owner.cycles.counts.entry_pending = 0;
  assert.deepEqual([pending().value, pending().state.kind], ['0', 'fresh']);
  assert.doesNotMatch(pending().basis, /0 entries ended unfilled/);
});

test('a future heartbeat is unavailable past clock skew, never a zero-second report', () => {
  const input = bot('alpha');
  input.quant.observedAt = ago(-6);
  const report = byId(projectFleetTiles([input], now))['B01-heartbeat'];
  assert.deepEqual([report.value, report.state.kind], ['—', 'unavailable']);
  assert.equal(projectBotStats(input, now).heartbeatAgeSeconds, null);
  input.quant.observedAt = ago(-5);
  assert.equal(projectBotStats(input, now).heartbeatAgeSeconds, 0);
});

test('paper evidence overrides live hints and unclassified owners never enter live sums', () => {
  const alpha = bot('alpha');
  for (const paper of [{ ...alpha, quant: { ...alpha.quant, executionMode: 'paper' } }, { ...alpha, summary: { paper: true } },
    { ...alpha, controller: { simulated: true } }, { ...alpha, holdings: { entry: { paper: true } } }]) {
    const tiles = byId(projectFleetTiles([bot('beta'), paper], now));
    assert.equal(tiles.B27.value, '2');
    assert.equal(tiles.B05.value, '20');
    assert.equal(tiles['B01-paper'].value, '+1');
  }
  const unknown = { ...alpha, holdings: null, quant: null };
  assert.equal(byId(projectFleetTiles([bot('beta'), unknown], now)).B27.value, '2');
});

test('retained zeros and incomplete or expired order lists cannot count as resting orders', () => {
  const old = bot('old', { view: null, quant: { freshness: 'stale', lastKnown: true, observedAt: ago(90), pairs: [{ workingOrders: 0 }], cycleCounts: { open: 0 } } });
  const missing = byId(projectFleetTiles([old], now)).B27;
  assert.equal(missing.state.kind, 'unavailable');
  assert.equal(missing.value, '—');
  for (const view of [null, { ...bot('old').view, ordersStatus: { complete: false } },
    { ...bot('old').view, expiresAt: now },
    { ...bot('old').view, observedAt: ago(30) }, { ...bot('old').view, stale: true }]) {
    const input = { ...old, view };
    assert.equal(projectBotStats(input, now).orders, null);
    const tile = byId(projectFleetTiles([bot('fresh'), input], now)).B27;
    assert.equal(tile.value, '2');
    assert.equal(tile.state.kind, 'incomplete');
    assert.match(tile.basis, /old/i);
  }
});

test('shelves separate owner observations from records without counting missing order lists', () => {
  const stale = bot('old', { view: { ...bot('old').view, stale: true } });
  const unread = bot('pending', { view: null });
  const tiles = projectFleetTiles([bot('fresh'), stale, unread, bot('v5_paper')], now);
  const ids = shelf => tiles.filter(tile => tile.shelf === shelf).map(tile => tile.id).sort();
  assert.deepEqual(ids('now'), ['B01', 'B01-heartbeat', 'B01-paper', 'B03', 'B03-entries', 'B26', 'B27', 'B38-restarts']);
  assert.deepEqual(ids('recorded'), ['B05', 'B26-cycles', 'B36', 'B36-hold', 'B37', 'B38', 'B39']);
  assert.ok(tiles.every(tile => ['now', 'recorded'].includes(tile.shelf)));
  const { B27: orders, B05: trades } = byId(tiles);
  assert.equal(orders.value, '2');
  assert.equal(orders.state.kind, 'incomplete');
  assert.equal(orders.state.reason, '1 of 3 owners');
  assert.equal(trades.value, '60');
  const none = byId(projectFleetTiles([stale, unread], now)).B27;
  assert.deepEqual([none.state.kind, none.value], ['unavailable', '—']);
  const empty = bot('empty', { view: { ...bot('empty').view, orders: [] } });
  assert.equal(byId(projectFleetTiles([empty], now)).B27.value, '0');
});

test('runtime executors and open lifecycle cycles never share a sum or current label', () => {
  const stale = bot('stale', { view: { ...bot('stale').view, stale: true, activeExecutorCount: 2 } });
  stale.cycles.counts.open = 3;
  const tiles = byId(projectFleetTiles([bot('live'), stale], now));
  assert.equal(tiles.B26.value, '3');
  assert.equal(tiles.B26.state.kind, 'incomplete');
  assert.equal(tiles['B26-cycles'].value, '3');
  assert.equal(tiles['B26-cycles'].shelf, 'recorded');
  assert.equal(tiles.B01.value, '1 verified / 2');
  assert.match(tiles['B26-cycles'].title, /cycles/i);
  assert.notEqual(tiles['B26-cycles'].state.kind, 'fresh');
});

test('unknown, partial and aged service coverage cannot certify zero restarts', () => {
  for (const observed of [{ ...health(), expected: [] }, { ...health(), services: [] },
    { ...health(), services: health().services.slice(0, 1) }, health()]) {
    const clock = observed.expected.length && observed.services.length === 2 ? now + 30_000 : now;
    const tile = byId(projectFleetTiles([bot('rsi', { health: observed, summary: { paper: false, lane_at_ms: clock } })], clock))['B38-restarts'];
    assert.equal(tile.value, '—');
    assert.equal(tile.state.kind, 'incomplete');
  }
});

test('one bot: every counter is computed from its own reads and no tile says Unavailable', () => {
  const tiles = byId(projectFleetTiles([bot('rsi')], now));
  noUnavailable(Object.values(tiles));
  assert.equal(tiles.B01.value, '1 / 1');
  assert.equal(tiles.B26.value, '3', 'runtime active executors win over lifecycle cycles');
  assert.equal(tiles.B03.value, '2 / 3', 'pairs holding units over registered pairs');
  assert.equal(tiles.B27.value, '2');
  assert.equal(tiles['B03-entries'].value, '1');
  assert.match(tiles['B03-entries'].basis, /2 entries ended unfilled/);
  assert.equal(tiles.B05.value, '20');
  assert.match(tiles.B05.basis, /24h 2 opened \/ 1 closed/, 'cycles older than 24h are excluded; an open cycle has no close');
  assert.equal(tiles.B36.value, '66.7%');
  assert.equal(tiles['B36-hold'].value, '1.0h');
  assert.equal(tiles.B39.value, '2.0d');
  assert.equal(tiles.B37.value, '75.0%');
  assert.match(tiles.B37.basis, /6\/8 orders filled · 2 canceled · 0 rejected · maker 5 \/ taker 1/);
  assert.equal(tiles.B38.value, '1.50');
  assert.match(tiles.B38.basis, /15\.0 bps of 1,?000 traded/);
  assert.equal(tiles['B01-heartbeat'].value, '4s');
  assert.equal(tiles['B38-restarts'].value, '0');
  assert.deepEqual(tiles.B26.perBot.length, 1);
  assert.equal(tileNote(tiles.B26), tiles.B26.basis, 'a single bot has no per-bot footnote');
});

test('two bots: counters add, ratios pool by counts, per-bot values stay in the footnote', () => {
  const second = bot('meridian', {
    view: { orders: [{}], ordersStatus: { complete: true }, activeOrderCount: 1, activeExecutorCount: 1, stale: false, ageSeconds: 1, observedAt: ago(1) },
    holdings: holdingsOf('meridian', ['0', '0.5'], 1),
    cycles: { quote: 'USDC', counts: { open: 1, entry_pending: 0, entry_unfilled: 1 }, cycles: [], stats: { scored: 2, minSample: 5, wins: 1, losses: 1, breakeven: 0, winRate: 0.5, averageHoldingSeconds: 7200, fees: '0.5', grossVolume: '500', fillCount: 4 }, inventoryAge: { availability: 'available', oldestSeconds: 7200, lots: [{ ageSeconds: 7200 }] } },
    execution: { fillRatio: 0.5, makerCount: 0, takerCount: 2, orderSampleSufficient: false, funnel: funnel(2, 1, 1) },
    quant: { freshness: 'current', admitted: true, executionMode: 'live', observedAt: ago(9), pairs: [], cycleCounts: { open: 1 } },
    health: health(2, 'bbbbbbbb-1111'),
  });
  const tiles = byId(projectFleetTiles([bot('rsi'), second], now));
  noUnavailable(Object.values(tiles));
  assert.equal(tiles.B01.value, '2 / 2');
  assert.equal(tiles.B26.value, '4');
  assert.equal(tiles.B03.value, '3 / 5');
  assert.equal(tiles.B27.value, '3');
  assert.equal(tiles.B05.value, '24');
  assert.equal(tiles.B36.value, '62.5%', 'pooled 5 wins of 8 scored cycles is above the 5 minimum, so a rate');
  assert.equal(tiles.B37.value, '70.0%', '7 filled of 10 created, pooled by order counts and not the mean of 75% and 50%');
  assert.equal(tiles.B37.state.kind, 'collecting', 'one bot is below the order sample minimum');
  assert.equal(tiles.B38.value, '2.00', 'fees pooled in one quote');
  assert.match(tiles.B38.basis, /13\.3 bps/);
  assert.equal(tiles.B39.value, '2.0d', 'oldest lot is the maximum across bots');
  assert.equal(tiles['B01-heartbeat'].value, '9s', 'the oldest owner heartbeat leads');
  assert.equal(tiles['B38-restarts'].value, '2', 'the shared api service counts once, at its highest restart count');
  assert.match(tileNote(tiles.B26), /RSI 3 · MERIDIAN 1$/);
  assert.equal(tiles.B26.perBot.map(row => row.text).join(','), '3,1');
});

test('three bots, one with a failed read: it still counts as registered and the tiles say how many bots they cover', () => {
  const failed = { bot: 'ok_rsi', name: 'ok_rsi', status: 'running', summary: { paper: false, lane_at_ms: now }, view: null, holdings: null, quant: null, cycles: null, execution: null, health: null };
  const tiles = byId(projectFleetTiles([bot('rsi'), bot('meridian'), failed], now));
  noUnavailable(Object.values(tiles));
  assert.equal(tiles.B01.value, '2 verified / 3');
  assert.equal(tiles.B01.state.kind, 'incomplete', 'an unread heartbeat is missing coverage, not an observed stale heartbeat');
  assert.equal(tiles.B01.state.reason, '2 of 3 owners');
  assert.match(tileNote(tiles.B01), /heartbeat not read/);
  assert.equal(tiles.B26.value, '6', 'only the two read bots contribute');
  assert.equal(tiles.B26.state.kind, 'incomplete');
  assert.equal(tiles.B26.state.reason, '2 of 3 owners');
  assert.equal(tiles.B03.value, '4 / 6');
  assert.equal(tiles.B26.perBot.length, 2, 'the failed bot is absent from the per-bot footnote instead of showing a placeholder');
});

test('a tile with no source in any bot is dropped rather than printed as Unavailable', () => {
  const bare = name => ({ bot: name, name, status: 'stopped', summary: { paper: false, lane_at_ms: now }, view: null, quant: null, cycles: null, execution: null, health: null });
  const tiles = projectFleetTiles([bare('a'), bare('b')], now);
  assert.deepEqual(tiles.map(tile => tile.id), ['B01']);
  assert.equal(tiles[0].value, '—');
  assert.equal(tiles[0].state.kind, 'unavailable');
  assert.deepEqual(projectFleetTiles([], now), [], 'no registered bot means no tiles');
  const unknown = projectFleetTiles([{ ...bare('a'), status: null }], now)[0];
  assert.equal(unknown.value, '—', 'an unknown lifecycle is never a zero');
});

test('fees from different quote currencies are shown side by side, never added', () => {
  const eur = bot('eur', { cycles: { ...bot('x').cycles, quote: 'EUR', stats: { ...bot('x').cycles.stats, fees: '2', grossVolume: '100' } } });
  const tile = byId(projectFleetTiles([bot('usd'), eur], now)).B38;
  assert.equal(tile.value, '1.50 USDC + 2.00 EUR');
  assert.doesNotMatch(tile.basis, /bps/, 'no cross-currency fee rate');
});

test('win rate waits for the owner minimum sample and says so', () => {
  const few = bot('few', { cycles: { ...bot('x').cycles, stats: { ...bot('x').cycles.stats, scored: 3, wins: 2, losses: 1, minSample: 10 } } });
  const tile = byId(projectFleetTiles([few], now)).B36;
  assert.equal(tile.value, '2W / 1L');
  assert.equal(tile.state.kind, 'collecting');
  assert.deepEqual(tile.state.sample, { have: 3, need: 10 });
});

test('executors fall back to lifecycle cycles, then to the quant summary, and the basis says which', () => {
  const noRuntime = bot('a', { view: null });
  assert.equal(projectBotStats(noRuntime, now).executors, 2);
  assert.equal(projectBotStats(noRuntime, now).executorsBasis, 'lifecycle');
  const onlyQuant = bot('b', { view: null, cycles: null });
  assert.equal(projectBotStats(onlyQuant, now).executors, 9);
  assert.match(byId(projectFleetTiles([noRuntime], now)).B26.basis, /lifecycle/);
});

test('operations health: only the requested bot, a stamped generation, and restarts count each service once', () => {
  const payload = bot => ({ schema_version: 1, bot_name: bot, health: { schema_version: 1, generated_at: ago(1), stack: { observed_at: ago(2) }, state: 'healthy', heartbeat: { state: 'healthy', boot_id: 'x', sequence: 3 }, services: [{ id: 'api', state: 'healthy', restart_count: 2, observed_at: ago(2) }, { id: 'api2', state: 'healthy', restart_count: null, observed_at: ago(2) }], expected_services: ['api', 'api2'] } });
  assert.equal(projectFleetHealth(payload('rsi'), 'ok_rsi', now), null, 'another bot is never presented');
  assert.equal(projectFleetHealth({ ...payload('rsi'), health: { ...payload('rsi').health, generated_at: new Date(now + 60_000).toISOString() } }, 'rsi', now), null, 'a future generation is rejected');
  const one = projectFleetHealth(payload('rsi'), 'rsi', now), two = projectFleetHealth(payload('meridian'), 'meridian', now);
  assert.deepEqual(stackRestarts([one, two, null]), { services: 1, expected: 2, restarts: 2, restarted: 1 });
  assert.equal(stackRestarts([null]), null, 'no operations read means no restart tile');
});

test('a fresh operations response cannot refresh missing or stale Docker observations', () => {
  const payload = { schema_version: 1, bot_name: 'rsi', health: {
    schema_version: 1, generated_at: ago(1), stack: { observed_at: ago(80) },
    services: [{ id: 'api', state: 'stale', restart_count: 0, observed_at: ago(80) }],
    expected_services: ['api'],
  } };
  for (const health of [payload.health, { ...payload.health, stack: {}, services: [] }]) {
    const observed = projectFleetHealth({ ...payload, health }, 'rsi', now);
    const tile = byId(projectFleetTiles([bot('rsi', { health: observed })], now))['B38-restarts'];
    assert.equal(tile.value, '—');
    assert.equal(tile.state.kind, 'incomplete');
    assert.match(tile.basis, /No current restart counts/);
  }
});

test('restart coverage uses Docker identities and the newest observed container', () => {
  const project = (bot, observed, restarts, started) => projectFleetHealth({
    schema_version: 1, bot_name: bot, health: { schema_version: 1, generated_at: ago(observed),
      stack: { observed_at: ago(observed) }, expected_services: ['api', 'research'],
      restart_expected_services: ['api'],
      services: [{ id: 'api', observed_at: ago(observed), started_at: ago(started), restart_count: restarts },
        { id: 'research', observed_at: ago(observed), restart_count: null }],
    },
  }, bot, now);
  const old = project('rsi', 16, 5, 200), replacement = project('meridian', 1, 0, 10);
  assert.deepEqual(stackRestarts([replacement, old]), { services: 1, expected: 1, restarts: 0, restarted: 0 });
  assert.deepEqual(stackRestarts([old, project('meridian', 1, null, 10)]),
    { services: 0, expected: 1, restarts: 0, restarted: 0 });
});

test('durations are compact and never negative', () => {
  assert.deepEqual([4, 125, 7200, 172800].map(durationLabel), ['4s', '2m', '2.0h', '2.0d']);
  assert.equal(durationLabel(-1), '—');
  assert.equal(durationLabel(null), '—');
});

test('a bot without scored cycles still counts its recorded fills, fees and volume', () => {
  const rows = [
    { fee: '0.05', volume: '50', pair: 'ETH-USDC', timestamp: ago(3000) },
    { fee: '0.07', volume: '70', pair: 'BTC-USDC', timestamp: ago(9000) },
  ];
  const totals = fillTotals(rows);
  assert.deepEqual({ count: totals.count, quote: totals.quote }, { count: 2, quote: 'USDC' });
  assert.ok(Math.abs(totals.fees - 0.12) < 1e-9 && totals.volume === 120);
  assert.equal(fillTotals([]), null);
  assert.equal(fillTotals([{ ...rows[0], fee: null }, rows[1]]).fees, null, 'a partial ledger is never presented as complete');
  const legacy = projectBotStats(bot('v1', { cycles: null, execution: null, quant: null, fillTotals: totals }), now);
  assert.equal(legacy.fills, 2);
  assert.equal(legacy.quote, 'USDC');
  assert.ok(Math.abs(legacy.fees - 0.12) < 1e-9);
  const tiles = byId(projectFleetTiles([bot('v2'), bot('v1', { cycles: null, execution: null, quant: null, fillTotals: totals })], now));
  assert.equal(tiles.B05.value, '22', 'V2 fills (20) plus the legacy bot ledger (2)');
  noUnavailable(Object.values(tiles));
});

// Live shapes 2026-10-05: the owner withholds lifetime fees for V3 (`quote_currency: unknown`) and V1 (13 legacy 6dp
// receipts), while every fill in each ledger carries a fee. The server fleet summary already falls back to the ledger.
const ledgerRow = (fee, volume, exact = true) => ({ fee, volume, pair: 'ETH-USDC', timestamp: ago(600), feeExact: exact });
const v3Cycles = over => ({ ...bot('x').cycles, quote: 'unknown', stats: { ...bot('x').cycles.stats, fees: null, grossVolume: null, fillCount: 2 }, ...over });

test('fees stay the same when the owner cycles land after the fill ledger: a withheld owner total falls back to the ledger', () => {
  const ledger = fillTotals([ledgerRow('0.6', '700'), ledgerRow('0.5923', '705')], 500);
  const loading = projectBotStats(bot('v3', { cycles: null, fillTotals: ledger }), now);
  const loaded = projectBotStats(bot('v3', { cycles: v3Cycles(), fillTotals: ledger }), now);
  assert.ok(Math.abs(loading.fees - 1.1923) < 1e-9);
  assert.equal(loaded.fees, loading.fees, 'a null owner aggregate must not erase a value the ledger proves');
  assert.equal(loaded.volume, 1405, 'volume follows the fee source so the bps rate is one cohort');
  assert.equal(loaded.quote, 'USDC', "'unknown' is not a currency; the ledger pairs supply it");
  const tile = byId(projectFleetTiles([bot('v2'), bot('v3', { cycles: v3Cycles(), fillTotals: ledger })], now)).B38;
  assert.equal(tile.state.kind, 'fresh', 'both bots have fee receipts');
  assert.equal(tile.unit, 'USDC', 'one quote, not a blank group beside USDC');
  assert.match(tile.perBot.find(row => row.bot === 'v3').text, /fill ledger/);
});

test('owner fees win when published; a saturated ledger or an unpriced fee row never stands in for a lifetime total', () => {
  const ledger = fillTotals([ledgerRow('9', '900')], 500);
  assert.equal(projectBotStats(bot('v2', { fillTotals: ledger }), now).fees, 1.5, 'owner aggregate precedes the ledger');
  const saturated = fillTotals([ledgerRow('0.1', '10'), ledgerRow('0.1', '10')], 2);
  assert.equal(saturated.saturated, true);
  assert.equal(projectBotStats(bot('v3', { cycles: v3Cycles(), fillTotals: saturated }), now).fees, null, 'a page-limited ledger is a lower bound');
  assert.equal(projectBotStats(bot('v3', { cycles: null, fillTotals: saturated }), now).fills, null, 'nor is its row count a lifetime fill count');
  const partial = fillTotals([ledgerRow(null, '10'), ledgerRow('0.1', '10')], 500);
  assert.equal(projectBotStats(bot('v3', { cycles: v3Cycles(), fillTotals: partial }), now).fees, null);
});

test('legacy rounded fee receipts are counted and named, not presented as exact', () => {
  const ledger = fillTotals([ledgerRow('0.006228', '7', false), ledgerRow('0.0908', '100')], 500);
  assert.equal(ledger.inexactFees, 1);
  const tile = byId(projectFleetTiles([bot('v1', { cycles: { ...bot('x').cycles, stats: { ...bot('x').cycles.stats, fees: null } }, fillTotals: ledger })], now)).B38;
  assert.match(tile.basis, /1 legacy rounded fee receipt/);
});

test('unavailable or partial fleet holdings are not an empty inventory', () => {
  const unadmitted = bot('v3', { view: null, summary: { paper: false, lane_at_ms: now }, holdings: botHoldingsAt(lib, unavailableEntry('v3', 'OWNER_NOT_READY'), now), quant: { freshness: 'current', admitted: false, observedAt: ago(4), pairs: [], cycleCounts: { open: null } } });
  const stats = projectBotStats(unadmitted, now);
  assert.equal(stats.held, null, 'zero of zero pairs is not a read');
  assert.equal(projectBotStats(bot('v3', { holdings: null }), now).held, null, 'unread holdings are unknown');
  const partial = bot('v3', { holdings: holdingsOf('v3', ['1', null], null, { reasons: ['PAIR_QUANTITY_UNKNOWN'] }) });
  assert.equal(projectBotStats(partial, now).held, null, 'a partial book has no held count');
  assert.equal(projectBotStats(bot('v3', { holdings: null, quant: { freshness: 'current', admitted: true, observedAt: ago(4), pairs: [{ units: '3', workingOrders: 0 }], cycleCounts: { open: 0 } } }), now).held, null, 'the quant summary never stands in for fleet holdings');
  const tile = byId(projectFleetTiles([bot('v1'), bot('v2'), unadmitted], now)).B03;
  assert.equal(tile.value, '4 / 6');
  assert.equal(tile.state.kind, 'incomplete');
  assert.equal(tile.state.reason, '2 of 3 owners');
  const admittedEmpty = bot('v4', { view: null, holdings: holdingsOf('v4', ['0'], 0) });
  assert.equal(projectBotStats(admittedEmpty, now).held, 0, 'an admitted flat owner is a real zero');
  assert.equal(projectBotStats(admittedEmpty, now).registered, 1);
});

test('held counts from stale fleet holdings remain last known but do not enter Now', () => {
  const old = bot('v2', { holdings: botHoldingsAt(lib, holdingsEntry('v2', [{ pair: 'BNB-USDC', units: '4', marked_value_quote: '2400' }], { held: 1, value: '2400', state: 'stale' }), now, 45_000) });
  assert.equal(projectBotStats(old, now).inventoryState, 'stale');
  const tile = byId(projectFleetTiles([bot('v1'), old], now)).B03;
  assert.equal(tile.value, '2 / 3');
  assert.equal(tile.state.reason, '1 of 2 owners');
  assert.equal(byId(projectFleetTiles([old], now)).B03.value, '—');
  // Current per the server, but aged past 30 s by the client age rule: shown as last known, never as current.
  const aged = bot('v2', { holdings: botHoldingsAt(lib, holdingsEntry('v2', [{ pair: 'BNB-USDC', units: '4', marked_value_quote: '2400' }], { held: 1, value: '2400' }), now, 30_000) });
  assert.equal(projectBotStats(aged, now).inventoryState, 'stale');
});

test('a heartbeat that has not been read yet is collecting, not stale; a read old heartbeat is stale', () => {
  const pending = { bot: 'v3', name: 'V3', status: 'running', summary: { paper: false, lane_at_ms: now }, view: null, quant: null, cycles: null, execution: null, health: null };
  const first = byId(projectFleetTiles([bot('v1'), pending], now));
  assert.notEqual(first.B01.state.kind, 'stale', 'first paint before the owner reads land must not flag a stale bot');
  assert.equal(first.B01.state.kind, 'incomplete');
  assert.equal(first.B01.state.reason, '1 of 2 owners');
  assert.match(tileNote(first.B01), /heartbeat not read/);
  assert.notEqual(first['B01-heartbeat'].state.kind, 'stale');
  const old = bot('v3', { quant: { ...bot('x').quant, freshness: 'stale', observedAt: ago(120) } });
  const later = byId(projectFleetTiles([bot('v1'), old], now));
  assert.equal(later.B01.state.kind, 'stale');
  assert.equal(later['B01-heartbeat'].state.kind, 'stale');
});

test('maker/taker keeps the owner unclassified bucket instead of printing 0/0', () => {
  const plainLimit = bot('v3', { execution: { ...bot('x').execution, makerCount: 0, takerCount: 0, liquidityUnclassifiedCount: 43 } });
  const stats = projectBotStats(plainLimit, now);
  assert.equal(stats.liquidityUnclassified, 43);
  const tile = byId(projectFleetTiles([bot('v1'), plainLimit], now)).B37;
  assert.match(tile.basis, /maker 5 \/ taker 1 · 43 \(1 of 2 owners\) unclassified/);
});

test('paper bots never add to fleet tiles; they get their own clearly labelled count', () => {
  const live = bot('rsi');
  const paperA = bot('meridian_v4_paper', { execution: { fillRatio: 0.1, makerCount: 0, takerCount: 9, orderSampleSufficient: true, funnel: funnel(100, 10) } });
  const paperB = bot('meridian_v4_d2h_paper', { status: 'stopped' });
  const tiles = byId(projectFleetTiles([live, paperA, paperB], now));
  const alone = byId(projectFleetTiles([live], now));
  for (const id of ['B01', 'B26', 'B03', 'B27', 'B03-entries', 'B05', 'B36', 'B37', 'B38', 'B38-restarts']) {
    assert.equal(tiles[id].value, alone[id].value, `${id} counts live bots only`);
    assert.ok(tiles[id].perBot.every(row => !/paper/i.test(row.bot)), `${id} lists no paper bot`);
  }
  assert.equal(tiles.B01.value, '1 / 1');
  assert.match(tiles.B01.basis, /\+2 paper bots, not counted/);
  assert.equal(tiles['B01-paper'].value, '+2');
  assert.equal(tiles['B01-paper'].unit, 'paper');
  assert.deepEqual(tiles['B01-paper'].perBot.map(row => row.bot), ['meridian_v4_paper', 'meridian_v4_d2h_paper']);
  assert.equal(alone['B01-paper'], undefined, 'no paper tile without paper bots');
  const onlyPaper = projectFleetTiles([paperA], now);
  assert.deepEqual(onlyPaper.map(tile => tile.id), ['B01-paper'], 'paper alone never produces live fleet figures');
  assert.match(tileNote(onlyPaper[0]), /not counted/);
});
