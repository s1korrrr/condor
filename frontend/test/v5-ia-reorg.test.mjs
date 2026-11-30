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
  const details = document.querySelector('details[aria-label="Owner journal evidence condition"]');
  assert.ok(details);
  assert.equal(details.querySelectorAll('summary').length, 1);
  assert.equal(details.querySelector('summary').textContent, 'V5 paper journal evidence held · chain 4,096 / 4,096 segments · native execution continues · Details');
  const text = details.textContent;
  for (const fact of ['OWNER_JOURNAL_SEGMENT_CAPACITY', 'segment_capacity', 'Owner status: stale', 'Retained snapshot · stale', 'journal_evidence_held: true', 'native_execution_continues: true', '123 / 536870912 bytes', '4096 / 4096 segments', 'No dashboard action can archive evidence or activate trading.']) assert.ok(text.includes(fact), fact);
  assert.equal(details.querySelector('h2') === null, true, 'no section heading inside the compact notice');
});

test('compact journal notice says unavailable for every value the owner did not report', () => {
  const document = journal({ state: 'degraded', reason: 'OWNER_JOURNAL_EXCEEDED', data: {} }, true);
  const summary = document.querySelector('summary').textContent;
  assert.equal(summary, 'V5 paper journal evidence: held state unavailable · chain unavailable · native execution unavailable · Details');
  assert.ok(document.querySelector('details').textContent.includes('journal_evidence_held: unavailable'));
  assert.ok(document.querySelector('details').textContent.includes('Active chain: Unavailable'));
});

test('without compact the owner condition keeps its full section form', () => {
  const document = journal(held, false);
  assert.equal(document.querySelector('details') === null, true, 'full form has no details');
  assert.equal(document.querySelector('section[role="alert"] h2').textContent, 'Paper journal evidence held');
});

function overview() {
  const money = { data: { rows: [{ bot: 'v5', at_ms: now - 60_000, equity: '199057.11', realized: '114.13', initial_funding: '200000' }] } };
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-money' ? money : { isPending: true, data: undefined } },
    './V5Money': { readMoney() {}, V5Money: () => React.createElement('section', { 'data-money': 'tiles' }, React.createElement('div', { className: 'v5m-stat' }, 'Wallet equity')) },
    './V5Helm': { readHelm() {} },
    './useHelmClock': { useHelmClock: () => ({ nowS: now / 1000 }) },
    './AgentConclusions': { AgentConclusions: () => null },
    './V5PauseNotice': { V5PauseNotice: () => React.createElement('p', { 'data-pause': 'notice' }, 'pause') },
  });
  return dom(renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(load('v5/V5Overview.tsx').V5Overview))));
}

test('Overview: three status cards in one row; no V5 money tile above the Money view', () => {
  const document = overview();
  const row = document.querySelector('.v5m-row');
  assert.ok(row.classList.contains('v5m-row--three'));
  assert.deepEqual([...row.querySelectorAll(':scope > article h3')].map(h => h.textContent), ['V5 paper bot', 'Helm paper bot', 'System']);
  assert.equal(row.querySelectorAll('.v5m-stat').length, 0);
  assert.doesNotMatch(row.textContent, /Wallet equity|Since start|Profit from closed trades|Coins still held/);
  // The only equity tile is the embedded Money view, after the cards.
  const tiles = [...document.querySelectorAll('.v5m-stat')];
  assert.equal(tiles.length, 1);
  assert.ok(row.compareDocumentPosition(tiles[0]) & 4);
});

test('Overview: V5 card shows the newest sample time and links to positions; System card links to checks', () => {
  const document = overview();
  const [v5, , system] = document.querySelectorAll('.v5m-row > article');
  assert.ok(v5.querySelector('[data-pause="notice"]'));
  assert.match(v5.textContent, /Newest money sample 2026-11-30 11:59:00\.000Z\./);
  assert.equal([...v5.querySelectorAll('a')].find(a => a.textContent === 'Positions, trades and controls →').getAttribute('href'), '/bots');
  assert.equal([...system.querySelectorAll('a')].find(a => a.textContent === 'Services, checks and alerts →').getAttribute('href'), '/system/checks');
});
