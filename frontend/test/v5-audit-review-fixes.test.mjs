import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { frontendModules } from './helpers/frontend-module.mjs';
import { paperControllerCoins, paperObservationSummary } from '../src/v5/policy.ts';
import { ownerCodeWords, ownerGapWords } from '../src/v5/owner-codes.ts';

const decisions = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/paper-api-final3/native-replay/decisions.json', import.meta.url)));
const now = 1793275200000;

// The money gap sentence moved with the Money tiles: Money (/money) now owns it (was the Overview V5 card line).
function overview(gap) {
  const money = { data: { now_ms: now, daily: [], range: '7d', sampler: true, rows: [{ bot: 'v5', at_ms: now - 60_000, gap }] } };
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-money' ? money : { isPending: true } },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
    '@/features/quant-ops/kit/DataTable': { DataTable: () => null },
    './usePaperClock': { usePaperClock: () => now },
  });
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(load('v5/V5Money.tsx').V5Money)));
}

test('Money keeps an unknown money gap code verbatim, underscores included, and words only published codes (Sol R1)', () => {
  assert.match(overview('wallet: degraded (OTHER_CODE_X)'), /is a gap: wallet: degraded \(OTHER_CODE_X\)/);
  assert.match(overview('HELM_STATUS_MISSING'), /is a gap: HELM_STATUS_MISSING/);
  assert.match(overview('wallet: degraded (missing_fresh_marks:BNB)'), /is a gap: BNB price not fresh at this sample, so equity is unknown/);
});

test('Readiness keeps an unlisted owner reason verbatim, underscores included', () => {
  const reads = ['status', 'wallet', 'positions', 'executors', 'risk'].map(section => ({ schema: 'rsibot.v5-paper.read.v1', section, bot_id: 'paper', execution_mode: 'paper', simulated: true, state: 'available', completeness: 'complete', snapshot_id: 'boot:1', generated_at_ms: now, reason: null, read_at_ms: now, observed_at_ms: now, source_at_ms: now, capabilities: [], source: {}, data: ['positions', 'executors'].includes(section) ? [] : {} }));
  const summary = paperObservationSummary(reads.map(read => read.section === 'wallet' ? { ...read, state: 'degraded', completeness: 'partial', reason: 'some_new_code' } : read), 'paper', now);
  assert.match(summary.reason, /wallet \(some_new_code\)/);
});

test('a partial-accounting code claims nothing about which accounting values are missing (Sol R1 B2)', () => {
  const words = ownerCodeWords('native_accounting_partial').words;
  assert.equal(words, 'The owner did not publish some accounting values at this sample');
  assert.doesNotMatch(words, /realized|unrealized|profit|loss/i);
  assert.equal(ownerGapWords('accounting: degraded (native_accounting_partial)'), words);
});

test('a controller id becomes a coin only for a published BASE-QUOTE pair (Sol R1)', () => {
  const read = controllers => ({ ...decisions, data: { controllers } });
  assert.deepEqual([...paperControllerCoins(read([{ id: 'v5-bnb', pair: 'ETH' }]))], [], 'a bare asset is not a pair');
  for (const pair of ['', 'bnb-usdc', 'BNB-', '-USDC', 'BNB-USDC-X', 'BNB/USDC', 42, null]) assert.equal(paperControllerCoins(read([{ id: 'v5-bnb', pair }])).size, 0, String(pair));
  assert.deepEqual([...paperControllerCoins(read([{ id: 'v5-bnb', pair: 'BNB-USDC' }]))], [['v5-bnb', 'BNB']]);
  assert.equal(paperControllerCoins(read([{ id: 'v5-x', pair: 'BNB-USDC' }, { id: 'v5-x', pair: 'ETH-USDC' }])).size, 0, 'conflicting pairs for one id stay verbatim');
});

test('Trades with a fresh snapshot but a stale heartbeat says not current, not "current" (Sol R1 probe)', () => {
  const status = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/paper-api-final3/native-replay/status.json', import.meta.url)));
  const { load } = frontendModules();
  const { TradesContent } = load('v5/V5Trades.tsx');
  const label = (heartbeat, readFailed = false) => renderToStaticMarkup(React.createElement(TradesContent, { reads: [status], now: status.generated_at_ms + 10_000, heartbeat, readFailed })).match(/<p role="status">(Last coherent[^<]+)<\/p>/)?.[1];
  assert.match(label('Stale'), /^Last coherent owner snapshot · 10s old · owner heartbeat not current; not current · Owner heartbeat is not current\. Values below are dimmed\.$/);
  assert.match(label('Fresh', true), /10s old · refresh failed; not current · Refresh failed\./);
  assert.doesNotMatch(label('Stale'), /old · current/);
});

test('Bots keeps an unknown owner gap code verbatim, as Overview and Readiness do (Sol R2)', () => {
  const overrides = Object.fromEntries(['@/components/bots/AggregatedPnlChart', '@/components/bots/ControllerBrowser', '@/components/bots/DeployBotDialog', '@/components/bots/PnlSparkline', '@/hooks/useWebSocket', '@/hooks/useRates'].map(name => [name, {}]));
  const { paperMoneyTiles } = frontendModules(overrides).load('pages/tabs/ActiveBotsTab.tsx');
  const money = { range: '7d', now_ms: now, rows: [{ bot: 'v5', at_ms: now, gap: 'wallet: degraded (OTHER_CODE_X)' }], daily: [] };
  const note = paperMoneyTiles({ complete: true, now, money }).find(tile => tile.label === 'Today').note;
  assert.match(note, /OTHER_CODE_X/);
  assert.doesNotMatch(note, /other code x/);
});
