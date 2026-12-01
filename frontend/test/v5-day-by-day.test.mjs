// Falco, Nest 20261201T075310Z: the Money page has ONE daily view, "Day by day", and it is the restore-aware report.
// The legacy table showed a realized change across an owner restore (a number); the report withholds it as UNAVAILABLE
// with its data-quality reason. Everything below compares text, counts and captured props, never DOM nodes.
//
// Fixture = the route fixture in tests/test_v5_money.py
// (test_daily_report_withholds_restore_deltas_and_preserves_legacy_route_values): wallet equity 100 -> 110 on both
// payloads (equity change 10), lifetime realized 100 -> 20 across the restore (legacy realized_change -80).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { frontendModules } from './helpers/frontend-module.mjs';

const U = 'UNAVAILABLE';
const REASON = '3/288 slots present; 2/288 with values; 285 missing slots; 1 gap samples; wallet: stale; realized PnL and fees unavailable: owner provides neither restore-aware accounting lineage nor authoritative interval totals';
const day = Date.UTC(2026, 10, 14);
const reportRow = (bot, fields = {}) => ({
  day, date: '2026-11-14', bot, unit: 'USDC', first_at_ms: day, last_at_ms: day + 1435 * 60_000,
  equity_start: '100', equity_end: '110', equity_change: '10', equity_change_pct: '10.000000000000',
  equity_first_observed: '100', equity_first_observed_at_ms: day, equity_last_observed: '110', equity_last_observed_at_ms: day + 1435 * 60_000,
  realized_pnl: U, fees: U, unrealized_pnl_end: '-795.15', buys: U, sells: U, fills: U, cash_end: U, held_value_end: U,
  samples: 3, expected_samples: 288, present_slots: 3, value_slots: 2, missing_slots: 285, gaps: 1, partial: false, data_quality: REASON, ...fields,
});
// The legacy payload for the same record: the same equity change 10, and realized_change -80 across the restore.
const legacy = [{ day, samples: 3, gaps: 1, valid: 2, equity_valid: 2, equity_start: '100', equity_end: '110', equity_change: '10', realized_change: '-80', first_at_ms: day, last_at_ms: day + 1435 * 60_000, equity_first_at_ms: day, equity_last_at_ms: day + 1435 * 60_000 }];
const read = { rows: [], daily: legacy, daily_report: [reportRow('v5'), reportRow('helm', { unit: U, equity_start: U, equity_end: U, equity_change: U, equity_change_pct: U, equity_first_observed: U, equity_first_observed_at_ms: null, equity_last_observed: U, equity_last_observed_at_ms: null, unrealized_pnl_end: U, samples: 0, value_slots: 0, present_slots: 0, missing_slots: 288, gaps: 0, first_at_ms: null, last_at_ms: null, data_quality: 'no samples' })], sampler: false, range: '7d' };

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

test('a restore day: the realized and fee cells read UNAVAILABLE with the reason; equity change 10 is shown', () => {
  const { V5Money } = load();
  const window = new Window();
  try {
    window.document.body.innerHTML = renderToStaticMarkup(React.createElement(V5Money));
    const sections = [...window.document.querySelectorAll('.v5m-section')].filter(item => item.querySelector('h2')?.textContent === 'Day by day');
    assert.equal(sections.length, 1);
    assert.equal(sections[0].querySelectorAll('table').length, 1, 'one daily table');
    const headers = [...sections[0].querySelectorAll('thead th')].map(cell => cell.textContent.trim());
    const column = name => { const index = headers.findIndex(text => text.startsWith(name)); assert.ok(index >= 0, name); return index; };
    assert.equal(headers.some(text => text.startsWith('Closed-trade profit')), false, 'the legacy column header is gone');
    const v5 = [...sections[0].querySelectorAll('tbody tr')].find(tr => tr.textContent.includes('V5')).children;
    assert.equal(v5[column('Equity change')].textContent, '10');
    for (const name of ['Realized PnL', 'Fees']) {
      assert.equal(v5[column(name)].textContent, U, name);
      assert.equal(v5[column(name)].getAttribute('title'), REASON, name);
    }
    // The legacy realized change for this record is the only -80 in the fixture; no cell shows it.
    assert.equal([...v5].some(cell => /[-−]80\b/.test(cell.textContent)), false);
  } finally {
    window.close();
  }
});
