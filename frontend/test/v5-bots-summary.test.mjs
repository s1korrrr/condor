import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import * as ReactQuery from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';
import { usdc } from '../src/v5/format.mjs';

const overrides = Object.fromEntries(['@/components/bots/AggregatedPnlChart', '@/components/bots/ControllerBrowser', '@/components/bots/DeployBotDialog', '@/components/bots/PnlSparkline', '@/hooks/useWebSocket', '@/hooks/useRates'].map(name => [name, {}]));
const { load } = frontendModules(overrides);
const { paperHoldSentence, paperMoneyTiles, PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
const policy = load('v5/policy.ts');
const { paperSafetyReads, paperSafetyBeyondDisplayed } = load('v5/paper-safety.ts');
const fixture = Object.fromEntries(['status', 'wallet', 'positions', 'executors', 'fills', 'risk', 'decisions', 'history', 'operations', 'accounting'].map(section => [section, JSON.parse(fs.readFileSync(new URL(`../../tests/fixtures/paper-api-final3/native-replay/${section}.json`, import.meta.url)))]));
const now = fixture.wallet.generated_at_ms;
const controller = (id, extra = {}) => ({ id, current: true, operator: { paused: false, emergency: false }, native: { protected_exits: 'preserved' }, entryHold: false, holds: [], ...extra });
const day = Math.floor(now / 86_400_000) * 86_400_000;
const slots = Math.floor((now - day) / 300_000) + 1;
const money = { range: '7d', now_ms: now, rows: [{bot:'v5', unit:'USDC', at_ms:now, equity:'199988'}], daily: [{ day, samples: slots, valid: slots, equity_valid: slots, gaps: 0, first_at_ms: day, last_at_ms: now, equity_first_at_ms: day, equity_last_at_ms: now, equity_start: '200000', equity_end: '199988', equity_change: '-12.000000000000000000000000000001' }] };
const tiles = (changes = {}) => paperMoneyTiles({ walletRead: fixture.wallet, accountingRead: fixture.accounting, snapshot: fixture.status, complete: true, now, money, ...changes });
const sampledToday = (changes = {}) => tiles({complete:false, ...changes})[2];

test('native risk rail limits are formatted with their exact owner strings in titles', () => {
  const risk = structuredClone(fixture.risk);
  const native = Object.values(risk.data.controllers)[0].native;
  native.configured_limits.pair_quote = '99.780079327317';
  native.marked_exposure = '0.00000001';
  native.configured_limits.program_quote = '200000.000000007317';
  const reads = Object.values(fixture).map(read => read.section === 'risk' ? risk : read);
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, {reads, accountingRead:fixture.accounting, money, now, reportAt:now, heartbeat:'Fresh', bot:fixture.status.bot_id}));
  assert.match(html, /Pair cap 99\.78 USDC/);
  assert.match(html, /title="[^"]*99\.780079327317/);
  assert.match(html, /title="0\.00000001">0 USDC<\/span>/);
  assert.match(html, /title="99\.780079327317">99\.7801 USDC<\/span>/);
  assert.doesNotMatch(html, />[^<]*99\.780079327317/);
});

test('money tiles format values while retaining exact source and arithmetic results', () => {
  const result = tiles({walletRead:{...fixture.wallet,data:{...fixture.wallet.data,equity_quote:'199087.84807014005820',initial_funding_quote:'200000',external_cash_flows_quote:'0'}}});
  assert.deepEqual(result.slice(0,3).map(tile => tile.value), ['199,087.85 USDC','−912.15 USDC','−12.00 USDC']);
  assert.deepEqual(result.slice(0,3).map(tile => tile.exact), ['199087.84807014005820','-912.15192985994180',money.daily[0].equity_change]);
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace,{reads:Object.values(fixture),accountingRead:fixture.accounting,money,now,reportAt:now,heartbeat:'Fresh',bot:fixture.status.bot_id}));
  const expectedTitles = ['≈ 199980.077146231622 (rounded)', '≈ −19.922853768378 (rounded)', '≈ −12 (rounded)', '≈ 13.093702869214 (rounded)', '≈ −33.016556637591 (rounded)', '≈ 4.314779042378 (rounded)'];
  assert.equal(tiles().length, expectedTitles.length);
  for (const [index, tile] of tiles().entries()) {
    assert.ok(html.includes(`title="${expectedTitles[index]}"`), expectedTitles[index]);
    assert.ok(html.includes(tile.value));
  }
});

test('tiny record quantities are never shown as 0 and keep the exact owner value in the title', () => {
  const fills = structuredClone(fixture.fills);
  // Fills list newest first, so change the newest one: it is in the visible rows.
  const newest = fills.data.reduce((latest, row) => row.event_at_ms > latest.event_at_ms ? row : latest);
  newest.quantity = '0.00000001';
  fills.next_cursor = null;
  const reads = Object.values(fixture).map(read => read.section === 'fills' ? fills : read);
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace,{reads,accountingRead:fixture.accounting,money,now,reportAt:now,heartbeat:'Fresh',bot:fixture.status.bot_id}));
  assert.match(html, /title="0\.00000001">0\.00000001 [^<]+<\/span>/);
  assert.doesNotMatch(html, /title="0\.00000001">0 [^<]+<\/span>/);
});

test('Bots quantities show trimmed coin amounts with the exact 18-decimal owner value on hover', () => {
  const asset = row => String(row.trading_pair).split('-')[0];
  const quantityFor = { 'BTC-USDC': '0.016245819000000000', 'ETH-USDC': '0.016200000000000000', 'SOL-USDC': '1390.563200000000000000' };
  const fills = structuredClone(fixture.fills);
  fills.next_cursor = null;
  fills.data = fills.data.slice(0, 3).map((row, index) => ({ ...row, trading_pair: Object.keys(quantityFor)[index], quantity: Object.values(quantityFor)[index] }));
  const reads = Object.values(fixture).map(read => read.section === 'fills' ? fills : read);
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace,{reads,accountingRead:fixture.accounting,money,now,reportAt:now,heartbeat:'Fresh',bot:fixture.status.bot_id}));
  assert.equal(fills.data.map(asset).join(), 'BTC,ETH,SOL');
  assert.match(html, /<span title="0\.016245819000000000">0\.016246 BTC<\/span>/);
  assert.match(html, /<span title="0\.016200000000000000">0\.0162 ETH<\/span>/);
  assert.match(html, /<span title="1390\.563200000000000000">1,390\.56 SOL<\/span>/);
  assert.doesNotMatch(html, />[^<]*0\.016245819000000000/);
  assert.doesNotMatch(html, />[^<]*0\.0162000/);
});

test('Bots position cards show the held coin amount trimmed, with the exact owner value on hover', () => {
  const positions = structuredClone(fixture.positions);
  const row = positions.data.find(item => item.trading_pair === 'BTC-USDC' && item.state !== 'terminal_dust');
  assert.ok(row, 'fixture has an active BTC lot');
  for (const other of positions.data) if (other.trading_pair === 'BTC-USDC' && other !== row) other.state = 'terminal_dust', other.quantity = '0';
  row.quantity = '0.016245819000000000';
  const reads = Object.values(fixture).map(read => read.section === 'positions' ? positions : read);
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace,{reads,accountingRead:fixture.accounting,money,now,reportAt:now,heartbeat:'Fresh',bot:fixture.status.bot_id}));
  assert.match(html, /<dt>Holding<\/dt><dd><span title="0\.016245819[0]*">0\.016246 BTC<\/span>/);
  assert.doesNotMatch(html, />[^<]*0\.016245819000000000/);
});

test('money tiles follow snapshot dimming at 25, 45 and 125 seconds', () => {
  const {paperDimmedSnapshot} = load('v5/snapshot-presentation.ts');
  for (const [seconds, visible, dimmed] of [[25,true,false],[45,true,true],[125,false,false]]) {
    const clock = now + seconds * 1000;
    const view = paperDimmedSnapshot(fixture.status.generated_at_ms,clock);
    const result = tiles({now:clock,valuesAt:view.valuesAt});
    assert.equal(result.filter(tile => tile.label !== 'Today').every(tile => tile.value !== '—'), visible, `${seconds}s`);
    assert.equal(view.dimmed, dimmed);
    if (dimmed) assert.equal(tiles({now:clock, valuesAt:view.valuesAt, money:{...money, now_ms:clock}})[2].value, '—');
    const html = renderToStaticMarkup(React.createElement(PaperWorkspace,{reads:Object.values(fixture),accountingRead:fixture.accounting,money,now:clock,valuesAt:view.valuesAt,asOf:view.snapshotAt,reportAt:now,heartbeat:'Fresh',bot:fixture.status.bot_id}));
    assert.equal(html.includes('class="paper-dimmed"'),dimmed);
  }
});

test('Today reports missing samples but refuses unqualified rows', () => {
  assert.match(sampledToday().note, /As of/);
  const gaps = {...money,daily:[{...money.daily[0],valid:slots-4,equity_valid:slots-4,gaps:4}]};
  assert.equal(sampledToday({money:gaps}).value,'−12.00 USDC');
  assert.match(sampledToday({money:gaps}).note,new RegExp(`4 of ${slots} samples missing`));
  assert.equal(sampledToday({money:{...gaps,daily:[{...gaps.daily[0],valid:1}]}}).value,'—');
  assert.equal(sampledToday({money:{...gaps,daily:[{...gaps.daily[0],equity_valid:1}]}}).value,'—');
});

test('Today withholds a day missing its 00:00 UTC slot', () => {
  const row = {...money.daily[0], equity_first_at_ms:day+300_000};
  const result = sampledToday({money:{...money,daily:[row]}});
  assert.equal(result.value,'—');
  assert.equal(result.note,"Today's 00:00 UTC sample is missing, so the change cannot cover the whole day");
});

test('Today counts flagged gaps against the elapsed UTC grid', () => {
  const row = {...money.daily[0], valid:slots-4, equity_valid:slots-4, gaps:4};
  const result = sampledToday({money:{...money,daily:[row]}});
  assert.equal(result.value,'−12.00 USDC');
  assert.match(result.note,new RegExp(`4 of ${slots} samples missing`));
});

test('Today counts missing slots that have no gap row', () => {
  const row = {...money.daily[0], samples:slots-3, valid:slots-3, equity_valid:slots-3, gaps:0};
  const result = sampledToday({money:{...money,daily:[row]}});
  assert.equal(result.value,'−12.00 USDC');
  assert.match(result.note,new RegExp(`3 of ${slots} samples missing`));
});

test('Today withholds a last sample older than six minutes', () => {
  const row = {...money.daily[0], equity_last_at_ms:now-360_001};
  assert.equal(sampledToday({money:{...money,daily:[row]}}).value,'—');
});

test('Today withholds an impossible valid sample count', () => {
  const row = {...money.daily[0], samples:slots+1, valid:slots+1, equity_valid:slots+1};
  assert.equal(sampledToday({money:{...money,daily:[row]}}).value,'—');
});

test('Today with complete grid coverage has no missing-samples suffix', () => {
  const result = sampledToday();
  assert.equal(result.value,'−12.00 USDC');
  assert.doesNotMatch(result.note,/samples missing/);
});

test('Today requires both published equity endpoints', () => {
  for (const field of ['equity_start','equity_end']) {
    const row = {...money.daily[0], [field]:null};
    assert.equal(sampledToday({money:{...money,daily:[row]}}).value,'—');
  }
});

test('Today counts a realized-only slot as missing equity', () => {
  const clock = day + 600_000;
  const row = {...money.daily[0], samples:3, valid:3, equity_valid:2, first_at_ms:day, last_at_ms:clock, equity_first_at_ms:day, equity_last_at_ms:clock};
  const result = sampledToday({now:clock, money:{...money,now_ms:clock,rows:[{...money.rows[0],at_ms:clock}],daily:[row]}});
  assert.equal(result.value,'−12.00 USDC');
  assert.match(result.note,/1 of 3 samples missing/);
});

test('operator pause always names the observed scope, including a partial controller report', () => {
  const paused = controller('BNB', { operator: { paused: true, emergency: false } });
  assert.equal(paperHoldSentence([paused], []), 'Buying is paused by an operator for BNB. The owner reports protective exits are preserved by entry controls.');
  assert.match(paperHoldSentence([paused, controller('BTC')], []), /Buying is paused by an operator for BNB\./);
  assert.doesNotMatch(paperHoldSentence([paused, controller('BTC')], []), /for BTC/);
  const risk = structuredClone(fixture.risk);
  const received = Object.keys(risk.data.controllers)[0];
  risk.data.controllers = { [received]: { operator: { paused: true }, native: {} } };
  risk.completeness = 'partial';
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, { reads: [risk], now, bot: risk.bot_id }));
  assert.match(html.match(/<p class="paper-hold-sentence">(.*?)<\/p>/s)[1], new RegExp(`Buying is paused by an operator for ${received}\\.`));
});

test('native hold projection retains omitted controller scopes without fabricating controller flags', () => {
  const risk = structuredClone(fixture.risk);
  risk.data.controllers = { BNB: { operator: { emergency: true }, native: {} } };
  const hold = { controller_id: 'BTC', reason: 'native_refusal_receipt_pending', explanation: 'BTC owner refusal receipt pending', protected_exits: 'preserved' };
  risk.data.native_entry_holds = [hold];
  assert.equal(policy.paperSectionError(risk), null);
  assert.deepEqual(policy.paperNativeHolds(risk), [{ ...hold, controllerPublished: false }]);
  const render = read => renderToStaticMarkup(React.createElement(PaperWorkspace, { reads: [read], now, bot: read.bot_id }));
  const html = render(risk);
  const sentence = html.match(/<p class="paper-hold-sentence">(.*?)<\/p>/s)[1];
  const details = html.match(/<details class="paper-hold-details">(.*?)<\/details>/s)[1];
  assert.match(sentence, /emergency halt for BNB: buying is stopped/);
  for (const text of [sentence, details]) assert.match(text, /BTC: Native refusal receipt pending \(controller details not published\)/);
  assert.match(details, /BTC owner refusal receipt pending/);
  assert.doesNotMatch(sentence, /Selling|exits|running/);
  assert.equal((details.match(/Reported operator pause:/g) ?? []).length, 1);
  risk.data.controllers = {};
  assert.match(render(risk), /New acquisitions held/);
  assert.match(render(risk), /BTC: Native refusal receipt pending/);
  risk.state = 'stale';
  risk.completeness = 'partial';
  assert.deepEqual(policy.paperNativeHolds(risk), [{ ...hold, controllerPublished: false }]);
  risk.data.controllers.BTC = { operator: {}, native: {} };
  assert.deepEqual(policy.paperNativeHolds(risk), [{ ...hold, controllerPublished: true }]);
  assert.deepEqual(policy.paperNativeHolds(undefined), []);
  assert.deepEqual(policy.paperNativeHolds({ ...risk, section: 'wallet' }), []);
  risk.data.native_entry_holds[0].protected_exits = 'unknown';
  assert.deepEqual(policy.paperNativeHolds(risk), []);
});

test('controls-unavailable exit restriction stays visible alongside an emergency', () => {
  const risk = structuredClone(fixture.risk);
  risk.data.controllers = { BNB: { operator: { emergency: true }, native: {} } };
  risk.data.holds = [{ reason: 'paper_controls_unavailable', explanation: 'Owner control store unavailable' }];
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, { reads: [risk], now, bot: risk.bot_id }));
  const sentence = html.match(/<p class="paper-hold-sentence">(.*?)<\/p>/s)[1];
  assert.match(sentence, /emergency halt for BNB: buying is stopped/);
  assert.match(sentence, /The owner reports paper controls are unavailable: the runtime refuses all native ticks and exits until the control-store failure is resolved\./);
  assert.doesNotMatch(sentence, /Selling|protective exits are preserved/);
});

test('native holds without controller rows survive safety retention and displayed-signal filtering', () => {
  const risk = structuredClone(fixture.risk);
  const id = Object.keys(risk.data.controllers)[0];
  risk.data.controllers = { [id]: risk.data.controllers[id] };
  risk.data.controllers[id].operator = { emergency: false, paused: false };
  risk.data.native_entry_holds = [{ controller_id: 'BTC', reason: 'native_refusal_receipt_pending', explanation: 'BTC owner refusal receipt pending', protected_exits: 'preserved' }];
  const retained = paperSafetyReads([], [fixture.status, risk]);
  assert.deepEqual(retained, [risk]);
  const newer = structuredClone(risk);
  newer.generated_at_ms += 1_000;
  newer.source.sequence += 1;
  newer.snapshot_id = `${newer.source.boot_id}:${newer.source.sequence}`;
  newer.data.native_entry_holds = [];
  assert.deepEqual(paperNativeReasons(paperSafetyReads(retained, [], newer)), ['native_refusal_receipt_pending']);
  newer.data.controllers[id].operator.emergency = true;
  assert.deepEqual(paperNativeReasons(paperSafetyBeyondDisplayed(retained, [newer])), ['native_refusal_receipt_pending']);
});

const paperNativeReasons = reads => reads.flatMap(read => policy.paperNativeHolds(read).map(hold => hold.reason));

test('emergency, native latch, owner list and no hold never invent state or exits', () => {
  assert.equal(paperHoldSentence([controller('BNB', { operator: { emergency: true } })], []), 'The owner reports an emergency halt for BNB: buying is stopped.');
  assert.match(paperHoldSentence([controller('BNB', { entryHold: true })], []), /Buying is held for BNB/);
  assert.match(paperHoldSentence([], [{ label: 'Clock anomaly' }]), /Clock anomaly/);
  assert.equal(paperHoldSentence([], []), null);
  assert.doesNotMatch(paperHoldSentence([controller('BNB', { entryHold: true })], [{ label: 'Controls unavailable' }]), /Selling|running/);
  assert.doesNotMatch(paperHoldSentence([controller('BNB', { current: false, operator: { paused: true } })], []), /Selling/);
});

test('emergency sentence retains every received hold and its controller scope without an exit claim', () => {
  const controllers = [controller('BNB', { operator: { emergency: true } }), controller('BTC', { entryHold: true }), controller('ETH', { operator: { paused: true } })];
  const sentence = paperHoldSentence(controllers, [{ label: 'Paper controls unavailable' }]);
  assert.match(sentence, /emergency halt for BNB: buying is stopped/);
  assert.match(sentence, /Buying is held for BTC/);
  assert.match(sentence, /Buying is paused by an operator for ETH/);
  assert.match(sentence, /Paper controls unavailable/);
  assert.doesNotMatch(sentence, /Selling|exits|running/);
});

test('entry controls never certify the general selling state or exit coverage', () => {
  const sentence = paperHoldSentence([controller('BNB', { operator: { paused: true }, native: { protected_exits: 'preserved', protected_exit_state: null } })], []);
  assert.match(sentence, /The owner reports protective exits are preserved by entry controls/);
  assert.doesNotMatch(sentence, /Selling|exit coverage|selling works/i);
});

test('six tiles retain exact source strings and calculate Since start only with zero flows', () => {
  const walletRead = structuredClone(fixture.wallet);
  Object.assign(walletRead.data, { equity_quote: '199999.999999999999999999999999999999', initial_funding_quote: '200000', external_cash_flows_quote: '-0.000' });
  const result = tiles({ walletRead });
  assert.deepEqual(result.map(tile => tile.label), ['Wallet equity', 'Since start', 'Today', 'Profit from closed trades', 'Coins still held', 'Fees paid']);
  assert.equal(result[0].value, '200,000.00 USDC');
  assert.equal(result[0].exact, '199999.999999999999999999999999999999');
  assert.equal(result[1].exact, '-0.000000000000000000000000000001');
  assert.equal(result[1].value, '0.00 USDC');
  assert.equal(result[2].value, '−12.00 USDC');
  assert.equal(result[2].exact, money.daily[0].equity_change);
  assert.match(result[2].note, /^Money sample · As of /);
  assert.deepEqual(result.slice(3).map(tile => tile.value), ['realized_pnl_quote', 'unrealized_pnl_quote', 'fees_paid_quote'].map(key => usdc(fixture.accounting.data.program[key])));
  assert.deepEqual(result.slice(3).map(tile => tile.exact), ['realized_pnl_quote', 'unrealized_pnl_quote', 'fees_paid_quote'].map(key => fixture.accounting.data.program[key]));
  for (const flows of ['0.000000000000000000000000000001', null, 0, 'bad']) {
    walletRead.data.external_cash_flows_quote = flows;
    assert.equal(tiles({ walletRead })[1].value, '—');
  }
  walletRead.data.external_cash_flows_quote = '0';
  walletRead.data.equity_quote = '200000.000000000000000000000000000001';
  assert.equal(tiles({ walletRead })[1].exact, '0.000000000000000000000000000001');
  assert.equal(tiles({ walletRead })[1].value, '0.00 USDC');
});

test('closed-trade losses below half a cent round to zero while retaining the exact value', () => {
  const accountingRead = structuredClone(fixture.accounting);
  accountingRead.data.program.realized_pnl_quote = '-0.004';
  const tile = tiles({accountingRead})[3];
  assert.equal(tile.value, '0.00 USDC');
  assert.equal(tile.exact, '-0.004');
});

test('incomplete, stale, future, incoherent and failed owner reads withhold money', () => {
  assert.ok(tiles({ complete: false, money: undefined }).every(tile => tile.value === '—'));
  assert.ok(tiles({ now: now + 400_000 }).every(tile => tile.value === '—'));
  for (const change of [{ completeness: 'partial' }, { state: 'degraded' }, { next_cursor: 'more' }, { generated_at_ms: now + 1_000 }]) {
    assert.equal(tiles({ walletRead: { ...fixture.wallet, ...change } })[0].value, '—');
    assert.equal(tiles({ accountingRead: { ...fixture.accounting, ...change } })[3].value, '—');
  }
  assert.equal(tiles({ accountingRead: { ...fixture.accounting, snapshot_id: 'other' } })[3].value, '—');
  assert.equal(tiles({ walletRead: { ...fixture.wallet, snapshot_id: 'other' } })[0].value, '—');
  assert.equal(tiles({ walletRead: { ...fixture.wallet, bot_id: 'other' } })[0].value, '—');
  assert.equal(tiles({ accountingRead: { ...fixture.accounting, bot_id: 'other' } })[3].value, '—');
  assert.equal(tiles({ money: undefined })[2].value, '—');
});

test('published snapshot money tiles expire strictly beyond 30000 ms', () => {
  assert.equal(tiles({ now: now + 30_000 }).filter(tile => tile.value !== '—').length, 6);
  assert.ok(tiles({ now: now + 30_001 }).every(tile => tile.value === '—'));
  const freshMoney = { ...money, now_ms: now + 30_001, daily: [{ ...money.daily[0], equity_last_at_ms: now + 30_001 }] };
  assert.equal(tiles({ now: now + 30_001, money: freshMoney })[2].value, '—');
});

test('a newer Money gap withholds all first-paint values', () => {
  const rows = [{...money.rows[0], at_ms:now - 300_000}, {bot:'v5', at_ms:now, gap:'owner_unavailable'}];
  const result = tiles({complete:false, money:{...money, rows}});
  assert.ok(result.every(tile => tile.value === '—'));
  assert.equal(result[0].note, 'Money sample gap · owner_unavailable', 'an unlisted owner code stays verbatim');
});

test('a newer Money sample replaces a stale cached owner snapshot on revisit', () => {
  const clock = now + 125_000;
  const rows = [{...money.rows[0], at_ms:clock, equity:'200012', initial_funding:'200000',
    external_flows:'0', realized:'19', unrealized:'-7', fees:'3'}];
  const sample = {...money, now_ms:clock, rows,
    daily:[{...money.daily[0], equity_last_at_ms:clock, equity_end:'200012', equity_change:'12'}]};
  for (const [at, valuesAt] of [[clock, clock], [now + 45_000, now + 1_000]]) {
    const recent = {...sample, now_ms:at, rows:[{...rows[0], at_ms:at}],
      daily:[{...sample.daily[0], equity_last_at_ms:at}]};
    const result = tiles({now:at, valuesAt, money:recent});
    assert.deepEqual(result.map(tile => tile.exact), ['200012','12','12','19','-7','3']);
    assert.ok(result.every(tile => tile.note.startsWith('Money sample · As of ')));
  }
});

test('first-paint Money samples expire strictly beyond six minutes', () => {
  // Money records every five minutes. Six minutes allows one minute of sampling delay.
  const at = age => ({...money, rows:[{...money.rows[0], at_ms:now - age}]});
  assert.equal(tiles({complete:false, money:at(360_000)})[0].exact, '199988');
  assert.equal(tiles({complete:false, money:at(360_001)})[0].value, '—');
});

function workspaceProjection(changes) {
  const {load} = frontendModules({...overrides, react:{...React, useRef: initial => ({current:initial})}});
  return load('pages/tabs/ActiveBotsTab.tsx').PaperWorkspace({
    reads:Object.values(fixture), now, reportAt:now, heartbeat:'Fresh', bot:fixture.status.bot_id, ...changes,
  }).props.children;
}

test('unavailable risk cannot label aged owner values a complete snapshot', () => {
  const risk = {...fixture.risk, state:'degraded', data:null, completeness:'unavailable',
    reason:'Risk owner schema invalid; this section is unavailable.'};
  const readAt = now + 30_001;
  const reads = Object.values(fixture).map(read => read.section === 'risk' ? risk : read);
  const retained = packets => workspaceProjection({reads:packets, now:readAt, valuesAt:now + 1_000, asOf:now})
    .find(child => child?.props?.className === 'paper-dimmed').props['aria-label'];
  assert.equal(retained(Object.values(fixture)), 'Last complete owner snapshot, not current');
  assert.equal(retained(reads), 'Retained owner values, not current');
});

test('early available cash carries wallet provenance or a dash', () => {
  const cash = wallet => {
    const content = workspaceProjection({reads:[wallet], complete:false})
      .find(child => child?.props?.className === undefined && child?.type === 'div' && Array.isArray(child.props.children));
    const fleet = content.props.children.find(child => child?.props?.name === 'Paper fleet').props.render();
    const metrics = fleet.props.children.find(child => child?.type === 'dl').props.children;
    return metrics.find(child => child?.props?.label === 'Available cash').props;
  };
  const current = cash(fixture.wallet);
  assert.match(current.value, /USDC$/);
  assert.match(current.note ?? '', /^Owner wallet section · As of .* UTC · 0s ago$/);
  const noCash = {...fixture.wallet, data:{...fixture.wallet.data, assets:[]}};
  assert.equal(cash(noCash).value, '—');
  const future = {...fixture.wallet, generated_at_ms:now + 1};
  assert.equal(cash(future).value, '—');
});

test('Today keeps its exact Money amount before owner data is available', () => {
  const tile = sampledToday({walletRead:undefined, accountingRead:undefined, snapshot:undefined});
  assert.equal(tile.value, '−12.00 USDC');
  assert.equal(tile.exact, money.daily[0].equity_change);
  assert.match(tile.note, /^Money sample · As of /);
});

test('Today requires a qualified current UTC-day Money row', () => {
  assert.equal(sampledToday({ money: { ...money, daily: [money.daily[0], { ...money.daily[0], day: day - 86_400_000, equity_change: '999' }] } }).value, '−12.00 USDC');
  for (const change of [{ day: day - 86_400_000 }, { gaps: -1 }, { equity_change: null }, { equity_last_at_ms: now + 1 }, { equity_last_at_ms: now - 400_000 }]) {
    assert.equal(sampledToday({ money: { ...money, daily: [{ ...money.daily[0], ...change }] } }).value, '—');
  }
  assert.equal(sampledToday({ money: { ...money, now_ms: now - 91_000 } }).value, '—');
  assert.equal(sampledToday({ money: { ...money, now_ms: now + 1 } }).value, '—');
  assert.equal(sampledToday({ money: { ...money, daily: [null] } }).value, '—');
});

test('Bots uses the Money view reader and shared 7d cache key and withholds failed cached reads', async () => {
  const queries = [];
  let failed = false;
  const { load } = frontendModules({ ...overrides,
    '@/v5/usePaperClock': { usePaperClock: () => now },
    '@/v5/usePaperSnapshot': { usePaperSnapshot: () => ({ complete: false, reads: [], journalReads: [], refetch() {} }) },
    '@tanstack/react-query': { ...ReactQuery, useQuery: options => { queries.push(options); return { data: money, isError: failed }; } },
  });
  const { V5PaperBots } = load('pages/tabs/ActiveBotsTab.tsx');
  const render = () => renderToStaticMarkup(React.createElement(V5PaperBots, { bot: 'meridian_v5_paper', ownerState: 'AVAILABLE', generatedAt: now / 1000 }));
  assert.match(render(), /title="≈ −12 \(rounded\)">−12\.00 USDC/);
  const moneyQueries = queries.filter(query => query.queryKey[0] === 'v5-money');
  assert.equal(moneyQueries.length, 1);
  assert.deepEqual(moneyQueries[0].queryKey, ['v5-money', '7d']);
  const original = globalThis.fetch;
  const reads = [];
  globalThis.fetch = async (path, options) => { reads.push({ path, options }); return { ok: true, json: async () => money }; };
  try {
    assert.equal(await moneyQueries[0].queryFn(), money);
    assert.deepEqual(reads.map(read => read.path), ['/api/v5/money?range=7d']);
    assert.equal(reads[0].options.credentials, 'include');
  } finally { globalThis.fetch = original; }
  failed = true;
  assert.doesNotMatch(render(), /title="≈ −12 \(rounded\)">−12\.00 USDC/);
});

test('hold evidence stays rendered in closed Details above the six money tiles', () => {
  const risk = structuredClone(fixture.risk);
  const id = Object.keys(risk.data.controllers)[0];
  risk.data.controllers[id].operator.paused = true;
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, { reads: Object.values({ ...fixture, risk }), accountingRead: fixture.accounting, money, now, reportAt: now, heartbeat: 'Fresh', bot: 'meridian_v5_paper' }));
  assert.match(html, /paper-hold-sentence/);
  assert.match(html, /<details class="paper-hold-details"><summary>/);
  assert.ok(html.indexOf('paper-hold-details') < html.indexOf('Since start'));
  assert.doesNotMatch(html, /Controller entry controls/);
  assert.match(html, /As of .*Z · .*ago/);
  assert.match(html, /Omitted controllers remain unknown/);
});

test('hold sentence names coins, not controller ids; exact ids stay in the hover; unpublished ids stay verbatim', () => {
  const ids = ['bnb', 'btc', 'eth', 'sol', 'xrp'].map(coin => `modular_spot_meridian_v5_paper_${coin}`);
  const coins = policy.paperControllerCoins(fixture.decisions);
  assert.deepEqual([...coins], ids.map(id => [id, id.split('_').pop().toUpperCase()]));
  const rows = [...ids.map(id => controller(id, { entryHold: true })), controller('mystery_controller', { entryHold: true })];
  const sentence = paperHoldSentence(rows, [], [], coins);
  assert.match(sentence, /^Buying is held for BNB, BTC, ETH, SOL, XRP, mystery_controller\./);
  assert.doesNotMatch(sentence, /modular_spot/);
  assert.equal(policy.holdControllerTitle(rows, [], coins), `Controllers: ${ids.map(id => `${coins.get(id)} = ${id}`).join('; ')}`);
  const receipt = paperHoldSentence([], [], [{ controller_id: ids[0], reason: 'entry_hold', controllerPublished: true }], coins);
  assert.match(receipt, /^Buying is held: BNB: /);
  assert.doesNotMatch(receipt, /modular_spot/);
  assert.match(paperHoldSentence(rows.slice(0, 1), []), new RegExp(`^Buying is held for ${ids[0]}\\.`), 'without a published pair the id is kept verbatim');
  assert.equal(policy.paperControllerCoins(undefined).size + policy.paperControllerCoins(fixture.risk).size, 0, 'no decisions read maps nothing');
});
