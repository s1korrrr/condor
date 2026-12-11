import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules, paperWorkspaceModules } from './helpers/frontend-module.mjs';
import { operatorPauseGroups, acknowledgementRows } from '../src/v5/operator-pause.ts';
import { v5RailLimits, helmRailLimits } from '../src/v5/risk-limits.ts';
import { buyDecisionFromInfo } from '../src/v5/last-decision.ts';
import { helmCloseWords, helmInputLines, helmStateWords } from '../src/v5/helm-decisions.ts';
import { advisorAttemptNote, agentSilence, retainLastGood, readFailedText, scheduledAgentLines, silentBecauseRefused } from '../src/v5/agent-status.ts';
import { sessionBoundaries } from '../src/v5/money-model.mjs';
import { paperPairObservation } from '../src/v5/policy.ts';

const final3 = Object.fromEntries(['status', 'wallet', 'positions', 'executors', 'fills', 'risk', 'decisions', 'history', 'operations'].map(section => [section, JSON.parse(fs.readFileSync(new URL(`../../tests/fixtures/paper-api-final3/${section}.json`, import.meta.url)))]));
const now = final3.status.read_at_ms;
const CONTROLLERS = Object.keys(final3.risk.data.controllers);

// The live pause and acknowledgement list as the owner API served them on 2026-12-11 (audit C12): 11 pause, 4 resume
// applied and 3 resume_entries rejected because "entry stop changed after the observed sequence".
const PAUSE = { command_id: 'window-pause-51b871be86c14a22', effective_at_ms: 1796124756269, emergency: false, paused: true, reason: 'Journal-cap window: entries stay paused after the cold hold clear' };
function acknowledgements() {
  const applied = (action, index) => ({ action, command_id: `${action}-${index}`, controller_scope: CONTROLLERS, effective_at_ms: 1793524541582 + index * 3_600_000, sequence: 100 + index, status: 'applied', schema: 'rsibot.v5-paper.ack.v1' });
  const rejected = index => ({ action: 'resume_entries', command_id: `journal-cap-release-resume_entries-${index}`, controller_scope: CONTROLLERS, effective_at_ms: null, observed_at_ms: 1794592677125 + index * 7_800, sequence: 2051 + index, status: 'rejected', error: 'entry stop changed after the observed sequence; review the current observation' });
  return [...Array.from({ length: 11 }, (_, index) => applied('pause_entries', index)), ...Array.from({ length: 4 }, (_, index) => applied('resume_entries', 20 + index)), ...[0, 1, 2].map(rejected)];
}
function riskRead() {
  const risk = structuredClone(final3.risk);
  risk.data.controllers = Object.fromEntries(Object.entries(risk.data.controllers).map(([id, controller]) => [id, {
    ...controller,
    operator: { ...PAUSE },
    native: { ...controller.native, complete: true, latched: false, daily_loss_use: '2.1480811000000000000000000', drawdown_use: '273.3154727056504000142846859' },
  }]));
  risk.data.acknowledgements = acknowledgements();
  risk.data.holds = [];
  risk.data.native_entry_holds = [];
  return risk;
}

test('C12: the operator pause shows its reason, start, command id and every acknowledgement', () => {
  const risk = riskRead();
  const groups = operatorPauseGroups(CONTROLLERS.map(id => ({ id, ...risk.data.controllers[id] })));
  assert.equal(groups.length, 1, 'five controllers paused by one command read as one pause');
  assert.deepEqual(groups[0], { controllers: CONTROLLERS, reason: PAUSE.reason, sinceMs: PAUSE.effective_at_ms, commandId: PAUSE.command_id, current: true });
  const acks = acknowledgementRows(risk);
  assert.equal(acks.total, 18);
  assert.equal(acks.rows.filter(row => row.status === 'rejected').length, 3);
  // Newest first; a rejected command with no effective time is dated by when the owner observed it.
  const rejected = acks.rows.find(row => row.status === 'rejected');
  assert.equal(rejected.timeBasis, 'observed');
  assert.match(rejected.error, /entry stop changed after the observed sequence/);
  assert.ok(acks.rows.every((row, index, rows) => index === 0 || (rows[index - 1].atMs ?? -1) >= (row.atMs ?? -1)));
  assert.equal(acknowledgementRows({ data: {} }), null, 'not published is not an empty list');
  assert.deepEqual(acknowledgementRows({ data: { acknowledgements: [] } }), { rows: [], total: 0 });
  // An owner time of 0 is "no time", never 1970.
  assert.equal(acknowledgementRows({ data: { acknowledgements: [{ action: 'pause_entries', command_id: 'x', effective_at_ms: 0, status: 'applied' }] } }).rows[0].atMs, null);
  // An unknown status word is kept verbatim.
  assert.equal(acknowledgementRows({ data: { acknowledgements: [{ action: 'a', command_id: 'x', status: 'quarantined' }] } }).rows[0].status, 'quarantined');
});

test('C12: the Bots page renders the pause details and the acknowledgement table', () => {
  const { load } = paperWorkspaceModules();
  const { PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
  const risk = riskRead();
  const reads = Object.values({ ...final3, risk });
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, { reads, now, reportAt: final3.status.generated_at_ms, heartbeat: 'Fresh', bot: 'meridian_v5_paper' }));
  const panel = html.match(/<section class="paper-section paper-operator-pause"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.match(panel, /Buying is paused by an operator<\/strong> for 5 controllers/);
  assert.match(panel, /Reason<\/dt><dd>Journal-cap window: entries stay paused after the cold hold clear/);
  assert.match(panel, /Paused since<\/dt><dd>2026-12-01 11:32:36\.269 UTC/);
  assert.match(panel, /Command id<\/dt><dd><code>window-pause-51b871be86c14a22<\/code>/);
  assert.match(panel, /18 in total · 3 rejected/);
  for (const id of [0, 1, 2]) assert.match(panel, new RegExp(`journal-cap-release-resume_entries-${id}`), 'every rejected resume is listed');
  assert.match(panel, /entry stop changed after the observed sequence/);
  assert.match(panel, /<code>pause_entries-0<\/code>/, 'the oldest acknowledgement is on the same page');
});

test('C12: nothing is claimed when the owner publishes no reason, time, command id or acknowledgements', () => {
  const groups = operatorPauseGroups([{ id: 'a', operator: { paused: true } }, { id: 'b', operator: { paused: false } }]);
  assert.deepEqual(groups, [{ controllers: ['a'], reason: null, sinceMs: null, commandId: null, current: true }]);
  const { load } = frontendModules({ '@/features/quant-ops/kit/DataTable': { DataTable: () => null } });
  const html = renderToStaticMarkup(React.createElement(load('v5/OperatorPause.tsx').OperatorPausePanel, { groups, risk: { data: {} }, now }));
  assert.match(html, /Reason<\/dt><dd>reason not published/);
  assert.match(html, /start time not published/);
  assert.match(html, /command id not published/);
  assert.match(html, /did not publish its command acknowledgements/);
});

test('C2: the owner decision time is used when published; otherwise the time is the owner source time, never "decided"', () => {
  const owner = buyDecisionFromInfo({ modular_status: 'operator_entry_pause', last_decision: { reason: 'no_rebound', detail: 'rsi 62.4 below the cross', candle_open: 1797003420, at_ms: 1797003482302 } }, 999);
  assert.deepEqual(owner, { status: 'operator_entry_pause', reason: 'no_rebound', detail: 'rsi 62.4 below the cross', candle_open_ms: 1797003420000, event_at_ms: 1797003482302, time_basis: 'decided' });
  const read = buyDecisionFromInfo({ modular_status: 'operator_entry_pause' }, 1797003172416);
  assert.equal(read.time_basis, 'snapshot');
  assert.equal(read.event_at_ms, 1797003172416);
  assert.equal(buyDecisionFromInfo({}, 1), null);
  const positions = { ...final3.positions, completeness: 'complete', data: [] };
  const executors = { ...final3.executors, completeness: 'complete', data: [] };
  const decisionsRead = info => ({ ...final3.decisions, source_at_ms: now, completeness: 'complete', data: { conditions: [], controllers: [{ id: 'bnb', pair: 'BNB-USDC', custom_info: info }] } });
  assert.equal(paperPairObservation('BNB-USDC', positions, executors, decisionsRead({ modular_status: 'x', last_decision: { reason: 'no_rebound', at_ms: now - 5000 } }), now).decision.event_at_ms, now - 5000);
  assert.equal(paperPairObservation('BNB-USDC', positions, executors, decisionsRead({ modular_status: 'x' }), now).decision.time_basis, 'snapshot');
});

test('C2: the position card says "owner source time" and "reason not published" when the owner has no last decision', () => {
  const { PaperPositions } = frontendModules().load('v5/PaperPositions.tsx');
  const row = { ...final3.positions.data[0], trading_pair: 'BNB-USDC', state: 'held_reconciliation', quantity: '0.1', protected_exit: true };
  const positions = { ...final3.positions, completeness: 'complete', data: [row] };
  const render = info => renderToStaticMarkup(React.createElement(PaperPositions, { positions, decisions: { ...final3.decisions, source_at_ms: now, completeness: 'complete', data: { conditions: [], controllers: [{ id: 'bnb', pair: 'BNB-USDC', custom_info: info }] } }, now, asOf: now, valuesAt: now }));
  const without = render({ modular_status: 'operator_entry_pause' });
  assert.match(without, /Buy decision: operator entry pause · reason not published · owner source time \(not the decision time\) [^<]*UTC/i);
  const owned = render({ modular_status: 'operator_entry_pause', last_decision: { reason: 'no_rebound', detail: 'rsi below the cross', candle_open: Math.floor((now - 120_000) / 60_000) * 60, at_ms: now - 4000 } });
  assert.match(owned, /Buy decision: [^<]*· no rebound · rsi below the cross · candle [^<]* · decided [^<]*UTC/i);
  assert.doesNotMatch(owned, /owner source time/);
});

const helmExecutor = (id, pair, status, closeType, opened, extra = {}) => ({ id, pair, state: status, lifecycle: 'managing_fill', submitted: closeType === 'EXPIRED' ? true : null, close_type: closeType, opened_at: opened, closed_at: null, entry_price: '439.58', amount: '0.226809', filled_quote: '0', fees: '0', pnl: '0', active: status === 'RUNNING', ...extra });

test('C6: close types are named in plain words and an unknown code is shown as published', () => {
  assert.equal(helmCloseWords('EXPIRED', false, true), 'Unfilled: the entry bid expired');
  assert.equal(helmCloseWords('TRAILING_STOP', false), 'Sold by the trailing stop');
  assert.equal(helmCloseWords('POSITION_HOLD', false), 'Closed into a held bag (the filled part is kept)');
  assert.equal(helmCloseWords(null, true), 'Still open');
  assert.equal(helmCloseWords('99', false), 'Close type 99 (code shown as published)');
  assert.equal(helmStateWords('TERMINATED'), 'Closed');
  assert.equal(helmStateWords('STRANGE'), 'STRANGE');
});

function helmPage(extra) {
  const status = {
    generated_at: 1797003490, age_s: 1, reasons: [], gates: [{ gate: 'ready', note: '' }], ready: true, withheld: 0, recipe_version: 'helm_v5_dca_trailing_bag_v1',
    control_rejections: { count: 0, recent: [] }, symbols: [], adaptive_actions: 'off', ...extra,
  };
  const observedAt = status.generated_at + 1;
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: () => ({ data: { state: 'FRESH', status, bot: 'helm_v5_paper', observed_at: observedAt }, dataUpdatedAt: observedAt * 1000, refetch() {} }) },
    './usePaperClock': { usePaperClock: () => observedAt * 1000 },
  });
  return renderToStaticMarkup(React.createElement(load('v5/V5Helm').V5Helm));
}

test('C6 and C7: the Helm page lists its executors, the three expired bids, and its grants, admission and faults', () => {
  const executors = { total: 5, rows: [
    helmExecutor('a'.repeat(64), 'BNB-USDC', 'TERMINATED', 'EXPIRED', 1796994361.0012, { closed_at: 1796994662.6, lifecycle: 'ended_no_fill' }),
    helmExecutor('b'.repeat(64), 'XRP-USDC', 'TERMINATED', 'EXPIRED', 1796998262.07, { closed_at: 1796998564.2, lifecycle: 'ended_no_fill' }),
    helmExecutor('c'.repeat(64), 'ETH-USDC', 'TERMINATED', 'EXPIRED', 1796975581.4, { closed_at: 1796975883.1, lifecycle: 'ended_no_fill' }),
    helmExecutor('d'.repeat(64), 'SOL-USDC', 'RUNNING', null, 1796992682.05, { filled_quote: '41.40374739', fees: '0.033122997912', pnl: '-0.7054730079120000000000000001' }),
    helmExecutor('e'.repeat(64), 'ETH-USDC', 'TERMINATED', 'POSITION_HOLD', 1796975702.07, { closed_at: 1796976005.1, lifecycle: 'held_residual', pnl: '-0.0008001847632' }),
  ] };
  const inputs = {
    missing: [],
    admission: { execution_capable: true, admitted: 1, denied: 0, reasons: [], target_sha256: 't'.repeat(64) },
    target: { status: 'PROPOSAL_ONLY', sha256: 't'.repeat(64), requested_quote: '99.99991788632' },
    grants: { baseline: 11, helm: 0, unavailable: null },
    portfolio: { reason: 'admitted', hold: null, denied_reasons: [] },
    identity_hold: null, helm_fault: null, fault: null,
    recovery: { fault: null, row_holds: 0, quarantined_orders: 0 },
  };
  const html = helmPage({ executors, inputs });
  assert.match(html, /5 executors · 1 open · 3 unfilled bids expired/);
  // the table repeats a cell in its filter lists, so the count of rows comes from the header; the words must be present
  assert.match(html, /Unfilled: the entry bid expired/);
  assert.doesNotMatch(html, /Close type 4/);
  assert.match(html, /Closed into a held bag/);
  assert.match(html, /Still open/);
  assert.match(html, /2026-12-1\d \d\d:\d\d:\d\d UTC/);
  assert.match(html, /No Helm grant \(adaptive actions off, by design\) · baseline grants 11/);
  assert.match(html, /execution capable · admitted 1 · denied 0 · reasons: none/);
  assert.match(html, /PROPOSAL_ONLY · requested quote 99\.99991788632/);
  assert.match(html, /Identity hold<\/dt><dd[^>]*>none/);
  assert.match(html, /no fault · row holds 0 · quarantined orders 0/);
});

test('C7: a field Helm never published says "not published", never "none"', () => {
  const lines = helmInputLines({ missing: ['grants', 'identity_hold', 'recovery', 'helm_fault'], admission: null, target: null, grants: null, portfolio: { reason: 'low_cash', hold: 'BNB-USDC', denied_reasons: ['pair_cap', 'no cash'] }, identity_hold: null, helm_fault: 'symbol_fault: BNB', fault: null, recovery: null }, 'on');
  const by = Object.fromEntries(lines.map(line => [line.label, line]));
  assert.equal(by.Grants.value, 'not published');
  assert.equal(by['Identity hold'].value, 'not published');
  assert.equal(by['Controller fault'].value, 'none');
  assert.equal(by['Helm fault'].value, 'symbol_fault: BNB');
  assert.equal(by['Helm fault'].tone, 'warn');
  assert.match(by.Portfolio.value, /low cash · hold: BNB-USDC · denied reasons: pair_cap; no cash/);
  // A zero Helm grant with adaptive actions on is not "by design".
  assert.match(helmInputLines({ missing: [], admission: null, target: null, grants: { baseline: 3, helm: '0', unavailable: null }, portfolio: null, identity_hold: null, helm_fault: null, fault: null, recovery: null }, 'on').find(line => line.label === 'Grants').value, /^No Helm grant \(adaptive actions on\) · baseline grants 3$/);
  assert.equal(helmInputLines(null, 'off')[0].value, 'Helm did not publish its decision inputs in this status.');
});

test('C13: V5 shows the configured fractions with a use-over-limit ratio and does not judge them', () => {
  const controllers = CONTROLLERS.slice(0, 1).map(id => ({ id, ...riskRead().data.controllers[id] }));
  const rows = v5RailLimits(controllers);
  assert.deepEqual(rows.map(row => row.kind), ['daily_loss', 'drawdown']);
  const [daily, drawdown] = rows;
  assert.equal(daily.fraction, '0.99');
  assert.equal(daily.limit, '39600');
  assert.equal(daily.use, '2.1480811000000000000000000');
  // 2.1480811 / (0.99 x 40000) = 0.00542445...%
  assert.equal(daily.usedOfLimit.value, '0.01');
  assert.equal(drawdown.usedOfLimit.value, '0.69');
  assert.equal(daily.note, null);
  // A missing input says which one and leaves the number out.
  const missing = v5RailLimits([{ id: 'x', native: { daily_loss_use: '1', configured_limits: { pair_quote: '40000' } } }]);
  assert.equal(missing[0].limit, null);
  assert.equal(missing[0].usedOfLimit, null);
  assert.match(missing[0].note, /not published: max daily loss fraction/);
  // A hostile value is not a number.
  assert.equal(v5RailLimits([{ id: 'x', native: { daily_loss_use: '1e999', configured_limits: { max_daily_loss_fraction: '0.99', pair_quote: '1' } } }])[0].use, null);
});

test('C13: Helm shows its use against the reference and says its fractions are not published yet', () => {
  const risk = { daily_loss_use: '0.8777732578536', drawdown_use: '6.18', risk_reference_quote: '200000', unit: 'USDC', max_daily_loss_fraction: null, max_drawdown_fraction: null, configured_limits: null };
  const [daily] = helmRailLimits(risk);
  assert.equal(daily.use, '0.8777732578536');
  assert.equal(daily.fraction, null);
  assert.equal(daily.usedOfLimit, null);
  assert.match(daily.note, /not published: max daily loss fraction/);
  const published = helmRailLimits({ ...risk, configured_limits: { max_daily_loss_fraction: '0.99', max_drawdown_fraction: '0.99' } });
  assert.equal(published[0].limit, '198000');
  assert.ok(published[0].usedOfLimit);
  assert.deepEqual(helmRailLimits(null), []);
});

test('C13: the Bots page renders the configured loss limits table', () => {
  const { load } = paperWorkspaceModules();
  const { PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
  const reads = Object.values({ ...final3, risk: riskRead() });
  const html = renderToStaticMarkup(React.createElement(PaperWorkspace, { reads, now, reportAt: final3.status.generated_at_ms, heartbeat: 'Fresh', bot: 'meridian_v5_paper' }));
  assert.match(html, /aria-label="Configured loss limits"/);
  assert.match(html, /Limit \(fraction × budget\)/);
});

const workspaceWith = scheduler => ({
  schema_version: 'v5-workspace.v1', identity: { name: 'RSI V5', host: 'razer', mode: 'reports-only', execution_enabled: false, baseline_binding: null },
  context: null, source_error: null, sessions: [],
  agents: ['market_context', 'source_quality', 'decision_review'].map(task_id => ({ id: task_id, name: task_id, description: 'Reports', task_id, model: null, mode: 'reports-only', status: 'ready', blockers: [], tools: [], loops: [], skills: [], playbook: '', notes: '', policy: { allowed_tools: [], execution_enabled: false, empty_allowlist_means: 'deny_all' } })),
  advisor: { enabled: true, model: null, task_profiles: ['market_context', 'source_quality', 'decision_review'].map(task_id => ({ task_id, enabled: true })), scheduler, latest_by_task: {} },
});

test('C9: an agent says "Silent: <reason>" only when the owner binds the refusal to its task', () => {
  const at = Date.UTC(2026, 11, 11, 15);
  const bare = { data: workspaceWith({ enabled: true, task_id: 'market_context', last_task_id: 'market_context', last_status: 'REFUSED', last_attempt_ms: at - 60_000 }) };
  assert.equal(silentBecauseRefused(bare, at, 'market_context'), 'Silent: refused, reason not published');
  assert.equal(agentSilence(bare, 'market_context', at), 'Silent: refused, reason not published');
  assert.equal(scheduledAgentLines(bare, at)[0].silent, 'Silent: refused, reason not published');
  const reasoned = { data: workspaceWith({ enabled: true, task_id: 'market_context', last_task_id: 'market_context', last_status: 'REFUSED', last_reason: 'daily_call_cap', last_attempt_ms: at - 60_000 }) };
  assert.equal(agentSilence(reasoned, 'market_context', at), 'Silent: daily_call_cap');
  // Other agents are not marked silent by a refusal that belongs to another task.
  assert.equal(agentSilence(reasoned, 'source_quality', at), null);
  assert.equal(agentSilence(reasoned, 'decision_review', at), null);
  assert.equal(scheduledAgentLines(reasoned, at).find(line => line.taskId === 'source_quality').silent, null);
  assert.equal(agentSilence(reasoned, null, at), null);
  assert.match(advisorAttemptNote(reasoned, at).text, /refused \(owner status REFUSED; last refusal: daily_call_cap for task market_context; the time of that result is not published\)/);
  // Without a bound task nobody is marked silent and the note says so.
  const unbound = { data: workspaceWith({ enabled: true, task_id: 'market_context', last_status: 'REFUSED', last_reason: 'daily_call_cap', last_attempt_ms: at - 60_000 }) };
  assert.equal(agentSilence(unbound, 'market_context', at), null);
  assert.match(advisorAttemptNote(unbound, at).text, /last refusal: daily_call_cap, task not published/);
  // No refusal, no silence; a read that failed claims nothing.
  assert.equal(agentSilence({ data: workspaceWith({ enabled: true, last_status: 'COMPLETED' }) }, 'market_context', at), null);
  assert.equal(agentSilence({ ...reasoned, isError: true }, 'market_context', at), null);
  // A reason that is not text is ignored.
  assert.equal(silentBecauseRefused({ data: workspaceWith({ enabled: true, task_id: 'market_context', last_task_id: 'market_context', last_status: 'REFUSED', last_reason: 7 }) }, at, 'market_context'), 'Silent: refused, reason not published');
});

test('C9: the catalog and the Overview agent rows read "Silent", not "Ready", during a refusal', () => {
  const at = Date.UTC(2026, 11, 11, 15);
  const link = ({ to, children, ...props }) => React.createElement('a', { href: to, ...props }, children);
  const env = { data: workspaceWith({ enabled: true, task_id: 'market_context', last_task_id: 'market_context', last_status: 'REFUSED', last_reason: 'daily_call_cap', last_attempt_ms: at - 60_000 }) };
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: () => ({ data: env.data }), useQueryClient: () => ({}), useMutation: () => ({ mutate() {}, isPending: false }) },
    'react-router-dom': { Link: link, NavLink: link, useNavigate: () => () => {}, useParams: () => ({ id: 'market_context' }) },
    'react-markdown': {},
  });
  const page = name => renderToStaticMarkup(React.createElement(load('v5/V5Pages.tsx')[name]));
  const originalNow = Date.now;
  Date.now = () => at;
  try {
    const catalog = page('AgentsPage');
    assert.match(catalog, /Silent: daily_call_cap/);
    // only the agent whose task the owner bound the refusal to is silent; the other two stay Ready
    assert.equal((catalog.match(/<i><\/i>Ready</g) ?? []).length, 2);
    const overview = page('OverviewPage');
    assert.match(overview, /Silent: daily_call_cap/);
    assert.equal((overview.match(/<i><\/i>Ready</g) ?? []).length, 2);
    const conclusions = renderToStaticMarkup(React.createElement(load('v5/AgentConclusions.tsx').AgentConclusions));
    assert.match(conclusions, /Silent: daily_call_cap/);
    assert.equal((conclusions.match(/>Ready</g) ?? []).length, 2);
  } finally { Date.now = originalNow; }
});

test('C10: a failed refresh keeps the last good read and names both times', () => {
  const data = { marker: true };
  const kept = retainLastGood({ data, isError: true, error: new Error('503'), errorUpdatedAt: Date.UTC(2026, 11, 11, 12, 20, 1), dataUpdatedAt: Date.UTC(2026, 11, 11, 12, 19, 31) });
  assert.equal(kept.read.data, data);
  assert.equal(kept.read.isError, undefined, 'the kept read is a good read');
  assert.equal(readFailedText(kept.failure, Date.UTC(2026, 11, 11, 12, 21)), 'Read failed at 12:20:01 UTC (503) · showing the last good read from 12:19:31 UTC, not the current state.');
  // No earlier read: the failed read is returned unchanged, the page shows its error.
  const query = { isError: true, error: new Error('x') };
  assert.equal(retainLastGood(query).read, query);
  assert.equal(retainLastGood(query).failure, null);
  // A good read has no failure.
  assert.equal(retainLastGood({ data, isError: false }).failure, null);
  assert.match(readFailedText({ at: null, message: 'boom', lastGoodAt: null }, 0), /Read failed at an unknown time \(boom\) · showing the last good read from an unknown time/);
});

test('B3: a change of the owner run id is a visible boundary; rows without ids make none', () => {
  const row = (at_ms, session_id, image_tag = null) => ({ bot: 'helm', at_ms, realized: '1', unrealized: '0', session_id, image_tag });
  const rows = [row(1000, null), row(2000, 'r5aaaaaaaaaaaaaa', 'rsibot-helm-paper:5555555555'), row(3000, 'r5aaaaaaaaaaaaaa', 'rsibot-helm-paper:5555555555'), { bot: 'helm', at_ms: 3500, gap: 'HELM_STATUS_STALE' }, row(4000, 'r6bbbbbbbbbbbbbb', 'rsibot-helm-paper:6666666666'), row(5000, 'r6bbbbbbbbbbbbbb')];
  assert.deepEqual(sessionBoundaries(rows, 'helm'), [{ at_ms: 4000, from: 'r5aaaaaaaaaaaaaa', to: 'r6bbbbbbbbbbbbbb', fromImage: 'rsibot-helm-paper:5555555555', toImage: 'rsibot-helm-paper:6666666666', valuedAt: null }]);
  assert.deepEqual(sessionBoundaries([row(1000, null), row(2000, null)], 'helm'), []);
  assert.deepEqual(sessionBoundaries([{ bot: 'v5', at_ms: 1, session_id: 'a' }, { bot: 'v5', at_ms: 2, session_id: 'b' }], 'helm'), []);
});

test('B3 and B4: the Money page names the Helm run and its change, and labels realized P&L as including fees', () => {
  const base = { realized: '-1.7', unrealized: '0.2' };
  const rows = [
    { bot: 'helm', at_ms: 1796990000000, ...base },
    { bot: 'helm', at_ms: 1796990300000, ...base, session_id: '495dcb3c25a31d10e8ddd80de1f1e1d8', image_tag: 'rsibot-helm-paper:5555555555555555555555555555555555555555', valued_at_ms: 1796990299000 },
    { bot: 'helm', at_ms: 1797003500000, ...base, session_id: '0b8bd1c2aaaaaaaaaaaaaaaaaaaaaaaa', image_tag: 'rsibot-helm-paper:0d1468f9121225c40e45d7c04b47b44d640a68b7', valued_at_ms: 1797003499000 },
  ];
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => ({ data: queryKey[0] === 'v5-money' ? { rows, daily: [], range: '7d', sampler: true, now_ms: 1797003500000, started_at_ms: 1796990000000 } : queryKey[0] === 'v5-profile' ? {} : undefined, refetch() {} }) },
    '@/features/quant-ops/kit/charts': { BarsChart: () => null, TimeSeriesChart: () => null },
    '@/features/quant-ops/kit/DataTable': { DataTable: () => null },
  });
  const html = renderToStaticMarkup(React.createElement(load('v5/V5Money.tsx').V5Money));
  assert.match(html, /Realized P&amp;L, including paid fees/);
  assert.doesNotMatch(html, /Profit from closed trades/);
  const note = html.match(/data-testid="helm-session">([^<]*)</)?.[1] ?? '';
  assert.match(note, /Latest values: run 0b8bd1c2… \(image 0d1468f9\), valued by Helm at \d{1,2} \w{3}( 2026)? \d\d:\d\d UTC/);
  assert.match(note, /Run changes in this range: \d{1,2} \w{3}( 2026)? \d\d:\d\d UTC \(495dcb3c… image 55555555 → 0b8bd1c2… image 0d1468f9\)/);
  assert.match(note, /Totals before and after a change belong to different runs/);
});

test('D7: the baseline composite score reads "not bound (by design)"', () => {
  const { featureUnqualifiedText } = frontendModules().load('v5/V5MarketFeatures.tsx');
  assert.equal(featureUnqualifiedText({ id: 'baseline.composite_score', status: 'UNAVAILABLE' }), 'not bound (by design)');
  assert.equal(featureUnqualifiedText({ id: 'spot.decliners', status: 'UNAVAILABLE' }), 'unavailable');
  assert.equal(featureUnqualifiedText({ id: 'baseline.other', status: 'NOT_QUALIFIED' }), 'not qualified');
});
