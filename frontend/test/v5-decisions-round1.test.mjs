import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules, paperWorkspaceModules } from './helpers/frontend-module.mjs';
import { helmRailLimits } from '../src/v5/risk-limits.ts';
import { helmCloseWords, helmInputLines } from '../src/v5/helm-decisions.ts';
import { retainGoodReports, scheduledAgentLines, agentSilence, silentBecauseRefused } from '../src/v5/agent-status.ts';

// Round 1 of condor #168 (head e55d6770): the dashboard must never claim more than the owner published.

const now = Date.UTC(2026, 10, 15, 12);
const tasks = ['market_context', 'source_quality', 'decision_review'];
const roles = { market_context: 'market_analyst', source_quality: 'source_auditor', decision_review: 'decision_reviewer' };
const agentFor = taskId => ({ id: roles[taskId], name: roles[taskId].replace('_', ' '), description: 'Reports', task_id: taskId, model: null, mode: 'reports-only', status: 'ready', blockers: [], tools: [], loops: [], skills: [], playbook: '', notes: '', policy: { allowed_tools: [], execution_enabled: false, empty_allowlist_means: 'deny_all' } });
const goodReport = taskId => ({ task_id: taskId, status: 'CURRENT_REPORT', effect: 'NONE', record: { request_id: `request-${taskId}`, result: { task_id: taskId, status: 'ACCEPTED', requested_at_ms: now - 130_000, received_at_ms: now - 120_000, expires_at_ms: now + 780_000, advice: { assessment: 'CAUTION', summary: `${taskId} says wait` } } } });
const noReport = taskId => ({ task_id: taskId, status: 'UNAVAILABLE', effect: 'NONE', record: null });
const workspace = () => ({
  schema_version: 'v5-workspace.v1', identity: { name: 'RSI V5', host: 'razer', mode: 'reports-only', execution_enabled: false, baseline_binding: null },
  context: null, agents: tasks.map(agentFor), sessions: [], source_error: null,
  advisor: { enabled: true, model: null, task_profiles: tasks.map(task_id => ({ task_id, enabled: true, model: 'owner-model' })), scheduler: { enabled: true, task_id: 'market_context', last_status: 'NOT_DUE' }, latest_by_task: Object.fromEntries(tasks.map(task => [task, goodReport(task)])) },
});
// HTTP 200 whose market_context report timed out: an empty record and a source_error (the owner's own wording).
const timedOut = (taskId = 'market_context') => { const data = workspace(); data.advisor.latest_by_task[taskId] = noReport(taskId); data.source_error = `latest_${taskId}:upstream_timeout`; return data; };

function pageEnv(read) {
  const env = { read };
  const link = ({ to, children, ...props }) => React.createElement('a', { href: to, ...props }, children);
  const { load } = frontendModules({
    '@tanstack/react-query': { useQuery: ({ queryKey }) => queryKey[0] === 'v5-agent' ? { data: agentFor('market_context') } : env.read, useQueryClient: () => ({}), useMutation: () => ({ mutate() {}, isPending: false }) },
    'react-router-dom': { Link: link, NavLink: link, useNavigate: () => () => {}, useParams: () => ({ id: 'market_analyst' }) },
    'react-markdown': {},
  });
  return { env, render: (name, module = 'v5/V5Pages.tsx') => renderToStaticMarkup(React.createElement(load(module)[name])) };
}

test('finding 1: a 200 with source_error and an empty record keeps the last good report, marked retained', context => {
  context.mock.method(Date, 'now', () => now);
  const first = retainGoodReports(null, workspace(), now - 60_000);
  assert.equal(first.retained, undefined);
  const second = retainGoodReports(first, timedOut(), now - 30_000);
  assert.equal(second.advisor.latest_by_task.market_context.record.result.advice.summary, 'market_context says wait');
  assert.deepEqual(second.retained, { market_context: { failed_at_ms: now - 30_000, last_good_read_ms: now - 60_000, error: 'upstream_timeout' } });
  // other tasks stay what they were; the source error is kept so the page can name it
  assert.equal(second.source_error, 'latest_market_context:upstream_timeout');
  // a second failed read still keeps the same good report and the first good read time
  const third = retainGoodReports(second, timedOut(), now - 10_000);
  assert.equal(third.retained.market_context.last_good_read_ms, now - 60_000);
  assert.equal(third.retained.market_context.failed_at_ms, now - 10_000);
  // the next good read clears it
  assert.equal(retainGoodReports(third, workspace(), now).retained, undefined);
  // with nothing good before, the empty record stands (the page says "Not read")
  assert.equal(retainGoodReports(null, timedOut(), now).retained, undefined);
  // an owner that simply published no report (no source_error) is not a failed read
  const quiet = workspace(); quiet.advisor.latest_by_task.market_context = noReport('market_context');
  assert.equal(retainGoodReports(first, quiet, now).retained, undefined);
});

test('findings 1 and 2: pages show the retained report as the last good one, never as current', context => {
  context.mock.method(Date, 'now', () => now);
  const retained = retainGoodReports(retainGoodReports(null, workspace(), now - 60_000), timedOut(), now - 30_000);
  const { render } = pageEnv({ data: retained });
  const detail = render('AgentDetailPage');
  assert.match(detail, /market_context says wait/);
  assert.match(detail, /Last good report from [^<;]*; read failed at [^<(]*\(upstream_timeout\)/);
  assert.match(detail, /LAST GOOD REPORT/);
  assert.doesNotMatch(detail, /Current until|(?<!was )CURRENT_REPORT|>NOT READ<|Not read:/);
  const catalog = render('AgentsPage');
  assert.match(catalog, /Last good report from [^<;]*; read failed at/);
  // two of the three agents were read fine; only the market analyst is on a retained report
  const count = html => (html.match(/Current until/g) ?? []).length;
  const fresh = pageEnv({ data: workspace() });
  assert.ok(count(catalog) > 0 && count(catalog) < count(fresh.render('AgentsPage')), 'the retained agent lost its "Current until"; the others keep theirs');
  assert.match(catalog, /Read failed at/);
  const conclusions = render('AgentConclusions', 'v5/AgentConclusions.tsx');
  assert.ok(count(conclusions) < count(fresh.render('AgentConclusions', 'v5/AgentConclusions.tsx')));
  assert.match(conclusions, /Last good report from/);
});

test('finding 2: a failed HTTP request keeps the report but it is no longer "current" either', context => {
  context.mock.method(Date, 'now', () => now);
  const { render } = pageEnv({ data: workspace(), isError: true, error: new Error('503'), errorUpdatedAt: now - 30_000, dataUpdatedAt: now - 90_000 });
  const detail = render('AgentDetailPage');
  assert.match(detail, /Read failed at 11:59:30 UTC \(503\)/);
  assert.match(detail, /Last good report from [^<;]*; read failed at 11:59:30 UTC/);
  assert.doesNotMatch(detail, /Current until|(?<!was )CURRENT_REPORT/);
  assert.match(detail, /market_context says wait/);
  const catalog = render('AgentsPage');
  assert.doesNotMatch(catalog, /Current until/);
  assert.match(catalog, /Last good report from/);
  assert.doesNotMatch(render('AgentConclusions', 'v5/AgentConclusions.tsx'), /Current until/);
});

test('finding 3: the executor table is not hidden by the phone rule and has no phone twin', () => {
  const css = fs.readFileSync(new URL('../src/v5/market.css', import.meta.url), 'utf8');
  const { load } = frontendModules({});
  const { HelmExecutorsTable } = load('v5/HelmDecisions.tsx');
  const row = { id: 'a'.repeat(64), pair: 'BNB-USDC', state: 'TERMINATED', lifecycle: 'ended_no_fill', submitted: true, close_type: 'EXPIRED', opened_at: 1796994361, closed_at: 1796994662, entry_price: '1', amount: '1', filled_quote: '0', fees: '0', pnl: '0', active: false };
  const html = renderToStaticMarkup(React.createElement(HelmExecutorsTable, { executors: { total: 1, rows: [row] } }));
  const wrapper = html.match(/<div class="([^"]*)"><div/)[1].split(' ');
  for (const media of css.matchAll(/@media \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)) {
    for (const cls of wrapper) {
      assert.doesNotMatch(media[2], new RegExp(`\\.${cls}\\s*\\{[^}]*display:\\s*none`), `${cls} is hidden at max-width ${media[1]}px`);
    }
  }
  assert.ok(wrapper.every(cls => cls !== 'v5m-helm-table'), 'the phone-hidden Helm signal table class is not reused');
  assert.match(html, /BNB-USDC/);
});

test('finding 4: no executor list and an empty list are said differently', () => {
  const { HelmExecutorsTable } = frontendModules({}).load('v5/HelmDecisions.tsx');
  const text = executors => renderToStaticMarkup(React.createElement(HelmExecutorsTable, { executors }));
  assert.match(text(null), /did not publish its executors in this status/);
  assert.doesNotMatch(text(null), /no entry bid has been placed/);
  assert.match(text({ total: 0, rows: [] }), /published an empty executor list/);
  assert.doesNotMatch(text({ total: 0, rows: [] }), /no entry bid has been placed/);
});

test('finding 5: EXPIRED is "unfilled bid" only when an order is evidenced', () => {
  assert.equal(helmCloseWords('EXPIRED', false, true), 'Unfilled: the entry bid expired');
  assert.equal(helmCloseWords('EXPIRED', false, false), 'Ended before a bid was placed');
  assert.equal(helmCloseWords('EXPIRED', false, null), 'Expired; whether a bid was placed is not published');
  assert.equal(helmCloseWords('EXPIRED', false), 'Expired; whether a bid was placed is not published');
  const { HelmExecutorsTable } = frontendModules({}).load('v5/HelmDecisions.tsx');
  const row = (id, submitted) => ({ id: id.repeat(64), pair: 'BNB-USDC', state: 'TERMINATED', lifecycle: 'ended_no_fill', submitted, close_type: 'EXPIRED', opened_at: 1796994361, closed_at: 1796994662, entry_price: '1', amount: '1', filled_quote: '0', fees: '0', pnl: '0', active: false });
  const html = renderToStaticMarkup(React.createElement(HelmExecutorsTable, { executors: { total: 3, rows: [row('a', true), row('b', false), row('c', null)] } }));
  assert.match(html, /3 executors · 0 open · 1 unfilled bid expired · 1 ended before a bid was placed/);
  assert.match(html, /Ended before a bid was placed/);
});

const riskFixtures = Object.fromEntries(['status', 'wallet', 'positions', 'executors', 'fills', 'risk', 'decisions', 'history', 'operations'].map(section => [section, JSON.parse(fs.readFileSync(new URL(`../../tests/fixtures/paper-api-final3/${section}.json`, import.meta.url)))]));

test('finding 6: a retained snapshot says the pause was paused when last observed, not that it is paused', () => {
  const risk = structuredClone(riskFixtures.risk);
  const PAUSE = { command_id: 'window-pause-51b871be86c14a22', effective_at_ms: 1796124756269, emergency: false, paused: true, reason: 'Journal-cap window' };
  risk.data.controllers = Object.fromEntries(Object.entries(risk.data.controllers).map(([id, controller]) => [id, { ...controller, operator: { ...PAUSE }, native: { ...controller.native, complete: true, latched: false } }]));
  risk.data.holds = []; risk.data.native_entry_holds = [];
  const { load } = paperWorkspaceModules();
  const { PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
  const reads = Object.values({ ...riskFixtures, risk });
  const at = riskFixtures.status.read_at_ms;
  const render = extra => renderToStaticMarkup(React.createElement(PaperWorkspace, { reads, now: at, reportAt: riskFixtures.status.generated_at_ms, heartbeat: 'Fresh', bot: 'meridian_v5_paper', ...extra }));
  const panel = html => html.match(/<section class="paper-section paper-operator-pause"[\s\S]*?<\/section>/)?.[0] ?? '';
  const fresh = panel(render({}));
  assert.match(fresh, /Buying is paused by an operator<\/strong>/);
  assert.doesNotMatch(fresh, /when last observed|retained/);
  for (const extra of [{ readFailed: true }, { asOf: at - 120_000 }]) {
    const stale = panel(render(extra));
    assert.match(stale, /Buying was paused by an operator when last observed<\/strong> · retained owner snapshot, not current/, JSON.stringify(extra));
    assert.match(stale, /Last observed<\/dt><dd>[^<]*UTC/);
    assert.doesNotMatch(stale, /Buying is paused by an operator/);
  }
});

test('finding 7: an unreadable fault is "fault present (unreadable)", never "no fault"', () => {
  const base = { missing: [], admission: null, target: null, grants: null, portfolio: null, identity_hold: null, helm_fault: null, fault: null };
  const by = lines => Object.fromEntries(lines.map(line => [line.label, line.value]));
  const read = by(helmInputLines({ ...base, recovery: { fault: 'recovery_persist_deferred:PermissionError:[Errno 13] denied', row_holds: 0, quarantined_orders: 0 } }, 'off'));
  assert.match(read.Recovery, /^fault: recovery_persist_deferred:PermissionError:\[Errno 13\] denied · row holds 0/);
  const unreadable = by(helmInputLines({ ...base, unreadable: ['recovery.fault', 'fault'], recovery: { fault: null, row_holds: 0, quarantined_orders: 0 } }, 'off'));
  assert.match(unreadable.Recovery, /^fault present \(unreadable\) · row holds 0/);
  assert.equal(unreadable['Controller fault'], 'fault present (unreadable)');
  const none = by(helmInputLines({ ...base, recovery: { fault: null, row_holds: 0, quarantined_orders: 0 } }, 'off'));
  assert.match(none.Recovery, /^no fault/);
});

test('finding 8: a scheduler refusal is attributed only to the task it names', () => {
  const at = Date.UTC(2026, 10, 15, 12);
  const data = workspace();
  data.advisor.scheduler = { enabled: true, task_id: 'market_context', last_status: 'REFUSED', last_reason: 'task_budget_refused', last_attempt_ms: at - 60_000 };
  for (const task of tasks) data.advisor.latest_by_task[task].record.result.expires_at_ms = at - 1000; // expired reports: the agents are silent
  const read = { data };
  const lines = Object.fromEntries(scheduledAgentLines(read, at).map(line => [line.taskId, line.silent]));
  assert.equal(lines.market_context, 'Silent: task_budget_refused');
  assert.equal(lines.source_quality, 'Silent: refused, reason not published for this task');
  assert.equal(lines.decision_review, 'Silent: refused, reason not published for this task');
  assert.equal(agentSilence(read, 'source_quality', at), 'Silent: refused, reason not published for this task');
  assert.equal(silentBecauseRefused(read, at), 'Silent: refused, reason not published for this task');
  const { render } = pageEnv({ data });
  const catalog = render('AgentsPage');
  assert.equal((catalog.match(/Silent: task_budget_refused/g) ?? []).length, 1);
});

test('finding 10: integer, float and decimal-string rail values are all read', () => {
  const only = rows => Object.fromEntries(rows.map(row => [row.kind, row]));
  const ints = only(helmRailLimits({ daily_loss_use: 0, drawdown_use: 5, risk_reference_quote: 200000, max_daily_loss_fraction: '0.99', max_drawdown_fraction: '0.99' }));
  assert.equal(ints.daily_loss.use, '0');
  assert.equal(ints.daily_loss.budget, '200000');
  assert.equal(ints.daily_loss.limit, '198000');
  assert.equal(ints.daily_loss.note, null);
  assert.equal(ints.daily_loss.usedOfLimit.value, '0.00');
  assert.equal(ints.drawdown.use, '5');
  const floats = only(helmRailLimits({ daily_loss_use: 12.5, risk_reference_quote: 1000.5, max_daily_loss_fraction: 0.5 }));
  assert.equal(floats.daily_loss.use, '12.5');
  assert.equal(floats.daily_loss.budget, '1000.5');
  assert.equal(floats.daily_loss.fraction, '0.5');
  assert.equal(floats.daily_loss.limit, '500.25');
  // decimal text the backend projects stays verbatim; garbage is still "not published"
  const text = only(helmRailLimits({ daily_loss_use: '13.71580913935440000000000000', risk_reference_quote: '200000.123456789', max_daily_loss_fraction: '0.99' }));
  assert.equal(text.daily_loss.use, '13.71580913935440000000000000');
  const bad = only(helmRailLimits({ daily_loss_use: -1, risk_reference_quote: Number.NaN, max_daily_loss_fraction: '1e5' }));
  assert.equal(bad.daily_loss.use, null);
  assert.match(bad.daily_loss.note, /not published/);
});
