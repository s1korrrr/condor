import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';
import { coinStats, marketDetailTitles } from '../src/v5/market-model.mjs';

import { MemoryRouter } from 'react-router-dom';
import { Window } from 'happy-dom';

test('venue and hourly heat cells expose the same evidence to focus and tap as hover', () => {
  const window = new Window();
  const table = [{ venue: 'binance', pair: 'BTC-USDT', n: 37, mean_bps: 2.123456789123, p95_abs_bps: 4.567891234567 }];
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[1] === 'cross' ? { data: [{ coin: 'BTC', table }] } : { isPending: true } },
    '@/components/charts/RecordedCandleChart': {},
    '@/features/quant-ops/kit/charts': { SparkChart: () => null, TimeSeriesChart: () => null },
  }, { 'v5/V5Market.tsx': ['HourStrip'] });
  const { V5Market, HourStrip } = load('v5/V5Market.tsx');
  try {
    window.document.body.innerHTML = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(V5Market)));
    const button = window.document.querySelector('.v5m-heat td button');
    assert.ok(button);
    assert.equal(button.firstChild.textContent, '+2.1');
    assert.match(button.getAttribute('aria-label'), /mean \+2\.1 bp over 37 minutes.*p95.*4\.6 bp/);
    assert.equal(button.querySelector('span').textContent, button.getAttribute('aria-label'));
    const buckets = Array.from({ length: 61 }, (_, index) => [3540 + index * 60, 10, 11, 9, index === 60 ? 10.987654321987 : 10.123456789123, 1, 1]);
    window.document.body.innerHTML = renderToStaticMarkup(React.createElement(HourStrip, { reads: { BTC: { spot: { buckets, start: 3600, end: 7140 } } } }));
    const hour = window.document.querySelector('.v5m-hour button');
    assert.equal(hour.firstChild.textContent, '+8.54%');
    assert.match(hour.getAttribute('aria-label'), /BTC.*UTC.*\+8\.54%.*first close 10\.12; last close 10\.99$/);
    assert.equal(hour.querySelector('span').textContent, hour.getAttribute('aria-label'));
  } finally { window.close(); }
});

test('venue gap statistics use rounded text and retain the exact owner number', () => {
  const { columns } = frontendModules({ '@/components/charts/RecordedCandleChart': {} }, { 'v5/V5MarketDetail.tsx': ['columns'] }).load('v5/V5MarketDetail.tsx');
  const row = { mean_bps: -0.004, mean_abs_bps: 0.004, p95_abs_bps: 1.23456, max_abs_bps: 2.34567 };
  for (const [id, exact, shown] of [['mean', '-0.004', '0.00'], ['abs', '0.004', '0.00'], ['p95', '1.23456', '1.23'], ['max', '2.34567', '2.35']]) {
    const cell = columns.find(column => column.id === id).cell(row);
    assert.equal(renderToStaticMarkup(cell), `<span title="${exact}">${shown}</span>`);
  }
});

test('market detail titles name received inputs and explicitly mark rounded results', () => {
  const spot = { buckets: [[0, 10, 11, 9, 10, 2, 1], [60, 10, 12, 8, 9.9996, 3, 1]] };
  const perpetual = { buckets: [[0, 10, 11, 9, 10.1, 1, 1], [60, 10, 12, 8, 10, 1, 1]] };
  const stats = coinStats(spot, perpetual);
  const titles = marketDetailTitles(spot, perpetual, stats);
  assert.equal(titles.returnWindowPct, 'result ≈ −0.004 (rounded); close 9.9996 / first close 10');
  assert.equal(titles.rangePct, 'result 50; high 12 / low 8');
  assert.equal(titles.volumeQuote, 'result ≈ 49.9988 (rounded); [close, volume] [[10,2],[9.9996,3]]');
  assert.match(titles.premium, /\[spot close, perpetual close\] \[\[10,10\.1\],\[9\.9996,10\]\]/);
});

test('market detail displays rounded figures with their input titles', () => {
  const { V5MarketDetail } = frontendModules({
    '@/components/charts/RecordedCandleChart': { RecordedCandleChart: () => null },
    '@tanstack/react-query': { useQuery: () => ({ isPending: false, isError: false, data: [] }) },
  }).load('v5/V5MarketDetail.tsx');
  const spot = { buckets: [[0, 10, 11, 9, 10, 2, 1], [60, 10, 12, 8, 9.9996, 3, 1]] };
  const html = renderToStaticMarkup(React.createElement(V5MarketDetail, { coin: 'BTC', color: 'blue', onClose: () => {}, tileRead: { spot, perpetual: null, perpetualError: null } }));
  assert.match(html, /<strong title="result [^"]+; close 9\.9996 \/ first close 10">0\.00%<\/strong>/);
  assert.match(html, /<strong title="result 50; high 12 \/ low 8">50\.00%<\/strong>/);
});
