import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const day = Date.UTC(2026, 10, 14), slot = 300_000, dayMs = 86_400_000;
const U = 'UNAVAILABLE';
const gap = (minute, reason) => ({ bot: 'v5', at_ms: day + minute * 60_000, gap: reason });
const row = (minute, fields = {}) => ({ bot: 'v5', at_ms: day + minute * 60_000, unit: 'USDC', accounting_since_ms: day - dayMs, equity: '100', realized: '10', fees: '1', unrealized: '-2', ...fields });
function python(args, input) {
  return spawnSync(process.env.PYTHON ?? 'python3', args, { cwd: root, input, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
}
function report(rows, start = day, end = day + dayMs, as_of_ms = end) {
  const result = python(['-c', 'import json,sys; from condor.v5.daily_money import daily_report; p=json.load(sys.stdin); print(json.dumps(daily_report(**p)))'], JSON.stringify({ rows, start_ms: start, end_ms: end, as_of_ms }));
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('UTC boundaries select first/last recorded samples, exclude next midnight, and retain both bots', () => {
  const rows = report([row(-1, { equity: '1' }), row(1439, { equity: '110', realized: '13', fees: '1.2' }), row(0), row(1440, { equity: '900' })]);
  assert.equal(rows.length, 2);
  const [v5, helm] = rows;
  assert.equal(v5.equity_start, '100');
  assert.equal(v5.equity_end, '110');
  assert.equal(v5.equity_change, '10');
  assert.equal(v5.equity_change_pct, '10.000000000000');
  assert.equal(v5.realized_pnl, U);
  assert.equal(v5.fees, U);
  assert.equal(v5.unrealized_pnl_end, '-2');
  assert.equal(v5.partial, false);
  assert.equal(v5.missing_slots, 286);
  assert.equal(helm.bot, 'helm');
  assert.equal(helm.equity_end, U);
});

test('missing days and missing bot data get explicit unavailable rows', () => {
  const rows = report([row(0), row(2880)], day, day + 3 * dayMs);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map(item => item.bot), ['v5', 'helm', 'v5', 'helm', 'v5', 'helm']);
  for (const item of rows.filter(item => item.date === '2026-11-15')) {
    assert.equal(item.samples, 0);
    assert.equal(item.missing_slots, 288);
    assert.equal(item.equity_change, U);
    assert.equal(item.partial, true);
  }
  for (const item of report([])) {
    for (const key of ['equity_start', 'equity_end', 'equity_change', 'equity_change_pct', 'realized_pnl', 'fees', 'unrealized_pnl_end', 'buys', 'sells', 'fills', 'cash_end', 'held_value_end']) assert.equal(item[key], U, key);
  }
});

test('gaps at endpoints are never replaced by the nearest good value', () => {
  const [v5] = report([gap(0, 'wallet: stale'), row(5), gap(1435, 'accounting: degraded')]);
  assert.equal(v5.equity_start, U);
  assert.equal(v5.equity_end, U);
  assert.equal(v5.realized_pnl, U);
  assert.equal(v5.unrealized_pnl_end, U);
  assert.equal(v5.unit, 'USDC');
  assert.equal(v5.present_slots, 3);
  assert.equal(v5.value_slots, 1);
  assert.equal(v5.gaps, 2);
  assert.match(v5.data_quality, /wallet: stale/);
  // The boundary endpoints stay UNAVAILABLE; the equity reported inside the day is kept as observed, with its time.
  assert.equal(v5.first_at_ms, day);
  assert.equal(v5.equity_first_observed, '100');
  assert.equal(v5.equity_first_observed_at_ms, day + 5 * 60_000);
  assert.equal(v5.equity_last_observed, '100');
  assert.equal(v5.equity_last_observed_at_ms, day + 5 * 60_000);
});

test('observed equity is the first and last sample that carries equity, never a PnL-only or gap sample', () => {
  const [v5, helm] = report([gap(0, 'wallet: stale'), row(5, { equity: '' }), row(10, { equity: '100.5' }), row(720, { equity: '104' }), row(1430, { equity: '99.25' }), row(1432, { equity: undefined }), gap(1435, 'accounting: stale')]);
  assert.deepEqual([v5.equity_start, v5.equity_end, v5.equity_change], [U, U, U]);
  assert.deepEqual([v5.equity_first_observed, v5.equity_first_observed_at_ms], ['100.5', day + 10 * 60_000]);
  assert.deepEqual([v5.equity_last_observed, v5.equity_last_observed_at_ms], ['99.25', day + 1430 * 60_000]);
  assert.deepEqual([helm.equity_first_observed, helm.equity_first_observed_at_ms, helm.equity_last_observed, helm.equity_last_observed_at_ms], [U, null, U, null]);
});

test('sampler restart duplicates never inflate coverage or synthesize midnight values', () => {
  const [v5] = report([row(600), row(600.5), row(610, { equity: '101' })]);
  assert.equal(v5.samples, 3);
  assert.equal(v5.present_slots, 2);
  assert.equal(v5.missing_slots, 286);
  assert.equal(v5.partial, true);
  assert.equal(v5.first_at_ms, day + 600 * 60_000);
  assert.equal(v5.equity_change, '1');
  assert.match(v5.data_quality, /1 duplicate-slot samples/);
  const [full] = report(Array.from({ length: 288 }, (_, i) => row(i * 5)));
  assert.equal(full.present_slots, 288);
  assert.equal(full.partial, false);
  assert.equal(full.missing_slots, 0);
});

test('money arithmetic retains 18 integer and 30 fraction digits without Decimal default-context rounding', () => {
  const [v5] = report([row(0, { equity: '999999999999999999.000000000000000000000000000001', realized: '0.000000000000000000000000000001', fees: '1.000000000000000000000000000001' }), row(1435, { equity: '999999999999999999.000000000000000000000000000003', realized: '0.000000000000000000000000000003', fees: '1.000000000000000000000000000004' })]);
  assert.equal(v5.equity_change, '0.000000000000000000000000000002');
  assert.equal(v5.realized_pnl, U);
  assert.equal(v5.fees, U);
  assert.equal(v5.equity_end, '999999999999999999.000000000000000000000000000003');
});

test('an ongoing day stays partial even after its last slot starts; future samples are excluded', () => {
  const rows = Array.from({ length: 288 }, (_, i) => row(i * 5));
  assert.equal(report(rows, day, day + dayMs, day + dayMs - 1)[0].partial, true);
  const [v5] = report(rows, day, day + dayMs, day + slot);
  assert.equal(v5.samples, 2);
  assert.equal(v5.last_at_ms, day + slot);
});

test('an observed lifetime-counter reset withholds PnL and fees even after fees catch up', () => {
  const [v5] = report([row(0, { fees: '10' }), row(5, { fees: '0' }), row(1435, { fees: '11' })]);
  assert.equal(v5.fees, U);
  assert.equal(v5.realized_pnl, U);
  assert.equal(v5.equity_change, '0');
  assert.match(v5.data_quality, /owner provides neither restore-aware accounting lineage nor authoritative interval totals/);
});

test('numbers, scientific notation, lone samples, zero bases and unit changes do not become guessed money', () => {
  assert.equal(report([row(0, { equity: 100 }), row(5)])[0].equity_start, U);
  assert.equal(report([row(0, { equity: '1e2' }), row(5)])[0].equity_change, U);
  assert.equal(report([row(0)])[0].equity_change, U);
  assert.equal(report([row(0, { equity: '0' }), row(5)])[0].equity_change_pct, U);
  const [changed] = report([row(0), row(5, { unit: 'USDT' })]);
  assert.equal(changed.equity_change, U);
  assert.equal(changed.equity_end, U);
  assert.match(changed.data_quality, /unit changed/);
  assert.equal(report([row(0), row(5, { fees: '0' })])[0].fees, U);
});

test('Helm amounts require a verified quote unit and never substitute equity or cash', () => {
  const first = row(0, { bot: 'helm', unit: null, equity: null, fees: null });
  const last = row(1435, { bot: 'helm', unit: null, equity: null, fees: null, realized: '11.01' });
  const [, unverified] = report([first, last]);
  assert.equal(unverified.unrealized_pnl_end, U);
  assert.match(unverified.data_quality, /unit missing or blank/);
  const [, verified] = report([{ ...first, unit: 'USDC' }, { ...last, unit: 'USDC' }]);
  assert.equal(verified.unit, 'USDC');
  assert.equal(verified.unrealized_pnl_end, '-2');
  for (const item of [unverified, verified]) {
    for (const key of ['equity_start', 'equity_end', 'realized_pnl', 'fees', 'buys', 'sells', 'fills', 'cash_end', 'held_value_end']) assert.equal(item[key], U);
  }
});

test('CLI reads the existing ledger without changing it and exports the same pure rows as JSON and markdown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condor-daily-money-'));
  const source = path.join(dir, 'samples.jsonl'), output = path.join(dir, 'report');
  const rows = [gap(0, 'wallet: stale'), row(10, { equity: '100.5' }),
    row(1430, { equity: '99.250000000000000000000000000001' }), gap(1435, 'accounting: stale')];
  const bytes = rows.map(item => JSON.stringify(item)).join('\n') + '\n{"torn":\n';
  fs.writeFileSync(source, bytes);
  const args = ['-m', 'condor.v5.daily_money_report', '--input', source, '--output-dir', output, '--day', '2026-11-14'];
  const result = python(args);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(fs.readFileSync(path.join(output, 'daily-money-2026-11-14.json'), 'utf8'));
  assert.deepEqual(payload.rows, report(rows));
  assert.equal(payload.malformed_lines, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), bytes);
  const markdown = fs.readFileSync(path.join(output, 'daily-money-2026-11-14.md'), 'utf8');
  assert.match(markdown, /100\.5 \| 2026-11-14 00:10:00\.000Z/);
  assert.match(markdown, /99\.250000000000000000000000000001 \| 2026-11-14 23:50:00\.000Z/);
  assert.doesNotMatch(markdown, /2026-11-14 (00:00|23:55):/);
  assert.notEqual(python(args).status, 0, 'earlier exports must not be overwritten');
});

test('CLI missing input produces unavailable rows and never creates a second sampler record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condor-daily-empty-'));
  const source = path.join(dir, 'missing', 'samples.jsonl');
  const result = python(['-m', 'condor.v5.daily_money_report', '--input', source, '--output-dir', dir, '--day', '2026-11-14']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(fs.readFileSync(path.join(dir, 'daily-money-2026-11-14.json'), 'utf8'));
  assert.match(payload.source_state, /UNAVAILABLE/);
  assert.deepEqual(payload.rows, report([]));
  assert.equal(fs.existsSync(source), false);
});

test('Money page renders exact daily strings through the real adaptive DataTable', () => {
  const rows = report([row(0), row(1435, { equity: '100.000000000000000000000000000001' })]);
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-money' ? { data: { rows: [], daily_report: rows, sampler: false, recorder_errors: { count: 0 }, range: '7d' } } : { data: undefined } },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
  }, { 'v5/V5Money.tsx': ['reportColumns'] });
  const { V5Money, reportColumns } = load('v5/V5Money.tsx');
  assert.equal(reportColumns.find(item => item.id === 'equity_end').kind, undefined, 'money must not use numeric table conversion');
  const html = renderToStaticMarkup(React.createElement(V5Money));
  assert.match(html, /<h2>Day by day<\/h2>/);
  assert.doesNotMatch(html, /Daily report \(/);
  assert.match(html, /100\.000000000000000000000000000001/);
  assert.match(html, /HELM/);
  assert.match(html, /UNAVAILABLE/);
  assert.match(html, /partial day/);
  assert.match(html, /Cash at end/);
  assert.match(html, /Held value at end/);
});


test('oldest retained fill timestamps never establish accounting lineage for daily counter deltas', () => {
  const first = row(0, { realized: '100', fees: '1' });
  const last = row(1435, { realized: '20', fees: '1' });
  const [continuous] = report([first, last]);
  assert.equal(continuous.realized_pnl, U);
  assert.equal(continuous.fees, U);
  for (const since of [0, day - dayMs, day - 1, null, undefined, '1234', true, -1, day, day + 1]) {
    const [unverified] = report([{ ...first, accounting_since_ms: since }, { ...last, accounting_since_ms: since }]);
    assert.equal(unverified.realized_pnl, U, `oldest retained fill ${since}`);
    assert.equal(unverified.fees, U, `oldest retained fill ${since}`);
    assert.match(unverified.data_quality, /owner provides neither restore-aware accounting lineage nor authoritative interval totals/);
  }
  for (const samples of [[first, { ...last, accounting_since_ms: null }], [first, row(60, { accounting_since_ms: null }), last]]) {
    const [oneMissing] = report(samples);
    assert.equal(oneMissing.realized_pnl, U);
    assert.equal(oneMissing.fees, U);
  }
});

test('accounting resets inside a day or at its boundary withhold counter deltas even with unchanged fees', () => {
  const first = row(0, { realized: '100', fees: '1' });
  const reset = row(60, { realized: '0', fees: '1', accounting_since_ms: day + 60 * 60_000 });
  const last = row(1435, { realized: '20', fees: '1', accounting_since_ms: reset.accounting_since_ms });
  for (const rows of [[first, reset, last], [first, reset, { ...last, accounting_since_ms: first.accounting_since_ms }]]) {
    const [v5] = report(rows);
    assert.equal(v5.realized_pnl, U);
    assert.equal(v5.fees, U);
  }
  const [boundary] = report([row(-5), row(0, { accounting_since_ms: day, realized: '0' }), row(1435, { accounting_since_ms: day, realized: '20' })]);
  assert.equal(boundary.realized_pnl, U);
  assert.equal(boundary.fees, U);
  const [, helm] = report([row(0, { bot: 'helm', accounting_since_ms: null, realized: '100', fees: null }), row(1435, { bot: 'helm', accounting_since_ms: null, realized: '20', fees: null })]);
  assert.equal(helm.realized_pnl, U);
  assert.equal(helm.fees, U);
});

test('missing or blank units in non-gap samples withhold all monetary amounts', () => {
  for (const unit of [null, undefined, '', '   ']) {
    for (const samples of [
      [row(0, { unit }), row(1435, { unit, equity: '110' })],
      [row(0), row(1435, { unit, equity: '110' })],
      [row(0, { unit }), row(1435, { equity: '110' })],
      [row(0), row(60, { unit }), row(1435, { equity: '110' })],
    ]) {
      const [daily] = report(samples);
      assert.equal(daily.unit, U);
      for (const field of ['equity_start', 'equity_end', 'equity_change', 'equity_change_pct', 'unrealized_pnl_end', 'realized_pnl', 'fees']) assert.equal(daily[field], U, field);
      assert.match(daily.data_quality, /unit missing or blank/);
    }
  }
});

test('interactive Daily sorting orders every decimal digit through the real DataTable', async () => {
  const browser = new Window({ url: 'https://fixture.invalid/' });
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : name === 'IS_REACT_ACT_ENVIRONMENT' ? true : browser[name], configurable: true });
  const { createRoot } = await import('react-dom/client');
  const container = browser.document.createElement('div');
  browser.document.body.append(container);
  const mounted = createRoot(container);
  try {
    const { load } = frontendModules({}, { 'v5/V5Money.tsx': ['reportColumns'] });
    const { reportColumns } = load('v5/V5Money.tsx');
    const { DataTable } = load('features/quant-ops/kit/DataTable.tsx');
    const moneyIds = ['equity_start', 'equity_end', 'equity_change', 'equity_change_pct', 'equity_first_observed', 'equity_last_observed', 'realized_pnl', 'fees', 'unrealized_pnl_end', 'buys', 'sells', 'fills', 'cash_end', 'held_value_end'];
    // Independently listed exact numerical order. parseInt/Number lose the
    // discriminating integer/fraction digits in these cases.
    const ascending = ['-999999999999999999', '-999999999999999998', '-0.2', '-0.11', '0', '0.000000000000000000000000000001', '0.000000000000000000000000000002', '0.11', '0.2', '999999999999999998', '999999999999999999'];
    const values = [...ascending].reverse();
    values.splice(3, 0, U);
    const fixtures = values.map((value, index) => ({ date: `case-${index}`, bot: 'v5', ...Object.fromEntries(moneyIds.map(id => [id, value])) }));
    await act(async () => mounted.render(React.createElement(DataTable, { rows: fixtures, columns: reportColumns, rowId: item => item.date, label: 'Daily exact sorting', pageSize: 30 })));
    for (const id of moneyIds) {
      const index = reportColumns.findIndex(column => column.id === id);
      const button = container.querySelectorAll('thead th > button')[index];
      assert.ok(button, `real header for ${id}`);
      await act(async () => button.click());
      assert.equal(button.closest('th').getAttribute('aria-sort'), 'ascending', id);
      const shown = () => [...container.querySelectorAll('tbody tr')].map(tr => tr.children[index].textContent);
      assert.deepEqual(shown(), [...ascending, U], `${id} ascending`);
      await act(async () => button.click());
      assert.equal(button.closest('th').getAttribute('aria-sort'), 'descending', id);
      assert.deepEqual(shown(), [...ascending].reverse().concat(U), `${id} descending`);
    }
  } finally {
    await act(async () => mounted.unmount());
    await browser.happyDOM.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

function renderMoney({ daily, daily_report }) {
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-money'
      ? { data: { rows: [], daily, daily_report, sampler: false, range: '7d' } }
      : { data: undefined } },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
  });
  return renderToStaticMarkup(React.createElement(load('v5/V5Money.tsx').V5Money));
}

test('Money page has one Day by day table: the restore-aware report, with the legacy daily values gone', () => {
  const daily_report = report([row(0), gap(15, 'wallet: stale'), row(1435, { equity: '110' })]);
  const daily = [{
    day, samples: 3, gaps: 1, valid: 2, equity_valid: 2,
    equity_start: '100', equity_end: '110', equity_change: '10', realized_change: '2',
    first_at_ms: day, last_at_ms: day + 1435 * 60_000,
  }];
  const window = new Window();
  try {
    window.document.body.innerHTML = renderMoney({ daily, daily_report });
    const sections = [...window.document.querySelectorAll('.v5m-section')];
    const title = section => section.querySelector('h2')?.textContent;
    const dayIndexes = sections.map((section, index) => title(section) === 'Day by day' ? index : -1).filter(index => index >= 0);
    assert.equal(dayIndexes.length, 1);
    assert.equal(sections.some(section => /^Daily report/.test(title(section))), false);
    const section = sections[dayIndexes[0]];
    assert.equal(section.querySelectorAll('table').length, 1);
    assert.doesNotMatch(section.textContent, /Closed-trade profit|\+2\.00/);
    const [v5] = [...section.querySelectorAll('tbody tr')].filter(tr => tr.textContent.includes('V5'));
    assert.ok(v5.textContent.includes('110'));
    assert.match(v5.textContent, /UNAVAILABLE/);
    assert.match(v5.textContent, /restore-aware accounting lineage/);
  } finally {
    window.close();
  }
});

test('Money page shows the empty state without a placeholder report table', () => {
  const html = renderMoney({ daily: [], daily_report: report([]) });
  assert.match(html, /No samples in the report window\./);
  assert.doesNotMatch(html, /<table/);
});

test('CLI leaves existing markdown untouched and no lone JSON when the second output already exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condor-daily-collision-'));
  const source = path.join(dir, 'samples.jsonl');
  const markdown = path.join(dir, 'daily-money-2026-11-14.md');
  fs.writeFileSync(markdown, 'prior export');
  const result = python(['-m', 'condor.v5.daily_money_report', '--input', source, '--output-dir', dir, '--day', '2026-11-14']);
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(markdown, 'utf8'), 'prior export');
  assert.equal(fs.existsSync(path.join(dir, 'daily-money-2026-11-14.json')), false);
});


test('report coverage column says it counts slots with values, not samples, and withheld cells carry the reason', () => {
  const daily_report = report([row(0), row(1435)]);
  const window = new Window();
  try {
    window.document.body.innerHTML = renderMoney({ daily: [], daily_report });
    const section = [...window.document.querySelectorAll('.v5m-section')].find(item => item.querySelector('h2')?.textContent === 'Day by day');
    assert.ok(section);
    const headers = [...section.querySelectorAll('th')].map(cell => cell.textContent);
    assert.ok(headers.some(text => text.includes('Slots with values')), 'coverage column header');
    assert.ok(!headers.some(text => text.includes('Day with values') || text.includes('Samples recorded')), 'old labels removed from the report');
    const v5 = [...section.querySelectorAll('tbody tr')].find(tr => tr.textContent.includes('V5'));
    const tips = [...v5.querySelectorAll('td')].map(cell => cell.getAttribute('title') ?? '');
    assert.ok(tips.filter(text => /owner provides neither restore-aware accounting lineage/.test(text)).length >= 2, 'realized PnL and fees explain the withholding');
  } finally {
    window.close();
  }
});

test('Day by day shows observed first and last equity, with their times, when both boundary samples are gaps', () => {
  const daily_report = report([gap(0, 'wallet: stale'), row(10, { equity: '100.5' }), row(1430, { equity: '99.25' }), gap(1435, 'accounting: stale')]);
  const window = new Window();
  try {
    window.document.body.innerHTML = renderMoney({ daily: [], daily_report });
    const section = [...window.document.querySelectorAll('.v5m-section')].find(item => item.querySelector('h2')?.textContent === 'Day by day');
    const headers = [...section.querySelectorAll('thead th')].map(cell => cell.textContent.trim());
    const column = name => headers.findIndex(text => text.startsWith(name));
    for (const name of ['Start equity', 'End equity', 'First equity observed', 'Last equity observed']) assert.ok(column(name) >= 0, name);
    const rows = [...section.querySelectorAll('tbody tr')];
    const v5 = rows.find(tr => tr.textContent.includes('V5')).children, helm = rows.find(tr => tr.textContent.includes('HELM')).children;
    assert.equal(v5[column('Start equity')].textContent, U);
    assert.equal(v5[column('End equity')].textContent, U);
    assert.equal(v5[column('First equity observed')].textContent, '100.5');
    assert.equal(v5[column('First equity observed')].getAttribute('title'), 'observed at 2026-11-14 00:10:00.000Z');
    assert.equal(v5[column('Last equity observed')].textContent, '99.25');
    assert.equal(v5[column('Last equity observed')].getAttribute('title'), 'observed at 2026-11-14 23:50:00.000Z');
    assert.equal(helm[column('First equity observed')].textContent, U);
    assert.match(helm[column('Last equity observed')].getAttribute('title'), /no sample with equity/);
  } finally {
    window.close();
  }
});

test('Day by day CSV preserves exact equity and exports its observation times and displayed coverage', async t => {
  const [v5, helm] = report([gap(0, 'wallet: stale'), row(10, { equity: '100.5' }),
    ...Array.from({ length: 142 }, (_, index) => row(15 + index * 5)),
    row(1430, { equity: '99.250000000000000000000000000001' }), gap(1435, 'accounting: stale')]);
  // An older daily_report can have valid boundary equity but no observed-equity fields.
  const [older] = report([row(-1440), row(-5, { equity: '110' })], day - dayMs, day);
  for (const key of Object.keys(older).filter(key => key.includes('_observed'))) delete older[key];
  const rows = [v5, helm, older];
  const { V5Money } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => ({
      data: queryKey[0] === 'v5-money' ? { rows: [], daily_report: rows, sampler: false, range: '7d' } : undefined,
    }) },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
  }).load('v5/V5Money.tsx');
  const browser = new Window({ url: 'https://fixture.invalid/' });
  const globals = { window: browser, document: browser.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import('react-dom/client');
  const mounted = createRoot(browser.document.body);
  let exported;
  t.mock.method(URL, 'createObjectURL', blob => { exported = blob; return 'blob:daily-report'; });
  t.mock.method(browser.HTMLAnchorElement.prototype, 'click', () => {});
  try {
    await act(async () => mounted.render(React.createElement(V5Money)));
    const table = browser.document.querySelector('[aria-label="Day by day"] table');
    const headers = [...table.querySelectorAll('thead th')].map(cell => cell.querySelector('button').textContent.trim());
    const column = name => headers.findIndex(header => header.startsWith(name));
    const oldCells = [...table.querySelectorAll('tbody tr')].find(item => item.textContent.includes(older.date)).children;
    for (const name of ['First equity observed', 'Last equity observed']) {
      assert.equal(oldCells[column(name)].textContent, U);
      assert.equal(oldCells[column(name)].title, 'Observed equity was not included in this report.');
    }

    [...table.closest('.q-dt').querySelectorAll('button')].find(button => button.textContent === 'Export CSV').click();
    const [header, gapRow, helmRow, olderRow] = (await exported.text()).split('\n');
    const expected = 'Start equity,End equity,Equity change,Change %,First equity observed,Last equity observed,Realized PnL,Fees';
    const start = header.split(',').indexOf('Start equity');
    assert.ok(header.includes(expected));
    assert.deepEqual(gapRow.split(',').slice(start, start + 8),
      [U, U, U, U, '100.5', '99.250000000000000000000000000001', U, U]);
    assert.deepEqual(olderRow.split(',').slice(start + 4, start + 8), [U, U, U, U]);
    const csvValue = (line, name) => line.split(',')[header.split(',').indexOf(name)];
    for (const [name, time] of [
      ['First', '2026-11-14 00:10:00.000Z'], ['Last', '2026-11-14 23:50:00.000Z'],
    ]) {
      assert.equal(csvValue(gapRow, `${name} equity observed at (UTC)`), time);
      assert.equal(csvValue(olderRow, `${name} equity observed at (UTC)`), U);
      assert.equal(csvValue(helmRow, `${name} equity observed at (UTC)`), U);
    }
    assert.equal(csvValue(gapRow, 'First sample (UTC)'), '2026-11-14 00:00:00.000Z');
    assert.equal(csvValue(gapRow, 'Last sample (UTC)'), '2026-11-14 23:55:00.000Z');
    assert.equal(csvValue(gapRow, 'Slots with values'), '50%');
  } finally {
    await act(async () => mounted.unmount());
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('the sort/filter hint appears only when the table is shown', () => {
  assert.doesNotMatch(renderMoney({ daily: [], daily_report: report([]) }), /sort or filter any column/);
  assert.match(renderMoney({ daily: [], daily_report: report([row(0)]) }), /sort or filter any column/);
});
