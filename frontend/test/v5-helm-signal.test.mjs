import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as helm from '../src/v5/helm-model.mjs';

test('only an explicit rebound policy describes a crossover', () => {
  for (const policy of [undefined, 'unknown', 'breakout', 'rsi_turn']) {
    const shown = row(signal({ policy, rsi: '20', turn: true, score: 2, minimum_score: 3, breakout: true, trend_up: false, require_uptrend: true }));
    assert.doesNotMatch(shown.rule + shown.rsi, /crosses|a buy needs|the line/);
    if (policy === 'breakout') assert.match(shown.rule, /Breakout.*uptrend required.*trend up: no/i);
    else if (policy === 'rsi_turn') assert.match(shown.rule, /RSI turn.*score 2.*minimum 3/);
    else assert.match(shown.rule, /unknown/i);
  }
});

const nowS = 1793929900;
const signal = (extra = {}) => ({
  policy: 'rsi_rebound', at: nowS - 10, candle_open: nowS - 60, close: '643.1',
  rsi: '41.2', previous_rsi: '28.8', rsi_length: 17, oversold: '29',
  atr_fraction: '0.001', atr_length: 14, min_atr_fraction: '.0002', max_atr_fraction: '.01',
  decision: { enter: true, reason: 'rsi_rebound' }, ...extra,
});
const coin = (published = signal(), extra = {}) => ({
  pair: 'BNB-USDC', signal: published, status: 'portfolio_grant_required', candidate_hold: 'no_rebound',
  bag: { held_amount: '0', breakeven_price: '0' }, ...extra,
});
const row = (published = signal(), options = {}, extra = {}) => helm.helmCoinRow(coin(published, extra), { fresh: true, nowS, ...options });

test('published signal uses owner parameters, exact distance, decision and its own UTC evaluation clock', () => {
  const shown = row();
  assert.equal(shown.rule, 'RSI rebound: RSI(17) crosses up through 29');
  assert.equal(shown.rsi, 'RSI 41.2, 12.2 points above the line');
  assert.equal(shown.atr, 'ATR(14)/close 0.001, inside the 0.0002–0.01 band');
  assert.equal(shown.decision, 'Entry signal: yes · Helm: rsi rebound');
  assert.equal(shown.sample, '6 Nov 01:51 UTC · 10 s ago');
  assert.equal(shown.held, '0 BNB');
  assert.equal(shown.breakeven, '—');
  assert.equal(shown.bagNote, 'No bag');
  assert.equal(row(signal({ rsi_length: 21, oversold: '30.500' })).rule, 'RSI rebound: RSI(21) crosses up through 30.5');
});

test('unpublished signal has no invented parameters or decision and still shows a published bag', () => {
  const shown = row(null, {}, { bag: { held_amount: '0.123456789012345678901234567890', breakeven_price: '640.000000000000000000000000000001' } });
  assert.equal(shown.signalPublished, false);
  for (const cell of ['rule', 'rsi', 'atr', 'decision', 'sample']) assert.equal(shown[cell], '—', cell);
  assert.equal(shown.held, '≈ 0.123457 BNB');
  assert.equal(shown.breakeven, '≈ 640.00');
  assert.equal(shown.heldTitle, '0.123456789012345678901234567890');
  assert.equal(shown.breakevenTitle, '640.000000000000000000000000000001');
});

test('a stale Helm read withholds signal numbers and holdings but keeps the signal time and age', () => {
  const shown = row(signal(), { fresh: false }, { bag: { held_amount: '2', breakeven_price: '640' } });
  assert.equal(shown.rule, 'Rule unavailable · Helm status is stale');
  assert.equal(shown.rsi, '— · Helm status is stale');
  assert.equal(shown.atr, '— · Helm status is stale');
  assert.equal(shown.decision, '— · Helm status is stale');
  assert.equal(shown.sample, '6 Nov 01:51 UTC · 10 s ago · stale');
  assert.equal(shown.held, '—');
  assert.equal(shown.breakeven, '—');
  assert.equal(shown.bagNote, 'Helm status is stale');
  assert.doesNotMatch(shown.owner, /portfolio grant|no rebound/);
});

test('old, missing and future evaluation clocks cannot make a fresh status contain a current signal', () => {
  assert.equal(row(signal({ at: nowS - 31 })).rsi, '— · Signal is stale');
  assert.match(row(signal({ at: nowS - 31 })).sample, /31 s ago · stale/);
  assert.equal(row(signal({ at: null })).rsi, '— · Signal time not published');
  assert.equal(row(signal({ at: nowS + 1 })).rsi, '— · Signal time is in the future');
  assert.doesNotMatch(row(signal({ at: nowS + 1 })).sample, /0 s ago/);
  assert.match(row(signal({ at: nowS - 30 })).rsi, /^RSI 41.2/);
});

for (const reason of ['rsi_rebound', 'no_rebound', 'low_volatility', 'high_volatility', 'atr_unavailable', 'no_turn', 'score_below_minimum', 'no_breakout', 'future_owner_reason']) {
  test(`decision reason stays the engine's words: ${reason}`, () => {
    assert.equal(row(signal({ decision: { enter: false, reason } })).decision, `Entry signal: no · Helm: ${reason.replaceAll('_', ' ')}`);
  });
}

test('missing decision fields do not become a negative decision', () => {
  assert.equal(row(signal({ decision: null })).decision, '— · Entry decision not published');
  assert.equal(row(signal({ decision: { enter: null, reason: 'no_rebound' } })).decision, '— · Entry decision not published');
  assert.equal(row(signal({ decision: { enter: true, reason: null } })).decision, '— · Entry decision not published');
});

for (const [value, place] of [['.0001', 'below'], ['.0002', 'inside'], ['.001', 'inside'], ['.01', 'inside'], ['.02', 'above']]) {
  test(`ATR ${value} is ${place} the published band, including boundaries`, () => {
    assert.equal(row(signal({ atr_fraction: value })).atr, `ATR(14)/close 0${value}, ${place} the 0.0002–0.01 band`);
  });
}

test('missing ATR, missing band and invalid band stay unknown without inferred volatility', () => {
  assert.equal(row(signal({ atr_fraction: null })).atr, '— · ATR not published by Helm');
  assert.equal(row(signal({ min_atr_fraction: null })).atr, '— · ATR band not published by Helm');
  assert.equal(row(signal({ max_atr_fraction: null })).atr, '— · ATR band not published by Helm');
  assert.equal(row(signal({ atr_length: null })).atr, '— · ATR length not published by Helm');
  assert.equal(row(signal({ min_atr_fraction: '.02' })).atr, '— · ATR band is invalid');
});

test('RSI below or on the line needs a rise, never a back-solved price or inferred buy', () => {
  assert.equal(row(signal({ rsi: '28.5' })).rsi, 'RSI 28.5, 0.5 points below the line: a buy needs RSI to rise above 29');
  assert.equal(row(signal({ rsi: '29.000' })).rsi, 'RSI 29, on the line: a buy needs RSI to rise above 29');
  assert.equal(row(signal({ rsi: null })).rsi, '— · RSI or line not published by Helm');
  assert.equal(row(signal({ oversold: null })).rsi, '— · RSI or line not published by Helm');
  assert.equal(row(signal({ rsi_length: null })).rule, 'Rule not published by Helm');
});

test('RSI distances and ATR comparisons retain all thirty decimal places without floating point', () => {
  assert.equal(row(signal({ rsi: '29.000000000000000000000000000001' })).rsi, 'RSI 29, 0 points above the line');
  assert.equal(row(signal({ rsi: '28.999999999999999999999999999999' })).rsi, 'RSI 29, 0 points below the line: a buy needs RSI to rise above 29');
  assert.match(row(signal({ atr_fraction: '0.010000000000000000000000000001' })).atr, /above the/);
  assert.match(row(signal({ atr_fraction: '0.000199999999999999999999999999' })).atr, /below the/);
});

test('signal ages use shared whole units and holdings carry the base asset', () => {
  assert.equal(row(signal({ at: nowS - 180 })).sample, '6 Nov 01:48 UTC · 3 min ago · stale');
  const shown = row(signal(), {}, { pair: 'BTC-USDC', bag: { held_amount: '0.000000000000000000000000000001', breakeven_price: '123456.78' } });
  assert.equal(shown.held, '< 0.00000001 BTC');
  assert.equal(shown.heldTitle, '0.000000000000000000000000000001');
  assert.equal(shown.breakeven, '≈ 123,457');
});

for (const [pair, bag, held, breakeven] of [
  ['BTC-USDC', { held_amount: '0.000000009', breakeven_price: '98765.4321' }, '< 0.00000001 BTC', '≈ 98,765'],
  ['ETH-USDC', { held_amount: '0.0000003', breakeven_price: '3210.98' }, '0.0000003 ETH', '≈ 3,211'],
]) {
  test(`Helm shows ${pair} dust and breakeven without a signal`, () => {
    const shown = row(null, {}, { pair, bag });
    assert.equal(shown.held, held);
    assert.equal(shown.breakeven, breakeven);
    assert.equal(shown.bagNote, '');
  });
}

test('a tiny positive breakeven keeps significant digits', () => {
  const shown = row(null, {}, { pair: 'SHIB-USDC', bag: { held_amount: '1000', breakeven_price: '0.00004' } });
  assert.equal(shown.held, '1,000 SHIB');
  assert.equal(shown.breakeven, '0.00004');
});

test('rounding up BTC dust is explicit and retains the exact amount', () => {
  const shown = row(null, {}, { pair: 'BTC-USDC', bag: { held_amount: '0.000000015', breakeven_price: '100' } });
  assert.equal(shown.held, '≈ 0.00000002 BTC');
  assert.equal(shown.heldTitle, '0.000000015');
  assert.equal(shown.breakeven, '100.00');
});

test('a sub-display breakeven uses a positive bound with the exact value', () => {
  const shown = row(null, {}, { pair: 'SHIB-USDC', bag: { held_amount: '1000', breakeven_price: '0.000000000000000000000000000001' } });
  assert.equal(shown.breakeven, '< 0.00000001');
  assert.equal(shown.breakevenTitle, '0.000000000000000000000000000001');
});

test('a withheld pair stays unavailable and a published empty pair shows zero', () => {
  const withheld = row(null, {}, { bag: { held_amount: null, breakeven_price: null } });
  assert.equal(withheld.held, '—');
  assert.equal(withheld.breakeven, '—');
  assert.equal(withheld.bagNote, 'Bag values unavailable');
  const empty = row(null, {}, { bag: { held_amount: '0.0000000000', breakeven_price: '0.0000000000' } });
  assert.equal(empty.held, '0 BNB');
  assert.equal(empty.breakeven, '—');
  assert.equal(empty.bagNote, 'No bag');
});

test('missing bags and incomplete breakevens have a reason, zero bags have no invented price', () => {
  assert.equal(row(signal(), {}, { bag: null }).bagNote, 'Bag not published by Helm');
  assert.equal(row(signal(), {}, { bag: { held_amount: null, breakeven_price: '640' } }).breakeven, '—');
  const incomplete = row(signal(), {}, { bag: { held_amount: '2', breakeven_price: null } });
  assert.equal(incomplete.bagNote, 'Breakeven unavailable');
  assert.equal(incomplete.held, '—');
  assert.equal(row(signal(), {}, { bag: { held_amount: '0.000', breakeven_price: '640' } }).breakeven, '—');
  assert.equal(row(signal(), {}, { bag: { held_amount: '-0.000', breakeven_price: '640' } }).breakeven, '—');
});

test('a published empty bag list stays distinct from a missing bag', () => {
  const shown = row(null, {}, { bag: [] });
  assert.equal(shown.bagNote, 'Helm published no bags');
  assert.equal(shown.held, '—');
  assert.equal(shown.breakeven, '—');
});

test('the note points to the state and hold reason only when the rows show both values', () => {
  assert.match(helm.helmCoinsNote([row(null)], 0), /state and hold reason below/i);
  for (const missing of [
    row(null, { fresh: false }),
    row(null, {}, { status: null }),
    row(null, {}, { candidate_hold: null }),
  ]) {
    assert.doesNotMatch(helm.helmCoinsNote([missing], 0), /hold reason below/i);
  }
});

test('missing signals have one table note that accounts for withheld values', () => {
  assert.equal(helm.helmCoinsNote([row(signal())]), null);
  assert.equal(helm.helmCoinsNote([]), null);
  for (const rows of [[row(null)], [row(signal()), row(null)]]) {
    assert.doesNotMatch(helm.helmCoinsNote(rows, 0), /invalid/);
    const note = helm.helmCoinsNote(rows, 1);
    assert.match(note, /or Condor withheld them as invalid/);
    assert.doesNotMatch(note, /does not publish/);
  }
});

test('a coin whose signal is published still shows every published value beside an unpublished coin', () => {
  const [published, missing] = [signal(), null].map(value => helm.helmCoinRow(coin(value), { fresh: true, nowS }));
  assert.equal(published.signalPublished, true);
  assert.equal(published.rule, 'RSI rebound: RSI(17) crosses up through 29');
  assert.equal(published.rsi, 'RSI 41.2, 12.2 points above the line');
  assert.equal(missing.rule, '—');
  assert.equal(JSON.stringify(missing).match(/not published/g), null);
});
