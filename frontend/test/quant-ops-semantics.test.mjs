import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { frontendModules } from './helpers/frontend-module.mjs';

const { load } = frontendModules({
  './kit/charts': { BarsChart: () => null, DonutChart: () => null, SparkChart: () => null, TimeSeriesChart: () => null },
  './kit/series': { CHART: {} },
  './kit/grid': { TileGrid: ({ children }) => children },
});
const { Heatmap, LifecycleCounts, StateGlyph } = load('features/quant-ops/primitives.tsx');
const { document } = new Window();

function chip(state) {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(React.createElement(StateGlyph, { state }));
  return container.firstElementChild;
}

test('each panel kind prints its word and a distinct inline shape without a tooltip', () => {
  const labels = { fresh: 'Fresh', stale: 'Stale', incomplete: 'Partial', collecting: 'Sampling',
    unavailable: 'Unavailable', unauthorized: 'Unauthorized', error: 'Error', loading: 'Loading', unsupported: 'Unsupported' };
  const shapes = new Set();
  for (const [kind, label] of Object.entries(labels)) {
    const element = chip({ kind, reason: 'Source detail' });
    assert.equal(element.textContent, `${label} · Source detail`);
    assert.equal(element.hasAttribute('title'), false);
    const shape = element.querySelector('svg[aria-hidden="true"]');
    assert.ok(shape?.dataset.shape && shape.childElementCount, kind);
    shapes.add(shape.dataset.shape);
  }
  assert.equal(shapes.size, Object.keys(labels).length);
});

test('age changes units at one minute, one hour and one day', () => {
  const { formatAge } = load('features/quant-ops/format-age.ts');
  for (const [seconds, text] of [[4, '4 s'], [59, '59 s'], [60, '1 min'], [720, '12 min'], [3540, '59 min'],
    [3600, '1.0 h'], [11520, '3.2 h'], [86040, '23.9 h'], [86400, '1.0 d'], [596160, '6.9 d']]) {
    assert.equal(formatAge(seconds * 1000), text);
  }
});

for (const observedAt of ['2026-12-12T11:48:00Z', '2026-12-12T12:48:00+01:00']) {
  test(`stale age and UTC description agree for ${observedAt}`, context => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T12:00:00Z') });
    const element = chip({ kind: 'stale', observedAt, reason: 'Heartbeat missing' });
    assert.equal(element.textContent, 'Stale · 12 min');
    assert.equal(element.getAttribute('aria-label'), 'Stale · 12 min · observed 2026-12-12 11:48:00 UTC · Heartbeat missing');
  });
}

test('sampling shows coverage; long reasons shorten only on screen; bad dates never imply zero age', () => {
  assert.equal(chip({ kind: 'collecting', sample: { have: 0, need: 30 }, reason: 'Waiting' }).textContent, 'Sampling · 0/30');
  const reason = 'Owner report is missing for the selected controller and the selected time range.';
  const element = chip({ kind: 'unavailable', reason });
  assert.match(element.textContent, /^Unavailable · Owner report.*…$/);
  assert.equal(element.getAttribute('aria-label'), `Unavailable · ${reason}`);
  const invalid = chip({ kind: 'stale', observedAt: 'invalid', reason: 'Missing time' });
  assert.equal(invalid.textContent, 'Stale · Missing time');
  assert.doesNotMatch(invalid.getAttribute('aria-label'), /UTC/);
});

test('shared heatmap and lifecycle counts expose their actual meaning without cohort percentages', () => {
  const heat = renderToStaticMarkup(React.createElement(Heatmap, { metricLabel: 'Owned exposure', unitLabel: 'marked quote value', rows: ['V2'], columns: ['BTC'], cells: [{ row: 'V2', column: 'BTC', value: 12 }] }));
  assert.match(heat, /Owned exposure by symbol heatmap/);
  assert.match(heat, /Owned exposure by symbol, marked quote value/);
  const counts = renderToStaticMarkup(React.createElement(LifecycleCounts, { stages: [{ stage: 'decisions', count: 42 }, { stage: 'orders', count: 63 }] }));
  assert.match(counts, /Independent lifecycle event counts/);
  assert.match(counts, /42/);
  assert.match(counts, /63/);
  assert.doesNotMatch(counts, /150\.0%|funnel/i);
});
