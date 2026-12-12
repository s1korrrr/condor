import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { frontendModules } from './helpers/frontend-module.mjs';

function render({ state = 'FRESH', age_s = 0, signal = null, rejections = { count: 0, recent: [] }, extra = {} } = {}) {
  const status = {
    generated_at: 1793929900, age_s, reasons: [], gates: [{ gate: 'ready', note: '' }], ready: true, withheld: 0,
    recipe_version: 'helm_v5_dca_trailing_bag_v1', control_rejections: rejections,
    symbols: [{ pair: 'BNB-USDC', signal, bag: { held_amount: '0', breakeven_price: '0' } }], ...extra,
  };
  const observedAt = status.generated_at + age_s;
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: () => ({ data: { state, status, bot: 'helm_v5_paper', observed_at: observedAt }, dataUpdatedAt: observedAt * 1000, refetch() {} }) },
    './usePaperClock': { usePaperClock: () => observedAt * 1000 },
  });
  return renderToStaticMarkup(React.createElement(load('v5/V5Helm').V5Helm));
}

function assertBothLayouts(html, expected) {
  const window = new Window();
  try {
    window.document.body.innerHTML = html;
    for (const selector of ['.v5m-helm-table table', '.v5m-helm-mobile']) {
      const layout = window.document.querySelector(selector);
      assert.equal(layout.innerHTML.match(expected)?.length, 1, selector);
    }
  } finally { window.close(); }
}

test('Helm daily loss keeps its owner title off the phone helper and formats every width', () => {
  const exact = '13.71580913935440000000000000';
  const html = render({ extra: {
    risk: { daily_loss_use: exact, risk_reference_quote: '200000.123456789', unit: 'USDC' },
    mandate: { state: 'active', mandate_id: 'helm-test', revocation_id: 'shared-revocation' },
  } });
  for (const width of [1280,430,390]) {
    const window = new Window({width});
    try {
      window.document.body.innerHTML = html;
      const tiles = [...window.document.querySelectorAll('.v5m-stat')];
      const tile = tiles.find(item => item.firstElementChild.textContent === 'Daily loss used');
      assert.equal(tile.querySelector('strong').textContent, '13.72');
      assert.equal(tile.hasAttribute('title'), false, `${width}px: phone CSS must not publish an exact amount as helper text`);
      // 13 decimal places after trailing zeros: the title uses the shared owner-title rule (format.mjs ownerTitle).
      assert.equal(tile.querySelector('strong .owner-value').title, '≈ 13.715809139354 (rounded)');
      assert.equal(tile.querySelector('small').textContent, 'of the 200,000.12 USDC risk reference');
      assert.equal(tile.querySelector('small span').title, '200000.123456789');
      assert.equal(tiles.find(item => item.firstElementChild.textContent === 'Mandate').title, 'Revocation id shared-revocation (shared by the mandate and its authorization)');
    } finally { window.close(); }
  }
});

test('filterable and resizable coins and phone cards keep separate owner amounts and quote units', () => {
  const extra = { symbols: [{ pair: 'BTC-USDC', bag: { held_amount: '0', breakeven_price: '0' }, active_amounts: ['0.002155030123456789', '0.000702488', '0.000000000123'] },
    { pair: 'ETH-USDC', bag: { held_amount: '0.0006983', breakeven_price: '1432.38' }, active_amounts: [null] }] };
  const window = new Window();
  try {
    window.document.body.innerHTML = render({ extra });
    const table = window.document.querySelector('.v5m-helm-table');
    assert.ok(table.querySelector('[role="separator"]'));
    assert.ok(table.querySelector('input, button[aria-label*="ilter"]'));
    for (const scope of [table, window.document.querySelector('.v5m-helm-mobile')]) {
      assert.match(scope.textContent, /Recovery bag/);
      assert.match(scope.textContent, /No bag/);
      assert.match(scope.textContent, /0\.002155 BTC · 0\.000702 BTC · < 0\.00000001 BTC/);
      assert.match(scope.textContent, /Amount unknown/);
      assert.doesNotMatch(scope.textContent, /0.002857518|Nothing held/);
      assert.match(scope.textContent, /1,432 USDC/);
    }
    assert.doesNotMatch(render({ extra, age_s: 31 }), /0\.002155/);
  } finally { window.close(); }
});

test('unpublished signals have no default recipe numbers and render table and narrow-screen cards', () => {
  const html = render();
  assert.equal(html.match(/not published by Helm|Signal time not published/g), null, 'no per-row repeats of "not published"');
  assert.equal(html.match(/No signal values are shown\. Helm did not publish them\./g)?.length, 1);
  assert.doesNotMatch(html, /RSI\(17\)|through 29|by default|Current RSI values are not published/);
  assert.match(html, /class="v5m-card v5m-helm-table"/);
  assert.match(html, /class="v5m-helm-mobile"/);
  assert.match(html, /<article class="v5m-card v5m-helm-coin"><h3>BNB-USDC<\/h3>/);
  assert.match(html, /Recovery bag/);
  assert.match(html, /Breakeven/);
});

test('a withheld value leaves the cause of a null signal uncertain, and stale rows hide the owner detail', () => {
  const extra = { withheld: 1, symbols: [{ pair: 'BNB-USDC', signal: null, status: 'ready', candidate_hold: 'low_volatility' }] };
  const fresh = render({ extra });
  assert.match(fresh, /Helm did not publish them, or Condor withheld them as invalid\./);
  assert.doesNotMatch(fresh, /does not publish/);
  assert.match(fresh, /state and hold reason below come from Helm/);
  assert.match(fresh, /State: ready · entry hold: low volatility/);
  for (const stale of [render({ state: 'STALE', extra }), render({ age_s: 31, extra })]) {
    assert.match(stale, /No signal values are shown\./);
    assert.doesNotMatch(stale, /hold reason below|entry hold: low volatility/);
  }
});

test('zero refused commands hides the section, unknown and nonzero counts do not', () => {
  assert.doesNotMatch(render(), /Refused control commands|None recorded/);
  assert.doesNotMatch(render({ rejections: { count: '0.000', recent: [] } }), /Refused control commands/);
  assert.match(render({ rejections: null }), /Refused control commands/);
  assert.match(render({ rejections: { count: null, recent: [] } }), /count not published/);
  assert.match(render({ rejections: { count: 1, recent: [{ action: 'pause_entries', at_ms: 1793929900000, reason: 'already_paused' }] } }), /Refused control commands/);
});

test('fresh and stale read rendering uses the same row model without presenting stale signal numbers', () => {
  const signal = { policy: 'rsi_rebound', at: 1793929890, rsi: '40.5', oversold: '31', rsi_length: 21, atr_fraction: null, decision: { enter: false, reason: 'atr_unavailable' } };
  assert.match(render({ signal }), /RSI rebound: RSI\(21\) crosses up through 31/);
  assert.match(render({ signal }), /RSI 40.5, 9.5 points above the line/);
  assert.match(render({ signal }), /Helm: atr unavailable/);
  const html = render({ state: 'STALE', signal });
  assert.match(html, /Helm status is stale/);
  assert.match(html, /6 Nov 01:51 UTC · 10 s ago · stale/);
  assert.doesNotMatch(html, /RSI 40.5|RSI\(21\)|Helm: atr unavailable/);
  assert.doesNotMatch(render({ age_s: 31, signal }), /RSI 40.5|RSI\(21\)/);
});

test('page statistics, counts, holdings and UTC times retain shared formatter output', context => {
  context.mock.method(Date, 'now', () => 1793929900000);
  const html = render({ age_s: 180, rejections: { count: '1234', recent: [{ action: 'pause_entries', at_ms: 1793929900000, reason: 'already_paused' }] }, extra: {
    actions: '1234', steps: '5678', withheld: 1234,
    mandate: { state: 'valid', revision: 1234, valid_until_ms: 1793929900000 },
    risk: { daily_loss_use: '1234.567', risk_reference_quote: '199330.7', unit: 'USDC' },
  } });
  for (const text of ['Last status 3 min ago', '1,234 in total', '1,234 published value(s)', 'revision 1,234', '1,234.57', '199,330.70 USDC', '5,678 engine steps', '6 Nov 01:51 UTC']) assert.ok(html.includes(text), text);
  const held = render({ extra: { symbols: [{ pair: 'BNB-USDC', signal: null, bag: { held_amount: '0.12345678901234567890', breakeven_price: '640.000001' } }] } });
  assertBothLayouts(held, /title="0\.12345678901234567890">≈ 0\.123457 BNB/g);
  assertBothLayouts(held, /title="640\.000001">≈ 640\.00/g);
});

test('desktop and mobile bags show the exact small price and disclose rounded dust', () => {
  const html = render({ extra: { symbols: [
    { pair: 'SHIB-USDC', bag: { held_amount: '1000', breakeven_price: '0.00004' } },
    { pair: 'BTC-USDC', bag: { held_amount: '0.000000015', breakeven_price: '100' } },
  ] } });
  assertBothLayouts(html, />0\.00004 USDC</g);
  assertBothLayouts(html, /title="0\.000000015">≈ 0\.00000002 BTC</g);
});

test('mandate tile shows a usable effective end instead of the mandate end', context => {
  context.mock.method(Date, 'now', () => 1793929900000);
  const mandate = { state: 'active', mandate_id: 'helm-test', revision: 1, valid_until_ms: 1796496650500 };
  const effective = render({ extra: { mandate: { ...mandate, effective_until_ms: 1793929900000 } } });
  assert.match(effective, /revision 1 · until 6 Nov 01:51 UTC/);
  assert.doesNotMatch(effective, /5 Dec|mandate ends|effective end unavailable/);
});

for (const [reason, fields] of [['missing', {}], ['malformed', { effective_until_ms: 1e18 }]]) {
  test(`mandate tile labels the mandate end when the effective end is ${reason}`, context => {
    context.mock.method(Date, 'now', () => 1793929900000);
    const html = render({ extra: { mandate: { state: 'active', valid_until_ms: 1796496650500, ...fields } } });
    assert.match(html, /mandate ends 5 Dec 18:50 UTC \(effective end unavailable\)/);
  });
}

test('native owner: detail reasons are listed in the headline', () => {
  const html = render({ extra: { ready: false, reasons: ['modular_spot_helm_v5_paper: native_candles_unavailable'] } });
  assert.match(html, /modular spot helm v5 paper: native candles unavailable/);
});

test('rounded Helm figures retain exact owner inputs and RSI distance', context => {
  context.mock.method(Date, 'now', () => 1793929900000);
  const html = render({ signal: { policy: 'rsi_rebound', at: 1793929890, rsi: '28.9999999', oversold: '29', rsi_length: 17 }, extra: {
    risk: { daily_loss_use: '-0.004', risk_reference_quote: '200.00001', unit: 'USDC' },
  } });
  assert.match(html, /<span>Daily loss used<\/span><strong><span class="owner-value" title="-0\.004" data-tone="down">−0\.004<\/span><\/strong>/);
  assert.match(html, /title="RSI 28\.9999999 − line 29 = −0\.0000001"[^>]*>RSI 29, 0 points below the line/);
  assert.match(html, /title="200\.00001"/);
});

test('Helm daily loss keeps nonzero dust, its exact title and a nonzero tone', () => {
  const html = render({ extra: { risk: { daily_loss_use: '0.0000003', risk_reference_quote: '0.0000003', unit: 'USDC' } } });
  assert.match(html, /<span>Daily loss used<\/span><strong><span class="owner-value" title="0\.0000003" data-tone="up">0\.0000003<\/span><\/strong>/);
  assert.match(html, /of the <span title="0\.0000003">0\.0000003 USDC<\/span> risk reference/);
  const bounded = render({ extra: { risk: { daily_loss_use: '0.000000000000000000000000000001' } } });
  assert.match(bounded, /title="0\.000000000000000000000000000001" data-tone="up">&lt; 0\.00000001<\/span>/);
  const zero = render({ extra: { risk: { daily_loss_use: '0.0000000' } } });
  assert.match(zero, /title="0\.0000000" data-tone="zero">0\.00<\/span>/);
});

test('the single note explains dashes in rule and signal columns only, not Held or Breakeven', context => {
  context.mock.method(Date, 'now', () => 1793929900000);
  const html = render({ extra: { symbols: [
    { pair: 'BNB-USDC', signal: { policy: 'rsi_rebound', at: 1793929890, rsi: '40.5', oversold: '31', rsi_length: 21, atr_fraction: null, decision: null }, bag: null },
    { pair: 'ETH-USDC', signal: null, bag: null },
    { pair: 'SOL-USDC', signal: null, bag: null },
  ] } });
  assert.match(html, /RSI rebound: RSI\(21\) crosses up through 31/);
  assert.match(html, /RSI 40.5, 9.5 points above the line/);
  assert.equal(html.match(/A dash in place of a coin’s buy rule and signal means its signal values are unavailable\. Helm did not publish them\./g)?.length, 1);
  assert.match(html, /<dt>Recovery bag<\/dt><dd>—<small>Bag not published by Helm<\/small><\/dd><dt>Breakeven<\/dt><dd>—<\/dd>/);
  assert.equal(html.match(/Rule not published by Helm|Signal not published by Helm/g), null);
});
