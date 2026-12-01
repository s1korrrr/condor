// Falco, Nest 20261201T075310Z: the Money page has ONE daily view, "Day by day", and it is the restore-aware report.
// The legacy table showed a realized change across an owner restore (a number); the report withholds it as UNAVAILABLE
// with its data-quality reason. Everything below compares text, counts and captured props, never DOM nodes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';

const U = 'UNAVAILABLE';
const REASON = '2/288 slots present; 2/288 with values; realized PnL and fees unavailable: owner provides neither restore-aware accounting lineage nor authoritative interval totals';
const day = Date.UTC(2026, 10, 14);
const reportRow = (bot, fields = {}) => ({
  day, date: '2026-11-14', bot, unit: 'USDC', first_at_ms: day, last_at_ms: day + 1435 * 60_000,
  equity_start: '100', equity_end: '110', equity_change: '10', equity_change_pct: '10.000000000000',
  realized_pnl: U, fees: U, unrealized_pnl_end: '-2', buys: U, sells: U, fills: U, cash_end: U, held_value_end: U,
  samples: 2, expected_samples: 288, present_slots: 2, value_slots: 2, missing_slots: 286, gaps: 0, partial: false, data_quality: REASON, ...fields,
});
// The legacy payload: realized_change is computed across the restore and reads -80.
const legacy = [{ day, samples: 2, gaps: 0, valid: 2, equity_valid: 2, equity_start: '100', equity_end: '20', equity_change: '-80', realized_change: '-80', first_at_ms: day, last_at_ms: day + 1435 * 60_000 }];
const read = { rows: [], daily: legacy, daily_report: [reportRow('v5'), reportRow('helm', { equity_start: U, equity_end: U, equity_change: U, equity_change_pct: U, unrealized_pnl_end: U, samples: 0, value_slots: 0, present_slots: 0, missing_slots: 288, data_quality: 'no samples' })], sampler: false, range: '7d' };

function load(extra = {}) {
  return frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => ({ data: queryKey[0] === 'v5-money' ? read : undefined }) },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
    ...extra,
  }, { 'v5/V5Money.tsx': ['reportColumns'] }).load('v5/V5Money.tsx');
}

test('the page has exactly one daily table, named Day by day, built from the restore-aware report', () => {
  const tables = [];
  const { V5Money } = load({ '@/features/quant-ops/kit/DataTable': { DataTable: props => { tables.push(props); return null; } } });
  const html = renderToStaticMarkup(React.createElement(V5Money));
  assert.equal(tables.length, 1);
  assert.equal(tables[0].label, 'Day by day');
  assert.deepEqual(tables[0].rows, read.daily_report);
  assert.equal(tables[0].rows.some(row => 'realized_change' in row), false);
  assert.equal((html.match(/<h2>Day by day<\/h2>/g) ?? []).length, 1);
  assert.equal(/Daily report \(/.test(html), false);
  // The withheld cells keep their reason on the V5 row and the column set keeps data quality and coverage.
  const columns = Object.fromEntries(tables[0].columns.map(column => [column.id, column]));
  assert.equal(columns.realized_pnl.value(tables[0].rows[0]), U);
  assert.equal(columns.realized_pnl.title(tables[0].rows[0]), REASON);
  assert.equal(columns.fees.title(tables[0].rows[0]), REASON);
  assert.equal(columns.quality.value(tables[0].rows[0]), REASON);
  assert.equal(typeof columns.coverage.cell, 'function');
});

test('a restore day shows UNAVAILABLE with its reason, and the legacy -80 appears nowhere', () => {
  const { V5Money } = load();
  const html = renderToStaticMarkup(React.createElement(V5Money));
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&quot;|&amp;/g, ' ');
  assert.equal((html.match(/<table/g) ?? []).length, 1, 'one daily table');
  assert.equal((html.match(/<h2>Day by day<\/h2>/g) ?? []).length, 1);
  assert.equal(text.includes(U), true);
  assert.equal(html.includes('restore-aware accounting lineage'), true);
  assert.equal(html.includes('Closed-trade profit</th>'), false, 'the legacy column header is gone');
  for (const forbidden of ['-80', '−80', '80.00']) assert.equal(html.includes(forbidden), false, forbidden);
});
