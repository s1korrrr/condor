// Organization decision (S6, 30 Nov): six menu groups with Helm top-level, one-line journal notice with the full facts
// folded inside, and an Overview whose V5 card does not repeat the Money tiles. Layout only: no owner fact changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { Window } from 'happy-dom';
import { frontendModules } from './helpers/frontend-module.mjs';

const now = Date.UTC(2026, 10, 30, 12, 0, 0);
const dom = html => { const window = new Window(); window.document.body.innerHTML = html; return window.document; };

function shell(pathname) {
  const { load } = frontendModules({
    '@tanstack/react-query': { useQueryClient: () => ({ invalidateQueries() {} }), useQuery: () => ({ data: { readiness: { paper_owner: { bot_name: 'fixture', mode: 'PAPER' } } } }) },
    '@/hooks/useTheme': { useTheme: () => ({ theme: 'dark', toggleTheme() {} }) },
    '@/lib/auth': { useAuth: () => ({ logout() {} }) },
    './usePaperClock': { usePaperClock: () => now },
  });
  return dom(renderToStaticMarkup(React.createElement(MemoryRouter, { initialEntries: [pathname] }, React.createElement(load('v5/V5AppShell.tsx').V5AppShell, null, React.createElement('h1', null, 'Page content')))));
}

test('main navigation has six groups in order, Helm is top-level, Wallet sits under V5', () => {
  const document = shell('/');
  const links = [...document.querySelector('[aria-label="Main navigation"]').querySelectorAll('a')];
  assert.deepEqual(links.map(link => [link.textContent, link.getAttribute('href')]), [
    ['Overview', '/'], ['V5', '/bots'], ['Helm', '/helm'], ['Market', '/market'], ['System', '/system/checks'], ['Research', '/research'],
  ]);
});

for (const [path, group, subPages, heading] of [
  ['/', 'Overview', null, 'Overview'],
  ['/bots', 'V5', [['Bot', '/bots'], ['Wallet', '/capital']], 'Bot'],
  ['/capital', 'V5', [['Bot', '/bots'], ['Wallet', '/capital']], 'Wallet'],
  ['/helm', 'Helm', null, 'Helm'],
]) {
  test(`${path}: active group ${group}, sub-row ${subPages ? 'Bot / Wallet' : 'absent'}, heading ${heading}`, () => {
    const document = shell(path);
    assert.equal(document.querySelector('[aria-label="Main navigation"] [aria-current="page"]').textContent, group);
    const sub = document.querySelector(`[aria-label="${group} pages"]`);
    // Compare booleans, never DOM nodes: a failing assert on a happy-dom node makes node:test inspect the whole
    // Window graph (38 GiB on razer, 30 Nov).
    if (!subPages) assert.equal(sub === null, true, `no ${group} sub-row`);
    else {
      assert.deepEqual([...sub.querySelectorAll('a')].map(link => [link.textContent, link.getAttribute('href')]), subPages);
      assert.equal(sub.querySelectorAll('[aria-current="page"]').length, 1);
      assert.equal(sub.querySelector('[aria-current="page"]').textContent, heading);
    }
    assert.equal(document.querySelector('.v5-shell-route').textContent, heading);
  });
}

const { OwnerJournalCondition } = frontendModules().load('v5/OwnerJournalCondition.tsx');
const journal = (status, compact) => dom(renderToStaticMarkup(React.createElement(OwnerJournalCondition, { status, snapshotLabel: 'Retained snapshot · stale', compact })));
const held = { state: 'stale', reason: 'OWNER_JOURNAL_SEGMENT_CAPACITY', data: { journal_budget: { state: 'segment_capacity', journal_evidence_held: true, native_execution_continues: true, post_transition_bytes: 123, limit_bytes: 536870912, legacy_segment_count: 3796, post_transition_segment_count: 300, reader_segment_limit: 4096 } } };

test('compact journal notice is one summary line; every owner fact is inside the same details', () => {
  const document = journal(held, true);
  // The alert role sits on a wrapper; <details> keeps its native disclosure role (ARIA in HTML).
  const alert = document.querySelector('[role="alert"][aria-label="Owner journal evidence condition"]');
  assert.equal(alert !== null && alert.tagName === 'DIV', true, 'alert wrapper is a div');
  assert.equal(alert.querySelectorAll('details').length, 1);
  const details = alert.querySelector('details');
  assert.equal(details.hasAttribute('role'), false, 'details keeps its native role');
  assert.equal(details.querySelectorAll('summary').length, 1);
  const summary = details.querySelector('summary').textContent;
  // Closed, the summary still names the owner's reason and the snapshot (retained, stale): never read as current.
  for (const part of ['OWNER_JOURNAL_SEGMENT_CAPACITY', 'segment_capacity', 'V5 paper journal evidence held', 'chain 4,096 / 4,096 segments', 'native execution continues', 'as reported in Retained snapshot · stale, not current proof', 'Details']) assert.equal(summary.includes(part), true, part);
  const text = details.textContent;
  for (const fact of ['OWNER_JOURNAL_SEGMENT_CAPACITY', 'segment_capacity', 'Owner status: stale', 'Retained snapshot · stale', 'journal_evidence_held: true', 'native_execution_continues: true', '123 / 536870912 bytes', '4096 / 4096 segments', 'No dashboard action can archive evidence or activate trading.']) assert.equal(text.includes(fact), true, fact);
  assert.equal(details.querySelector('h2') === null, true, 'no section heading inside the compact notice');
});

test('compact journal notice keeps a confirmed owner fault visible and says unavailable for every unreported value', () => {
  const document = journal({ state: 'degraded', reason: 'OWNER_JOURNAL_EXCEEDED', data: {} }, true);
  const summary = document.querySelector('summary').textContent;
  for (const part of ['OWNER_JOURNAL_EXCEEDED', 'exceeded', 'V5 paper journal evidence: held state unavailable', 'chain unavailable', 'native execution unavailable', 'as reported in Retained snapshot · stale, not current proof']) assert.equal(summary.includes(part), true, part);
  assert.equal(document.querySelector('details').textContent.includes('journal_evidence_held: unavailable'), true);
  assert.equal(document.querySelector('details').textContent.includes('Active chain: Unavailable'), true);
});

for (const [name, status, parts] of [
  ['budget state with no reason code', { state: 'available', reason: null, data: { journal_budget: { state: 'exceeded', journal_evidence_held: false }, operations: { reason: 'observation_journal_exceeded' } } }, ['Owner journal condition', 'exceeded', 'observation_journal_exceeded', 'V5 paper journal evidence not held']],
  ['budget state under a generic section reason', { state: 'stale', reason: 'OWNER_SECTION_STALE', data: { journal_budget: { state: 'exceeded' } } }, ['OWNER_SECTION_STALE', 'exceeded']],
  ['operations stale reason only', { state: 'degraded', reason: null, data: { operations: { stale_reason: 'observation_journal_exceeded' } } }, ['Owner journal condition', 'exceeded', 'observation_journal_exceeded']],
]) {
  test(`compact journal notice keeps the resolved journal condition visible: ${name}`, () => {
    const summary = journal(status, true).querySelector('summary').textContent;
    for (const part of [...parts, 'not current proof']) assert.equal(summary.includes(part), true, part);
  });
}

test('without compact the owner condition keeps its full section form', () => {
  const document = journal(held, false);
  assert.equal(document.querySelector('details') === null, true, 'full form has no details');
  assert.equal(document.querySelector('section[role="alert"] h2').textContent, 'Paper journal evidence held');
});

function overview({ helm = { isPending: true }, elapsedS = 0 } = {}) {
  const money = { data: { rows: [{ bot: 'v5', at_ms: now - 60_000, equity: '199057.11', realized: '114.13', initial_funding: '200000' }] } };
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-money' ? money : queryKey[0] === 'v5-helm'
      ? { dataUpdatedAt: now, ...helm } : { isPending: true } },
    './V5Money': { readMoney() {}, V5Money: () => React.createElement('section', { 'data-money': 'tiles' }, React.createElement('div', { className: 'v5m-stat' }, 'Wallet equity')) },
    './V5Helm': { readHelm() {} },
    './usePaperClock': { usePaperClock: () => now + elapsedS * 1000 },
    './AgentConclusions': { AgentConclusions: () => null },
    './V5PauseNotice': { V5PauseNotice: () => React.createElement('p', { 'data-pause': 'notice' }, 'pause') },
  });
  return dom(renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(load('v5/V5Overview.tsx').V5Overview))));
}

test('Overview: three status cards in one row; no V5 money tile above the Money view', () => {
  const document = overview();
  const row = document.querySelector('.v5m-row');
  assert.equal(row.classList.contains('v5m-row--three'), true);
  assert.deepEqual([...row.querySelectorAll(':scope > article h3')].map(h => h.textContent), ['V5 paper bot', 'Helm paper bot', 'System']);
  assert.equal(row.querySelectorAll('.v5m-stat').length, 0);
  assert.doesNotMatch(row.textContent, /Wallet equity|Since start|Profit from closed trades|Coins still held/);
  // The only equity tile is the embedded Money view, after the cards.
  const tiles = [...document.querySelectorAll('.v5m-stat')];
  assert.equal(tiles.length, 1);
  assert.equal(Boolean(row.compareDocumentPosition(tiles[0]) & 4), true);
});

test('Overview: V5 card shows the newest sample time and links to positions; System card links to checks', () => {
  const document = overview();
  const [v5, , system] = document.querySelectorAll('.v5m-row > article');
  assert.equal(v5.querySelector('[data-pause="notice"]') !== null, true);
  assert.match(v5.textContent, /Newest money sample 2026-11-30 11:59:00\.000Z\./);
  assert.equal([...v5.querySelectorAll('a')].find(a => a.textContent === 'Positions, trades and controls status →').getAttribute('href'), '/bots');
  assert.equal([...system.querySelectorAll('a')].find(a => a.textContent === 'Services, checks and alerts →').getAttribute('href'), '/system/checks');
});

test('Overview links to the report history, lineage and release evidence', () => {
  const document = overview();
  const links = [...document.querySelectorAll('section[aria-labelledby="workflow-heading"] a')].map(link => link.getAttribute('href'));
  assert.deepEqual(links, ['/system/data-feeds', '/bots', '/system/readiness', '/decision-lineage', '/agents/decisions']);
});

test('Overview withholds the effective mandate end when the Helm snapshot ages out', () => {
  const helm = { data: { state: 'FRESH', status: {
    age_s: 25, generated_at: now / 1000 - 25, ready: true, gates: [{ gate: 'ready' }],
    symbols: [], mandate: { effective_until_ms: now + 60_000 },
  } } };
  const card = document => document.querySelectorAll('.v5-ops-status-card')[1].textContent;
  assert.match(card(overview({ helm })), /Effective mandate end/);
  const stale = card(overview({ helm, elapsedS: 6 }));
  assert.match(stale, /current state unknown/);
  assert.doesNotMatch(stale, /Effective mandate end|entry gate ready/);
});

// Money, rendered with the range fixed by overriding useState's "7d" initial value; the money read is served by query key
// only, so a second read or a 24h key fails the test (no reliance on hook call order).
function money({ range, read }) {
  const keys = [], charts = [];
  const { load } = frontendModules({
    react: { ...React, useState: initial => initial === '7d' ? [range, () => {}] : React.useState(initial) },
    '@tanstack/react-query': { useQuery: ({ queryKey }) => {
      if (queryKey[0] !== 'v5-money') return { data: undefined };
      keys.push(queryKey.join(':'));
      if (queryKey.join(':') !== 'v5-money:7d') throw new Error(`unexpected money read ${queryKey.join(':')}`);
      return read;
    } },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: props => { charts.push(props); return null; } },
    '@/features/quant-ops/kit/DataTable': { DataTable: () => null },
    './usePaperClock': { usePaperClock: () => now },
  });
  const document = dom(renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(load('v5/V5Money.tsx').V5Money))));
  return { document, keys, charts };
}
const hour = 3_600_000;
const record = { now_ms: now, daily: [], range: '7d', sampler: true, rows: [
  { bot: 'v5', unit: 'USDC', at_ms: now - 25 * hour, equity: '111', realized: '4', initial_funding: '100' },
  { bot: 'v5', unit: 'USDC', at_ms: now - 2 * hour, equity: '120', realized: '5', initial_funding: '100' },
  { bot: 'v5', at_ms: now - hour, gap: 'wallet_degraded' },
] };

test('24h selected: one 7-day read; the charts keep the last 24 h; tiles and the gap note use the whole record', () => {
  const { document, keys, charts } = money({ range: '24h', read: { data: record, isPending: false, isError: false } });
  assert.deepEqual(keys, ['v5-money:7d'], 'exactly one money read, the 7-day key');
  // The 7-day comparison follows the selected range: 24h asks to pick 7d, never claims too few samples.
  const compare = [...document.querySelectorAll('.v5m-stat')].find(stat => stat.firstElementChild.textContent.startsWith('V5 wallet equity'));
  assert.equal(compare.querySelector('small').textContent, 'pick 7d to compare');
  const equity = charts.find(chart => chart.ariaLabel === 'V5 wallet equity over time').series[0].points;
  const valued = equity.filter(point => point.value !== null).map(point => point.time);
  assert.deepEqual(valued, [now - 2 * hour]);
  assert.equal(equity.every(point => point.time >= now - 24 * hour), true);
  const tile = [...document.querySelectorAll('.v5m-stat')].find(stat => stat.firstElementChild.textContent.startsWith('Wallet equity'));
  assert.match(tile.querySelector('strong').textContent, /120\.00/);
  assert.equal([...document.querySelectorAll('[role="note"]')].some(note => note.textContent.includes('is a gap: wallet_degraded')), true);
});

test('7d selected: the charts keep every row of the same read', () => {
  const { keys, charts } = money({ range: '7d', read: { data: record, isPending: false, isError: false } });
  assert.deepEqual(keys, ['v5-money:7d'], 'exactly one money read, the 7-day key');
  const equity = charts.find(chart => chart.ariaLabel === 'V5 wallet equity over time').series[0].points;
  assert.deepEqual(equity.filter(point => point.value !== null).map(point => point.time), [now - 25 * hour, now - 2 * hour]);
});

test('a failed money read shows nothing older, even when the previous data is still held', () => {
  const { document } = money({ range: '24h', read: { data: record, isPending: false, isError: true, error: new Error('Money read failed (HTTP 503)') } });
  assert.equal([...document.querySelectorAll('[role="alert"]')].some(alert => alert.textContent === 'Money read failed (HTTP 503). Nothing older is shown.'), true);
  assert.equal(document.querySelectorAll('.v5m-stat').length, 0);
  assert.equal(document.body.textContent.includes('120.00'), false);
});
