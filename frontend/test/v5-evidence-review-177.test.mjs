// Regression tests for the review of condor PR #177 (V5/Helm evidence view), blockers 1-13. Each test names its blocker.
// Rule under test: the dashboard never shows zero, blank, green, "filled", "ready", "current" or "completed" for data that
// is missing, stale, failed, retained, partial or only a paper receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { Window } from 'happy-dom';
import { frontendModules } from './helpers/frontend-module.mjs';

const browser = new Window({ url: 'https://fixture.invalid/' });
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver']) {
  Object.defineProperty(globalThis, name, { value: name === 'window' ? browser : browser[name], configurable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import('react-dom/client');

const now = 1797000000000;
const expiredReport = { task_id: 'source_quality', effect: 'NONE', record: { request_id: 'req', result: { status: 'ACCEPTED', requested_at_ms: now - 60000, received_at_ms: now - 50000, expires_at_ms: now - 1000, advice: { assessment: 'OLD_ADVICE' } } } };
const helm = { data: { state: 'STALE', reason: 'HELM_STATUS_STALE', status: { symbols: [{ pair: 'BTC-USDC', status: 'oldStatus' }] } }, dataUpdatedAt: now };
const history = { isError: true, error: new Error('failed task history') };
const pageOf = (executors = { rows: [], published: 0, complete: true }) => ({ state: 'FRESH', executors });
let reports = [expiredReport];
let pages = [pageOf()];

const { load } = frontendModules({
  '@tanstack/react-query': {
    useQuery: ({ queryKey }) => queryKey[0] === 'v5-helm' ? helm : queryKey[0] === 'v5-advisor-history' ? history : { dataUpdatedAt: now },
    useQueries: () => [0, 1, 2].map(index => ({ data: { records: index === 0 ? reports : [] }, isSuccess: true })),
    useInfiniteQuery: () => ({ data: { pages }, dataUpdatedAt: now }),
  },
  './V5Helm': {}, './usePaperObservation': { usePaperObservation: () => ({ reads: [], dataUpdatedAt: now }) }, './V5PauseNotice': { V5PauseNotice: () => null },
  './usePaperClock': { usePaperClock: () => now }, './workspace-read': {}, './api': { v5Api: {} },
});
const render = (component, props = {}) => renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(component, props)));
const decisions = () => render(load('v5/V5Decisions.tsx').V5Decisions);
const records = load('v5/decision-records.ts');
const drawerOf = record => render(load('v5/EvidenceDrawer.tsx').EvidenceDrawer, { record, position: 0, count: 1, readAtMs: now });

// --- 1: readiness ----------------------------------------------------------------------------------------------------

const freshStatus = (evidence) => ({ state: 'FRESH', status: { age_s: 0, generated_at: now / 1000, ready: true, gates: [{ gate: 'ready' }], symbols: [], reasons: [], ...(evidence ? { evidence } : {}) } });
const overview = () => render(load('v5/V5Overview.tsx').V5Overview);
const readyBadge = 'data-state="ok" data-badge="readiness"';

test('blocker 1: a failed Helm refresh demotes the retained ready badge', () => {
  Object.assign(helm, { isError: true, error: new Error('refresh failed'), errorUpdatedAt: now, data: freshStatus() });
  const html = overview();
  assert.equal(html.includes(readyBadge), false);
  assert.match(html, /Retained, not current/);
  assert.match(html, /refresh failed/);
  assert.doesNotMatch(html, /data-state="ok" data-badge="process"/);
});

test('blocker 1: incomplete native risk cannot be ready', () => {
  Object.assign(helm, { isError: false, error: undefined, data: freshStatus({ risk_detail: { complete: false }, liquidity: { pairs: [], stale_inputs: 0 } }) });
  const html = overview();
  assert.equal(html.includes(readyBadge), false);
  assert.match(html, /native risk detail is incomplete/);
});

test('blocker 1: stale inputs cannot be ready', () => {
  Object.assign(helm, { isError: false, error: undefined, data: freshStatus({ risk_detail: { complete: true }, liquidity: { pairs: [], stale_inputs: 2 } }) });
  const html = overview();
  assert.equal(html.includes(readyBadge), false);
  assert.match(html, /2 stale liquidity input/);
});

test('blocker 1: a fresh complete response with no stale input is still ready (control)', () => {
  Object.assign(helm, { isError: false, error: undefined, data: freshStatus({ risk_detail: { complete: true }, liquidity: { pairs: [], stale_inputs: 0 } }) });
  assert.equal(overview().includes(readyBadge), true);
});

// --- 2: stale snapshots ----------------------------------------------------------------------------------------------

test('blocker 2: a STALE Helm status is labelled stale with a warning, never "Current snapshots"', () => {
  Object.assign(helm, { isError: false, error: undefined, data: { state: 'STALE', reason: 'HELM_STATUS_STALE', status: { symbols: [{ pair: 'BTC-USDC', status: 'oldStatus' }] } } });
  const html = decisions();
  assert.doesNotMatch(html, /Current snapshots/);
  assert.match(html, /Last published snapshots · stale, not current/);
  assert.match(html, /HELM_STATUS_STALE/);
  assert.match(html, /oldStatus/);
});

test('blocker 2: a fresh Helm status keeps the current label (control)', () => {
  Object.assign(helm, { isError: false, error: undefined, data: { state: 'FRESH', reason: 'HELM_STATUS_FRESH', status: { generated_at: now / 1000 - 1, age_s: 1, symbols: [{ pair: 'BTC-USDC', status: 'newStatus' }] } } }); // a status that carries its own age
  assert.match(decisions(), /Current snapshots \(not decisions\)/);
});

test('blocker 2: a failed refresh makes even a FRESH status retained', () => {
  Object.assign(helm, { isError: true, error: new Error('boom'), data: { state: 'FRESH', reason: 'HELM_STATUS_FRESH', status: { symbols: [{ pair: 'BTC-USDC', status: 'newStatus' }] } } });
  const html = decisions();
  assert.doesNotMatch(html, /Current snapshots/);
  assert.match(html, /retained, not current/);
  assert.match(html, /refresh failed: boom/);
  Object.assign(helm, { isError: false, error: undefined });
});

// --- 3: expired advice ----------------------------------------------------------------------------------------------

test('blocker 3: an expired ACCEPTED assessment is withheld in Decisions and in its export', () => {
  Object.assign(helm, { isError: false, error: undefined, data: { state: 'FRESH', status: { symbols: [] } } });
  assert.equal(decisions().includes('OLD_ADVICE'), false);
  assert.match(decisions(), /Expired report · values withheld/);
  const built = records.buildRecords({ helmRows: [], refusals: [], acknowledgements: [], reports: [expiredReport], now });
  assert.equal(built.length, 1);
  assert.equal(built[0].withheld, 'expired');
  for (const format of ['csv', 'json']) {
    const exported = records.exportRecords(built, { coverage: 'c', filters: records.NO_FILTERS, cutoffMs: now }, format);
    assert.equal(exported.includes('OLD_ADVICE'), false, format);
    assert.equal(exported.includes('ACCEPTED'), false, format);
  }
  assert.equal(JSON.stringify(built[0].stages).includes('ACCEPTED'), false);
});

test('blocker 3: the rule is the one Report History applies: future and time-invalid reports are withheld too, a historical one is shown', () => {
  const result = extra => ({ task_id: 't', record: { request_id: 'r', result: { status: 'ACCEPTED', requested_at_ms: now - 5000, received_at_ms: now - 4000, advice: { assessment: 'A_OK' }, ...extra } } });
  const withheld = extra => records.reportRecord(result(extra), now, 0).withheld;
  assert.equal(withheld({}), null);
  assert.equal(withheld({ received_at_ms: now + 1000 }), 'future');
  assert.equal(withheld({ received_at_ms: 'garbage' }), 'withheld');
  assert.equal(withheld({ expires_at_ms: now - 1 }), 'expired');
  assert.match(records.reportRecord(result({}), now, 0).outcome, /A_OK/);
  assert.equal(records.reportRecord(result({ received_at_ms: now + 1000 }), now, 0).clockMs, null);
});

// --- 4: which clock --------------------------------------------------------------------------------------------------

test('blocker 4: a request-only time is not reported as "Advisor completed"', () => {
  const record = records.reportRecord({ record: { result: { requested_at_ms: now } } }, now, 0);
  assert.equal(record.clockKind, 'requested');
  assert.match(record.clockBasis, /requested/);
  const html = drawerOf(record);
  assert.equal(/Advisor completed<\/th><td><span title="1797000000000"/.test(html), false);
  assert.match(html, /Advisor requested<\/th><td><span title="1797000000000"/);
  const completed = html.match(/Advisor completed<\/th><td>([\s\S]*?)<\/td>/)[1];
  assert.match(completed, /not published/);
});

test('blocker 4: a completed time is labelled completed and a request time that was published is shown too', () => {
  const record = records.reportRecord({ record: { result: { requested_at_ms: now - 9000, received_at_ms: now - 5000 } } }, now, 0);
  assert.equal(record.clockKind, 'completed');
  const html = drawerOf(record);
  assert.match(html, /Advisor completed<\/th><td><span title="1796999995000"/);
  assert.match(html, /Advisor requested<\/th><td><span title="1796999991000"/); // the fixture published a request time: it is carried
});

test('blocker 4: a request time that was not published is not invented from the completion', () => {
  const record = records.reportRecord({ record: { result: { received_at_ms: now - 5000 } } }, now, 0);
  const html = drawerOf(record);
  assert.match(html, /Advisor completed<\/th><td><span title="1796999995000"/);
  assert.doesNotMatch(html, /Advisor requested<\/th><td><span title/);
  assert.match(html.match(/Advisor requested<\/th><td>([\s\S]*?)<\/td>/)[1], /not published/);
});

// --- 5: failed history -----------------------------------------------------------------------------------------------

test('blocker 5: a failed task history is unavailable with its error, never "0 of 0"', () => {
  const html = render(load('v5/AdvisorRolePanel.tsx').AdvisorRolePanel);
  assert.equal(html.includes('0 of 0 read'), false);
  assert.equal(html.includes('no report in this read'), false);
  assert.match(html, /history unavailable \(failed task history\)/);
  assert.match(html, /role="alert"/);
});

// --- 6: receipt tier -------------------------------------------------------------------------------------------------

test('blocker 6: an expired executor that placed no bid and filled nothing has no execution-receipt tier', () => {
  const record = records.executorRecord({ id: 'E17', submitted: false, close_type: 'EXPIRED', filled_quote: '0' });
  assert.equal(record.fillTier, null);
  const html = drawerOf(record);
  assert.match(html, /Ended before a bid was placed/);
  assert.equal(html.includes('native paper-engine receipt'), false);
  assert.match(html, /No fill, so no execution receipt/);
});

test('blocker 6: zero fill, absent fill and an unsubmitted executor with a number get no tier; a real fill keeps it', () => {
  const tier = row => records.executorRecord({ id: 'E', close_type: 'TAKE_PROFIT', ...row }).fillTier?.tier ?? null;
  assert.equal(tier({ submitted: true, filled_quote: '0' }), null);
  assert.equal(tier({ submitted: true, filled_quote: '0.000' }), null);
  assert.equal(tier({ submitted: true, filled_quote: null }), null);
  assert.equal(tier({ submitted: false, filled_quote: '12' }), null);
  assert.equal(tier({ submitted: true, filled_quote: '12.5' }), 'native_paper_receipt');
  assert.match(records.executorRecord({ id: 'E', submitted: true, filled_quote: null }).fillNote, /not published/);
});

// --- 8: keys ---------------------------------------------------------------------------------------------------------

test('blocker 8: two RESULT_NOT_PUBLISHED reports of one task are two records with two keys', () => {
  const unknown = () => ({ task_id: 'source_quality', status: 'RESULT_NOT_PUBLISHED', effect: 'NONE', record: null });
  assert.notEqual(records.reportRecord(unknown(), now).key, records.reportRecord(unknown(), now).key);
  const built = records.buildRecords({ helmRows: [], refusals: [], acknowledgements: [], reports: [unknown(), unknown()], now });
  assert.equal(built.length, 2);
  assert.notEqual(built[0].key, built[1].key);
  // the keys are stable across rebuilds, so an open drawer keeps its record
  const again = records.buildRecords({ helmRows: [], refusals: [], acknowledgements: [], reports: [unknown(), unknown()], now });
  assert.deepEqual(again.map(item => item.key), built.map(item => item.key));
  assert.match(built[0].outcome, /RESULT_NOT_PUBLISHED/);
});

test('blocker 8: only true duplicates are dropped: one request id read under two histories is one record', () => {
  const sameRequest = { task_id: 'a', record: { request_id: 'same', result: { status: 'ACCEPTED', requested_at_ms: now - 5000, received_at_ms: now - 4000 } } };
  const other = { task_id: 'a', record: { request_id: 'other', result: { status: 'ACCEPTED', requested_at_ms: now - 5000, received_at_ms: now - 4000 } } };
  const built = records.buildRecords({ helmRows: [], refusals: [], acknowledgements: [], reports: [sameRequest, other, { ...sameRequest }], now });
  assert.deepEqual(built.map(item => item.id).sort(), ['other', 'same']);
});

test('blocker 8: two executors without an id at one time are both kept', () => {
  const row = { pair: 'BNB-USDC', opened_at: 1_797_000_000, close_type: 'EXPIRED', submitted: true, filled_quote: '0' };
  const built = records.buildRecords({ helmRows: [row, { ...row }, { ...row, id: 'E1' }, { ...row, id: 'E1' }], refusals: [], acknowledgements: [], reports: [], now });
  assert.equal(built.length, 3);
});

// --- 10: V5 orders and fills -----------------------------------------------------------------------------------------

test('blocker 10: Decisions says V5 orders and fills are not published there, and Fleet does not promise them', () => {
  Object.assign(helm, { isError: false, error: undefined, data: { state: 'FRESH', status: { symbols: [] } } });
  const html = decisions();
  assert.match(html, /V5 orders and fills not published here/);
  Object.assign(helm, { data: freshStatus() });
  const fleet = overview();
  assert.doesNotMatch(fleet, /open orders and fills are on Decisions/);
  assert.match(fleet, /V5 orders and fills are not published on Decisions/);
  assert.doesNotMatch(fs.readFileSync(new URL('../src/v5/V5Overview.tsx', import.meta.url), 'utf8'), /fills are on Decisions/);
});

// --- 11: deadline over the body -------------------------------------------------------------------------------------

test('blocker 11: the deadline still aborts when the headers arrived and the body stalls', async () => {
  let signal;
  const { fetchWithDeadline, RequestTimeoutError } = load('v5/request-policy.ts');
  const response = await fetchWithDeadline('/fixture', {}, 10, async (url, init) => { signal = init.signal; return new Response(new ReadableStream({ start() {} })); });
  const read = response.json();
  await assert.rejects(read, error => error instanceof RequestTimeoutError || /did not answer/.test(error.message));
  assert.equal(signal.aborted, true);
});

test('blocker 11: a body that arrives in time is returned whole and the timer is released', async () => {
  const { fetchWithDeadline } = load('v5/request-policy.ts');
  const response = await fetchWithDeadline('/fixture', {}, 30, async () => new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }));
  assert.deepEqual(await response.json(), { ok: 1 });
  assert.equal(response.status, 200);
  await new Promise(resolve => setTimeout(resolve, 60)); // a still-armed timer would abort and throw an unhandled rejection here
});

test('blocker 11: the caller cancelling during the body read rejects with the caller\'s abort, not a timeout', async () => {
  const { fetchWithDeadline } = load('v5/request-policy.ts');
  const controller = new AbortController();
  const response = await fetchWithDeadline('/fixture', { signal: controller.signal }, 5000, async () => new Response(new ReadableStream({ start() {} })));
  const read = response.text();
  controller.abort();
  await assert.rejects(read, error => error.name === 'AbortError');
});

// --- 13: focus -------------------------------------------------------------------------------------------------------

test('blocker 13: the first record puts initial focus on an enabled control inside the dialog, not on the disabled Previous', async () => {
  const { EvidenceDrawer } = load('v5/EvidenceDrawer.tsx');
  const record = records.executorRecord({ id: 'E1', pair: 'BTC-USDC', opened_at: 1_797_000_000, close_type: 'TAKE_PROFIT', submitted: true, filled_quote: '3' });
  const container = browser.document.createElement('div');
  browser.document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(EvidenceDrawer, { record, position: 0, count: 2, readAtMs: now, onClose() {}, onStep() {} }))); });
  try {
    const dialog = container.querySelector('[role="dialog"]');
    assert.ok(dialog.contains(browser.document.activeElement), 'focus is inside the dialog');
    assert.notEqual(browser.document.activeElement.textContent, 'Previous');
    assert.equal(browser.document.activeElement.hasAttribute('disabled'), false);
    assert.equal(dialog.getAttribute('tabindex'), '-1');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

// --- round 2: A, F, G, H -----------------------------------------------------------------------------------------------

test('round 2 A: a FRESH read whose age passes the status limit is stale, with the same clock and limit as Fleet', () => {
  Object.assign(helm, { isError: false, error: undefined, dataUpdatedAt: now - 2000, data: { state: 'FRESH', status: { generated_at: now / 1000 - 31, age_s: 29, symbols: [{ pair: 'BTC-USDC', status: 'agedStatus' }] } } });
  try {
    assert.equal(load('v5/useHelmClock.ts').useHelmClock(helm.data, helm.dataUpdatedAt).read.state, 'STALE');
    const html = decisions();
    assert.doesNotMatch(html, /Current snapshots/);
    assert.match(html, /Last published snapshots · stale, not current/);
    assert.match(html, /the read is 31 s old/);
    assert.match(html, /agedStatus/);
    // 29 s old is still current (the limit is the one in useHelmClock, not a second copy)
    Object.assign(helm, { dataUpdatedAt: now, data: { state: 'FRESH', status: { generated_at: now / 1000 - 29, age_s: 29, symbols: [] } } });
    assert.match(decisions(), /Current snapshots/);
  } finally { Object.assign(helm, { dataUpdatedAt: now }); }
});

test('round 2 F: a report that published request, completion and expiry shows all three', () => {
  const record = records.reportRecord({ record: { result: { requested_at_ms: now - 9000, received_at_ms: now - 5000, expires_at_ms: now + 5000 } } }, now, 0);
  assert.deepEqual(record.advisorClocks, { requestedAtMs: now - 9000, completedAtMs: now - 5000, expiresAtMs: now + 5000 });
  const html = drawerOf(record);
  const ledger = html.match(/Advisor requested<\/th>.*?Advisor expires<\/th><td>.*?<\/td>/)[0];
  assert.match(ledger, /1796999991000/);
  assert.match(ledger, /1796999995000/);
  assert.match(ledger, /1797000005000/);
  assert.equal(records.reportRecord({ record: { result: { received_at_ms: now - 5000 } } }, now, 0).advisorClocks.expiresAtMs, null);
});

test('round 2 F: withheld report times stay withheld in the ledger', () => {
  const record = records.reportRecord({ record: { result: { requested_at_ms: now + 5000, received_at_ms: now + 6000 } } }, now, 0);
  assert.equal(record.advisorClocks, null);
  assert.doesNotMatch(drawerOf(record), /title="179700[56]/);
});

test('round 2 G: an owner id can never equal a synthesized key', () => {
  const unpublished = { task_id: 'source_quality', status: 'RESULT_NOT_PUBLISHED', effect: 'NONE', record: null };
  const synthesized = records.reportRecord(unpublished, now, 0).key;
  for (const requestId of [synthesized.replace(/^v5:report:/, ''), synthesized, 'syn:source_quality:x:0', 'id:x']) {
    const identified = { task_id: 'source_quality', status: 'HISTORY', effect: 'NONE', record: { request_id: requestId, result: { status: 'ACCEPTED', received_at_ms: now - 1000 } } };
    const built = records.buildRecords({ reports: [unpublished, identified], helmRows: [], acknowledgements: [], refusals: [], now });
    assert.equal(built.length, 2, requestId);
  }
  const row = { pair: 'BNB-USDC', opened_at: 1_797_000_000, close_type: 'EXPIRED' };
  const orderKey = records.executorRecord(row, 'paper', 0).key;
  const asId = records.executorRecord({ ...row, id: orderKey.replace(/^helm:order:/, '') }, 'paper', 0).key;
  assert.notEqual(asId, orderKey);
});

const goodPage = { state: 'FRESH', executors: { rows: [{ id: 'one', opened_at: now / 1000 }], published: 2, complete: true, next_cursor: 'cursor' } };
const missingPage = { state: 'UNAVAILABLE', reason: 'HELM_STATUS_MISSING', executors: null };

test('round 2 H: a later unavailable executor page is shown as incomplete with its reason and a manual load, not as the end', () => {
  pages = [goodPage, missingPage];
  Object.assign(helm, { isError: false, error: undefined, data: { state: 'FRESH', status: { symbols: [] } } });
  try {
    const html = decisions();
    assert.match(html, /Helm executor history is incomplete: Helm published no executor list \(HELM_STATUS_MISSING\), state UNAVAILABLE/);
    assert.match(html, /not the end of history/);
    assert.match(html, />Load again</);
    assert.match(html, /At least 1 readable/); // coverage says the total is not known
    assert.doesNotMatch(html, /Full window unavailable/);
  } finally { pages = [pageOf()]; }
});

test('round 2 H: a malformed later page is the same failure; a good last page is not', () => {
  pages = [goodPage, { state: 'FRESH', executors: { rows: 'nope', published: 2 } }];
  try { assert.match(decisions(), /rows of this page are malformed/); } finally { pages = [pageOf()]; }
  pages = [goodPage, missingPage, goodPage];
  try { assert.doesNotMatch(decisions(), /Helm executor history is incomplete/); } finally { pages = [pageOf()]; }
});

test('round 2 H: the next cursor after an unusable page is the last usable page\'s, so a manual load repeats the failed read', () => {
  const api = load('v5/evidence-api.ts');
  assert.equal(api.nextExecutorCursor(goodPage, [goodPage]), 'cursor');
  assert.equal(api.nextExecutorCursor(missingPage, [goodPage, missingPage]), 'cursor');
  assert.equal(api.nextExecutorCursor(missingPage, [missingPage]), undefined);
  assert.equal(api.executorPageProblem(goodPage), null);
  assert.match(api.executorPageProblem(missingPage), /HELM_STATUS_MISSING/);
});

test('round 2 H: a 409 shows its reason and is not retried', async () => {
  const before = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 409 });
  try {
    await assert.rejects(load('v5/evidence-api.ts').readExecutorPage('cursor', null, null), error => {
      assert.equal(error.status, 409);
      assert.equal(load('v5/request-policy.ts').shouldRetry(0, error), false);
      return true;
    });
  } finally { globalThis.fetch = before; }
});
