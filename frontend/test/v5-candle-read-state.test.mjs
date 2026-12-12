import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frontendModules } from './helpers/frontend-module.mjs';

test('selected candle query distinguishes pending, failed, unlisted, incomplete and stale', () => {
  const { paperCandleState } = frontendModules().load('v5/paper-candles.ts');
  const pair = 'BTC-USDC';
  const symbols = { data: { rows: [{ pair, lane: 'okx__spot' }] } };
  const state = (query, catalog = symbols) => paperCandleState(pair, catalog, query, 600000);
  assert.match(state({ isPending: true }).reason, /Reading candles/);
  assert.match(state({ isPending: true }, { data: { rows: [] } }).reason, /not listed/);
  assert.match(state({ isError: true, error: new Error('incomplete_snapshot') }).reason, /incomplete snapshot/i);
  assert.match(state({ isError: true, error: new Error('backend/path?internal') }).reason, /failed/);
  assert.doesNotMatch(state({ isError: true, error: new Error('backend/path?internal') }).reason, /internal/);
  assert.match(state({ data: { pair, buckets: [] } }).reason, /incomplete/i);
  const data = { pair, buckets: [[60, 1, 1, 1, 1, 1, 1]] };
  assert.match(state({ data }).reason, /stale/i);
  assert.equal(state({ data }).view, data);
  assert.equal(state({ data, isError: true }).view, undefined);
  assert.equal(state({ data: { pair, buckets: [[540, 1, 1, 1, 1, 1, 1]] } }).reason, '');
});
