import test from 'node:test';
import assert from 'node:assert/strict';
import { frontendModules } from './helpers/frontend-module.mjs';

import { botHoldingsAt, holdingsEntry, unavailableEntry } from './helpers/holdings.mjs';

const { load } = frontendModules();
const { projectFleetAggregates } = load('features/bots/fleet-inventory.ts');
const { splitFleetLanes, paperNote } = load('features/bots/fleet-tiles.ts');
const lib = load('lib/fleet-holdings.ts');
const NOW = 1_800_000_000_000;

// Inventory comes only from each bot's fleet-holdings entry; `value` is the hand-written book total.
const reads = (bot, pairs, funnel = [{ stage: 'orders_created', count: 4 }], lots = [], value = 'complete') => ({
  bot,
  holdings: botHoldingsAt(lib, holdingsEntry(bot, pairs.map(([pair, units, marked]) => ({ pair, units, marked_value_quote: marked })), {
    held: pairs.filter(([, units]) => units !== null && Number(units) > 0).length,
    value: value === 'complete' ? pairs.reduce((total, [, , marked]) => total + Number(marked ?? 0), 0).toString() : value,
  }), NOW),
  cycles: { inventoryAge: { lots } },
  execution: { funnel },
});

test('same base in two quotes has separate cells and no common total', () => {
  const result = projectFleetAggregates([reads('a', [['BTC-USDC', '1', '100']]), reads('b', [['BTC-USDT', '1', '100']])], NOW);
  assert.equal(result.inventoryTotal, null);
  assert.deepEqual(result.inventory.map(([pair, row]) => [pair, row.value]), [['BTC-USDC', 100], ['BTC-USDT', 100]]);
  assert.deepEqual(result.assets, ['BTC-USDC', 'BTC-USDT']);
});

test('holdings expire on their own observation clock and missing bots stay visible', () => {
  const stale = reads('old', [['BTC-USDC', '1', '100']]);
  const fresh = reads('new', [['BTC-USDC', '1', '100']]);
  fresh.holdings.receivedAtMs += 10_000;
  const result = projectFleetAggregates([fresh, stale], NOW + 29_000);
  assert.equal(result.inventoryTotal, null);
  assert.deepEqual(result.incomplete, ['old']);
  assert.equal(result.heatCells.length, 1);
  assert.equal(result.inventory[0][1].value, 100);
  stale.holdings.entry.state = 'stale';
  assert.equal(projectFleetAggregates([stale], NOW).heatCells.length, 0);
});

test('per-symbol inventory, heatmap and lifecycle counts sum live bots only', () => {
  const live = reads('rsi_modular_v2', [['BTC-USDT', '0.01', '650'], ['ETH-USDT', '0', null]], undefined, [{ pair: 'BTC-USDT', ageSeconds: 7200 }]);
  const v3 = reads('meridian_v3', [['BTC-USDT', '0.02', '1300']]);
  const paper = reads('meridian_v4_paper', [['BTC-USDT', '5', '325000'], ['SOL-USDT', '10', '1400']], [{ stage: 'orders_created', count: 1000 }]);
  const withPaper = projectFleetAggregates([live, paper, v3], NOW);
  const liveOnly = projectFleetAggregates([live, v3], NOW);
  assert.deepEqual(withPaper.paper, ['meridian_v4_paper']);
  assert.deepEqual({ ...withPaper, paper: [] }, { ...liveOnly, paper: [] }, 'a paper bot changes no aggregate');
  assert.deepEqual(withPaper.inventory, [['BTC', { positions: 2, units: 0.03, value: 1950, oldest: 7200 }]]);
  assert.equal(withPaper.inventoryTotal, 1950);
  assert.deepEqual(withPaper.assets, ['BTC', 'ETH'], 'SOL is held only by the paper bot');
  assert.ok(withPaper.heatCells.every(cell => cell.row !== 'meridian_v4_paper'));
  assert.deepEqual(withPaper.funnel, [{ stage: 'orders_created', count: 8 }]);
});

test('the paper rule is the shared token rule and the note names the count', () => {
  const { live, paper, unknown } = splitFleetLanes([{ bot: 'meridian_v4_paper' }, { bot: 'meridian_v4_d2h_paper' }, { bot: 'papermill_v2', quant: { executionMode: 'live', freshness: 'current', admitted: true, observedAt: new Date(NOW).toISOString() } }, { bot: 'ok_rsi' }], NOW);
  assert.deepEqual(paper.map(item => item.bot), ['meridian_v4_paper', 'meridian_v4_d2h_paper']);
  assert.deepEqual(live.map(item => item.bot), ['papermill_v2']);
  assert.deepEqual(unknown.map(item => item.bot), ['ok_rsi']);
  assert.equal(paperNote(0), '');
  assert.equal(paperNote(1), '+1 paper bot, not counted');
  assert.equal(paperNote(2), '+2 paper bots, not counted');
});

test('an unavailable or partly valued live bot leaves the fleet inventory total unknown, never a partial sum', () => {
  const live = reads('rsi_modular_v2', [['BTC-USDT', '0.01', '650']]);
  const offline = { bot: 'ok_rsi', holdings: botHoldingsAt(lib, unavailableEntry('ok_rsi'), NOW), cycles: null, execution: null };
  const unread = { bot: 'meridian_v3', holdings: null, cycles: null, execution: null };
  const unpriced = reads('meridian_v3', [['ETH-USDT', '1', null]], undefined, [], null);
  assert.equal(projectFleetAggregates([live], NOW).inventoryTotal, 650);
  for (const other of [offline, unread, unpriced]) {
    const result = projectFleetAggregates([live, other], NOW);
    assert.equal(result.inventoryTotal, null, other.bot);
    assert.deepEqual(result.inventory.find(([asset]) => asset === 'BTC'), ['BTC', { positions: 1, units: 0.01, value: 650, oldest: null }]);
  }
});

test('a bot the server labels paper never adds to live inventory, even without a paper token in its id', () => {
  const live = reads('rsi_modular_v2', [['BTC-USDT', '0.01', '650']]);
  const simulated = reads('shadow_v4', [['BTC-USDT', '5', '325000']]);
  const byMode = projectFleetAggregates([live, { ...simulated, quant: { executionMode: 'paper' } }], NOW);
  assert.equal(byMode.inventoryTotal, 650);
  assert.deepEqual(byMode.funnel, live.execution.funnel);
  simulated.holdings = botHoldingsAt(lib, { ...simulated.holdings.entry, paper: true }, NOW);
  const result = projectFleetAggregates([live, simulated], NOW);
  assert.deepEqual(result.paper, ['shadow_v4']);
  assert.equal(result.inventoryTotal, 650);
  assert.ok(result.heatCells.every(cell => cell.row !== 'shadow_v4'));
});
