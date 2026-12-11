import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';

test('cohort and candle-store coverage retain source fractions', () => {
  const { CohortCoverageNotice } = frontendModules({}, { 'v5/V5Pages.tsx': ['CohortCoverageNotice'] }).load('v5/V5Pages.tsx');
  const evidence = { features: { 'spot.asset_coverage_fraction': { status: 'QUALIFIED', value: 0.123456789, unit: 'fraction_0_1' } } };
  const html = renderToStaticMarkup(React.createElement(CohortCoverageNotice, { evidence }));
  assert.match(html, /title="0\.123456789">12\.3%<\/small>/);
  const { columns } = frontendModules({ '@/components/charts/RecordedCandleChart': {} }, { 'v5/V5CandleStore.tsx': ['columns'] }).load('v5/V5CandleStore.tsx');
  const cell = columns.find(column => column.id === 'coverage_1h').cell({ coverage_1h: 0.123456789 });
  assert.equal(renderToStaticMarkup(cell), '<span title="0.123456789">12.35</span>');
  assert.equal(columns.find(column => column.id === 'coverage_1h').value({ coverage_1h: 0.123456789 }), 12.35);
});

test('daily coverage uses an exact slot fraction and names its inputs', () => {
  const { reportColumns } = frontendModules({}, { 'v5/V5Money.tsx': ['reportColumns'] }).load('v5/V5Money.tsx');
  const column = reportColumns.find(entry => entry.id === 'coverage');
  assert.equal(renderToStaticMarkup(column.cell({ value_slots: 1, expected_samples: 288 })), '<span title="1 / 288 slots; exact percentage ≈ 0.3472 % (rounded)">0%</span>');
  assert.equal(renderToStaticMarkup(column.cell({ value_slots: 1, expected_samples: 0 })), '—');
});

test('current-day coverage counts only the slots that have started and says so far (live 2026-12-11: 135 of 164, not 135 of 288)', () => {
  const { reportColumns } = frontendModules({}, { 'v5/V5Money.tsx': ['reportColumns'] }).load('v5/V5Money.tsx');
  const column = reportColumns.find(entry => entry.id === 'coverage');
  const today = { value_slots: 135, expected_samples: 288, elapsed_slots: 164, in_progress: true };
  const html = renderToStaticMarkup(column.cell(today));
  assert.match(html, />82% so far</);
  assert.match(html, /title="135 \/ 164 slots so far \(the day is not over: 288 slots in a full day\)/);
  assert.doesNotMatch(html, /47%/);
  assert.ok(Math.abs(column.value(today) - 135 / 164) < 1e-12);
  // A finished day and an older payload without the new fields keep the whole-day measure.
  assert.match(renderToStaticMarkup(column.cell({ value_slots: 144, expected_samples: 288, elapsed_slots: 288, in_progress: false })), />50%</);
  assert.match(renderToStaticMarkup(column.cell({ value_slots: 135, expected_samples: 288 })), />47%</);
});

test('daily equity change tone follows the exact text the cell shows', () => {
  const { reportColumns } = frontendModules({}, { 'v5/V5Money.tsx': ['reportColumns'] }).load('v5/V5Money.tsx');
  const column = reportColumns.find(entry => entry.id === 'equity_change');
  assert.equal(column.value({ equity_change: '-0.004' }), '-0.004');
  assert.equal(column.className({ equity_change: '-0.004' }), 'is-down');
  assert.equal(column.className({ equity_change: '0.004' }), 'is-up');
  assert.equal(column.className({ equity_change: '0' }), undefined);
  assert.equal(column.className({ equity_change: 'UNAVAILABLE' }), undefined);
});

test('derived cohort coverage names the exact count ratio', () => {
  const { CohortCoverageNotice } = frontendModules({}, { 'v5/V5Pages.tsx': ['CohortCoverageNotice'] }).load('v5/V5Pages.tsx');
  const features = {
    'spot.assets_expected': { status: 'QUALIFIED', value: 3 },
    'derivatives.matched_assets': { status: 'QUALIFIED', value: 1 },
  };
  const html = renderToStaticMarkup(React.createElement(CohortCoverageNotice, { evidence: { features } }));
  assert.match(html, /title="1 \/ 3; exact percentage ≈ 33\.3333 % \(rounded\)">33\.3%<\/small>/);
});
