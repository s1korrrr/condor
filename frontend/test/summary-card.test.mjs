import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { botHoldingsAt, holdingsEntry } from './helpers/holdings.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';

const { load } = frontendModules({
  'react-router-dom': { Link: ({ to, children, ...rest }) => React.createElement('a', { href: to, ...rest }, children) },
});
const card = load('features/bots/summary-card.ts');
const example = () => JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/fleet_summary/summary_full.example.json', import.meta.url), 'utf8'));

// The same cases as the app's TradingCapabilityTests.swift, so one summary reads the same on both.
const REPORT_AT = 1_792_672_000_000;
const ethRestricted = {
  buy: 'restricted', sell: 'can_trade', coverage: 'partial', restrictions_total: 1,
  restrictions: [{ subject: 'ETH-USDC buying', why: 'buy decision could not be stored', pair: 'ETH-USDC', side: 'buy', state: 'restricted',
    reason_code: 'entry_decision_unavailable', since_ms: 1792665443815, detail: 'database is locked', alert: true }],
};
const bot = (trading, extra = {}) => ({ bot: 'ok_rsi', report_at_ms: REPORT_AT, report_stale: false, trading, ...extra });

test('a running bot that cannot buy a pair is named with the app wording and needs attention', () => {
  const trading = card.parseBotTrading(ethRestricted);
  assert.equal(trading.buy, 'restricted');
  assert.equal(trading.sell, 'ok');
  assert.equal(card.tradingLevel(trading), 'restricted');
  assert.equal(card.tradingSummary(trading), 'ETH-USDC buying restricted');
  const view = card.botTradingView(bot(ethRestricted), REPORT_AT + 8_000, REPORT_AT + 5_000);
  assert.deepEqual({ text: view.text, attention: view.attention, level: view.level }, { text: 'ETH-USDC buying restricted', attention: true, level: 'restricted' });
});

test('a policy restriction is shown but does not flag the bot', () => {
  const raw = { buy: 'restricted', sell: 'can_trade', restrictions: [{ subject: 'Buying', why: 'sell-only mode', pair: null, side: 'buy', state: 'restricted', reason_code: 'trade_mode_sell_only', alert: false }] };
  const view = card.botTradingView(bot(raw), REPORT_AT + 1_000, REPORT_AT + 1_000);
  assert.equal(view.text, 'Buying restricted');
  assert.equal(view.attention, false);
});

test('the glance word never claims a side and unknown words are unverified', () => {
  assert.equal(card.tradingSummary(card.parseBotTrading('restricted')), 'Trading restricted');
  assert.equal(card.tradingSummary(card.parseBotTrading('ok')), null);
  const odd = card.parseBotTrading('fine');
  assert.equal(card.tradingLevel(odd), 'unverified');
  assert.equal(card.tradingSummary(odd), 'Trading status unknown');
});

test('malformed or absent trading is no claim at all, never healthy', () => {
  assert.equal(card.parseBotTrading({ buy: 'can_trade', sell: 'can_trade', restrictions: 'none' }), null);
  assert.equal(card.parseBotTrading(null), null);
  assert.equal(card.parseBotTrading(undefined), null);
  assert.equal(card.botTradingView(bot(undefined), REPORT_AT, REPORT_AT), null);
});

test('cached trading expires at the strict owner deadline even with a newer report', () => {
  const ok = bot({ buy: 'can_trade', sell: 'can_trade', observed_ms: REPORT_AT, restrictions: [] });
  assert.equal(card.botTradingView(ok, REPORT_AT + 29_999, REPORT_AT).level, 'ok');
  for (const age of [30_000, 90_000]) {
    assert.equal(card.botTradingView(ok, REPORT_AT + age, REPORT_AT).level, 'unverified');
  }
  const early = { ...ethRestricted, observed_ms: REPORT_AT, expires_at_ms: REPORT_AT + 5_000 };
  const view = card.botTradingView(bot(early), REPORT_AT + 5_000, REPORT_AT);
  assert.equal(view.level, 'unverified');
  assert.equal(view.attention, true);
  assert.match(view.text, /restricted · stale/);
  for (const invalid of [{ expires_at_ms: 'bad' }, { observed_ms: REPORT_AT + 60_000 }]) {
    assert.equal(card.botTradingView(bot({ ...ok.trading, ...invalid }), REPORT_AT, REPORT_AT).level, 'unverified');
  }
});

test('a cached capability expires with the bot report: can-trade turns unverified, an inability stays and says stale', () => {
  const ok = bot({ buy: 'can_trade', sell: 'can_trade', restrictions: [] });
  const fresh = card.botTradingView(ok, REPORT_AT + 10_000, REPORT_AT + 10_000);
  assert.equal(fresh.level, 'ok');
  assert.equal(fresh.text, null);
  const later = card.botTradingView(ok, REPORT_AT + 3_600_000, REPORT_AT + 10_000);
  assert.equal(later.level, 'unverified');
  assert.equal(later.text, 'Trading status unknown');
  const blocked = bot('blocked');
  const current = card.botTradingView(blocked, REPORT_AT + 5_000, REPORT_AT + 5_000);
  assert.deepEqual([current.text, current.attention], ['Trading blocked', true]);
  const aged = card.botTradingView(blocked, REPORT_AT + 301_000, REPORT_AT + 5_000);
  assert.deepEqual([aged.text, aged.attention], ['Trading blocked · stale', true], 'ageing alone is not recovery');
  const flagged = card.botTradingView({ ...ok, report_stale: true }, REPORT_AT + 1_000, REPORT_AT + 1_000);
  assert.equal(flagged.text, 'Trading status unknown', 'a report the server already flags stale is no current claim');
});

test('a held capability is last known, never current, and its own observation age bounds it', () => {
  // Same case as the app's "A held capability is last known" test (TradingCapabilityTests.swift).
  const held = { ...ethRestricted, buy: 'restricted', sell: 'can_trade', held: true, reason: 'SOURCE_UNAVAILABLE', observed_ms: REPORT_AT };
  const view = card.botTradingView(bot(held), REPORT_AT + 8_000, REPORT_AT + 5_000);
  assert.deepEqual({ text: view.text, attention: view.attention, level: view.level },
    { text: 'ETH-USDC buying restricted · last known', attention: true, level: 'unverified' });
  const healthyHeld = card.botTradingView(bot({ buy: 'can_trade', sell: 'can_trade', held: true, observed_ms: REPORT_AT }), REPORT_AT + 8_000, REPORT_AT + 5_000);
  assert.deepEqual({ text: healthyHeld.text, level: healthyHeld.level }, { text: 'Trading status unknown', level: 'unverified' });
  // A current report with an old observation is not a current claim either.
  const old = card.botTradingView(bot({ buy: 'can_trade', sell: 'can_trade', observed_ms: REPORT_AT - 301_000 }), REPORT_AT + 1_000, REPORT_AT + 1_000);
  assert.equal(old.level, 'unverified');
});

test('a bounded restriction list says how many more there are', () => {
  const raw = { buy: 'blocked', sell: 'blocked', restrictions_total: 3, restrictions: [{ subject: 'Trading', why: 'kill switch on', pair: null, side: 'both', state: 'blocked', reason_code: 'manual_kill_switch', alert: true }] };
  const trading = card.parseBotTrading(raw);
  assert.equal(card.tradingLevel(trading), 'blocked');
  assert.equal(card.tradingSummary(trading), 'Trading blocked · +2 more');
});

test('a bot card day change is the summary pnl_day with the app notes, never a client recomputation', () => {
  const summary = example();
  const v1 = summary.bots.find(row => row.bot === 'ok_rsi');
  const day = card.botDayView(v1);
  assert.equal(day.change, '3');
  assert.equal(day.unit, 'USDC');
  assert.equal(day.note, '23h unrecorded', 'uncovered time is named like the app (AgeText.compact)');
  assert.equal(card.botDayView({ ...v1, pnl_day: { ...v1.pnl_day, partial: true, uncovered_ms: 0 } }).note, 'partial');
  assert.equal(card.botDayView({ ...v1, pnl_day: { ...v1.pnl_day, partial: true, stale: true, uncovered_ms: 120_000 } }).note, 'stale · 2m unrecorded');
  assert.equal(card.botDayView({ ...v1, pnl_day: { ...v1.pnl_day, uncovered_ms: undefined } }).note, null, 'an older server without uncovered_ms adds no claim');
  const missing = card.botDayView({ ...v1, pnl_day: null, missing: [{ field: 'pnl_day', reason: 'NEEDS_TWO_SAMPLES' }] });
  assert.deepEqual([missing.change, missing.reason], [null, 'Needs two samples in the window.']);
  const paper = card.botDayView({ ...v1, paper: true, pnl_day: { change: '-1', unit: 'USDC', partial: false, stale: false, uncovered_ms: 0, simulated: true } });
  assert.equal(paper.note, 'paper');
});

test('fill ratio keeps unclassified liquidity on a wrappable line', () => {
  const { FleetStrip } = load('components/bots/FleetStrip.tsx');
  const reads = { bot: 'ok_rsi', server: 'native', controller: { total: null }, view: null, quant: null, health: null,
    cycles: null, execution: { fillRatio: 0.73, makerCount: 0, takerCount: 0, liquidityUnclassifiedCount: 245, funnel: [] } };
  const html = renderToStaticMarkup(React.createElement(FleetStrip, {
    sources: [reads], readsByBot: { 'native:ok_rsi': reads }, now: REPORT_AT,
  }));
  assert.match(html, /73.0%<small class="fs-liquidity">0M\/0T · 245 unclassified<\/small>/);
  const css = fs.readFileSync(new URL('../src/components/bots/fleet-strip.css', import.meta.url), 'utf8');
  assert.match(css, /\.fs-liquidity\s*\{[^}]*white-space: normal/);
});

function renderCard(over = {}, now = REPORT_AT, page, holdings = null) {
  const { FleetStrip } = load('components/bots/FleetStrip.tsx');
  const observedAt = new Date(REPORT_AT).toISOString();
  const reads = { bot: 'ok_rsi', server: 'native', controller: { total: '12' }, health: null, execution: null, cycles: null,
    view: { observedAt, stale: false, pairs: [{ pair: 'ETH-USDC', controllerId: 'eth', uniquePair: true }] },
    status: null, holdings, quant: { observedAt, freshness: 'current', admitted: true, executionMode: 'live', pairs: [], cycleCounts: {} } };
  const owner = { ...bot('can_trade'), status: 'running', paper: false, ...over };
  return renderToStaticMarkup(React.createElement(FleetStrip, {
    sources: [reads], readsByBot: { 'native:ok_rsi': reads }, now, page,
    summary: { cards: { ok_rsi: owner }, generatedAtMs: REPORT_AT },
  }));
}

test('current quant and capability cannot renew cached Running', () => {
  const html = renderCard({ report_at_ms: REPORT_AT, report_stale: false, trading: 'can_trade' });
  assert.match(html, /Running · last known/);
  assert.doesNotMatch(html, /Can trade|>Fresh/);
});

const currentPage = { bots: [{ bot_name: 'ok_rsi', status: 'running', status_received_at: REPORT_AT / 1000, status_stale_after_seconds: 30 }], controllers: [] };

test('a summary lifecycle expires independently of a younger report', () => {
  const lifecycle = { status_current: true, status_at_ms: REPORT_AT - 9000, status_stale_after_seconds: 10 };
  assert.match(renderCard(lifecycle), />Can trade</);
  const expired = renderCard(lifecycle, REPORT_AT + 1000);
  assert.match(expired, /Running · last known · 2026-10-22 12:26:31 UTC/);
  assert.doesNotMatch(expired, /Can trade/);
});

test('ETH-USDC +37 is last known when holdings alone are 120 seconds old', () => {
  const entry = holdingsEntry('ok_rsi', [{ pair: 'ETH-USDC', controller_id: 'eth', unrealized_pnl_quote: '37' }]);
  const chip = age => renderCard({}, REPORT_AT, currentPage, botHoldingsAt(load('lib/fleet-holdings.ts'), entry, REPORT_AT, age)).split('<em').at(-1).split('</em>')[0];
  assert.match(chip(120000), /\+37.*last known/);
  assert.doesNotMatch(chip(1000), /last known/);
});

test('without lifecycle evidence a cached running summary is only last known', () => {
  const html = renderCard({ report_stale: true, report_at_ms: REPORT_AT - 120_000 });
  assert.match(html, /Running · last known · time unknown/);
  assert.doesNotMatch(html, />Running<|can trade/i);
  assert.match(renderCard({ report_at_ms: REPORT_AT - 30_000 }), /Running · last known/);
  for (const report_at_ms of [null, REPORT_AT + 5_001]) {
    const invalid = renderCard({ report_at_ms });
    assert.match(invalid, />Unavailable</);
    assert.doesNotMatch(invalid, />Running<|can trade/i);
  }
});

test('a malformed summary lifecycle cannot break the card or certify trading', () => {
  const html = renderCard({ status: 42 });
  assert.match(html, />Unavailable</);
  assert.doesNotMatch(html, /can trade|>42</i);
});

test('a current runtime cannot certify stale, cached or missing summary capability', () => {
  assert.match(renderCard({}, REPORT_AT, currentPage), />Can trade</);
  assert.match(renderCard(), />LIVE</);
  for (const over of [{ report_stale: true }, { report_at_ms: REPORT_AT - 30_000 }, { trading: undefined },
    { trading: { buy: 'can_trade', sell: 'can_trade', held: true } }]) {
    const html = renderCard(over, REPORT_AT, currentPage);
    assert.doesNotMatch(html, /can trade/i);
    assert.match(html, /Trading capability unverified/);
    assert.doesNotMatch(html, /Hold unconfirmed/);
  }
  const prior = renderCard({ trading: ethRestricted, report_stale: true });
  assert.match(prior, /ETH-USDC buying restricted · stale/);
  assert.match(prior, /data-attention="true"/);
});

test('operator hold needs a valid future deadline and never becomes Can trade on expiry', () => {
  const held = { status: 'held', hold_until_ms: REPORT_AT + 5_000 };
  assert.match(renderCard(held, REPORT_AT + 4_999), />Held</);
  const page = { bots: [{ bot_name: 'ok_rsi', status: 'running' }], controllers: [] };
  for (const deadline of [held.hold_until_ms, undefined, 'bad', Number.MAX_SAFE_INTEGER]) {
    const html = renderCard({ ...held, hold_until_ms: deadline }, REPORT_AT + 5_000, page);
    assert.match(html, />Hold unconfirmed</);
    assert.doesNotMatch(html, /can trade/i);
  }
  assert.doesNotMatch(renderCard({ status: 'running', hold_until_ms: REPORT_AT }), /Hold unconfirmed/);
});

test('a matched pause never promises exits against blocked, restricted or stale selling', () => {
  const page = { bots: [{ ...currentPage.bots[0], controller_count_current: true, performance_received_at: REPORT_AT / 1000,
    performance_stale_after_seconds: 30 }], controllers: [{ bot_name: 'ok_rsi', controller_id: 'eth', trading_pair: 'ETH-USDC', custom_info: { operator: { entry_paused: true } } }] };
  for (const sell of ['blocked', 'restricted']) {
    const html = renderCard({ trading: { buy: 'restricted', sell } }, REPORT_AT, page);
    assert.doesNotMatch(html, /exits stay enabled/i);
    assert.match(html, new RegExp(`Protective exits ${sell}`));
  }
  const trading = { buy: 'restricted', sell: 'ok', observed_ms: REPORT_AT };
  assert.match(renderCard({ trading }, REPORT_AT, page), /Protective exits stay enabled/);
  assert.match(renderCard({ trading, report_stale: true }, REPORT_AT, page), /Protective exits unverified/);
});

test('only a current matched controller puts its pause notice under the name', () => {
  const page = { bots: [{ bot_name: 'ok_rsi', status: 'running', controller_count_current: true,
    status_received_at: REPORT_AT / 1000, performance_received_at: REPORT_AT / 1000,
    status_stale_after_seconds: 30, performance_stale_after_seconds: 30 }], controllers: [{ bot_name: 'ok_rsi',
    controller_id: 'eth', trading_pair: 'ETH-USDC', custom_info: { operator: { entry_paused: true } } }] };
  assert.match(renderCard({}, REPORT_AT, page), /<\/h3><p[^>]*>New buys paused by operator · ETH-USDC[^<]*exits/i);
  assert.doesNotMatch(renderCard({}, REPORT_AT + 30_000, page), /New buys paused/);
  page.controllers[0].controller_id = 'other';
  assert.doesNotMatch(renderCard({}, REPORT_AT, page), /New buys paused/);
});

test('fleet card shows the trading capability pill from the summary', () => {
  const { FleetStrip } = load('components/bots/FleetStrip.tsx');
  const summary = example();
  const v1 = summary.bots.find(row => row.bot === 'ok_rsi');
  const cards = { ok_rsi: { ...v1, report_at_ms: summary.generated_at_ms - 5_000, trading: ethRestricted } };
  const html = renderToStaticMarkup(React.createElement(FleetStrip, {
    sources: [{ bot: 'ok_rsi', server: 'native' }], readsByBot: {}, now: summary.generated_at_ms,
    summary: { cards, generatedAtMs: summary.generated_at_ms },
  }));
  assert.match(html, /ETH-USDC buying restricted/);
  assert.match(html, /data-trading="restricted"/);
  assert.match(html, /buy decision could not be stored/, 'the reason is available on the pill');
});
