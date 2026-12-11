import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules, paperWorkspaceModules } from './helpers/frontend-module.mjs';
import { helmInputLines } from '../src/v5/helm-decisions.ts';
import { advisorAttemptNote, agentSilence, retainLastGood, scheduledAgentLines } from '../src/v5/agent-status.ts';

// Round 2 of condor #168 (head c5b4238d): each test uses the reviewer's exact input.

const now = Date.UTC(2026, 10, 15, 12);
const tasks = ['market_context', 'source_quality', 'decision_review'];
const roles = { market_context: 'market_analyst', source_quality: 'source_auditor', decision_review: 'decision_reviewer' };
const agentFor = taskId => ({ id: roles[taskId], name: roles[taskId].replace('_', ' '), description: 'Reports', task_id: taskId, model: null, mode: 'reports-only', status: 'ready', blockers: [], tools: [], loops: [], skills: [], playbook: '', notes: '', policy: { allowed_tools: [], execution_enabled: false, empty_allowlist_means: 'deny_all' } });
const goodReport = (taskId, summary = `${taskId} says wait`) => ({ task_id: taskId, status: 'CURRENT_REPORT', effect: 'NONE', record: { request_id: `request-${taskId}`, result: { task_id: taskId, status: 'ACCEPTED', requested_at_ms: now - 130_000, received_at_ms: now - 120_000, expires_at_ms: now + 780_000, advice: { assessment: 'CAUTION', summary } } } });
const workspace = summary => ({
  schema_version: 'v5-workspace.v1', identity: { name: 'RSI V5', host: 'razer', mode: 'reports-only', execution_enabled: false, baseline_binding: null },
  context: null, agents: tasks.map(agentFor), sessions: [], source_error: null,
  advisor: { enabled: true, model: null, task_profiles: tasks.map(task_id => ({ task_id, enabled: true, model: 'owner-model' })), scheduler: { enabled: true, task_id: 'market_context', last_status: 'NOT_DUE' }, latest_by_task: Object.fromEntries(tasks.map(task => [task, goodReport(task, summary)])) },
});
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

test('item 1: an advisor timeout followed by a 503 never prints CURRENT_REPORT for a report that is not from the current read', context => {
  context.mock.method(Date, 'now', () => now);
  const data = workspace();
  data.source_error = 'advisor:upstream_timeout';
  const query = { data, isError: true, error: new Error('503'), errorUpdatedAt: now - 30_000, dataUpdatedAt: now - 90_000 };
  const lines = scheduledAgentLines(retainLastGood(query).read, now);
  assert.ok(lines.every(line => line.state === 'Upstream error'));
  assert.ok(lines.every(line => line.reportState === 'was CURRENT_REPORT when last read'), JSON.stringify(lines.map(line => line.reportState)));
  const { render } = pageEnv(query);
  for (const html of [render('AgentDetailPage'), render('AgentsPage')]) assert.doesNotMatch(html, /(?<!was )CURRENT_REPORT|Current until/);
  // the same advisor failure without any HTTP failure: still not from a read that worked
  const only = scheduledAgentLines({ data }, now);
  assert.ok(only.every(line => line.reportState === 'was CURRENT_REPORT when last read'));
  assert.doesNotMatch(pageEnv({ data }).render('AgentDetailPage'), /(?<!was )CURRENT_REPORT|>CURRENT_REPORT</);
});

const fixtures = Object.fromEntries(['status', 'wallet', 'positions', 'executors', 'fills', 'risk', 'decisions', 'history', 'operations'].map(section => [section, JSON.parse(fs.readFileSync(new URL(`../../tests/fixtures/paper-api-final3/${section}.json`, import.meta.url)))]));

test('item 2: a complete risk snapshot from 121 s ago with operator.paused is past tense, with the snapshot time', () => {
  const risk = structuredClone(fixtures.risk);
  const PAUSE = { command_id: 'window-pause-51b871be86c14a22', effective_at_ms: 1796124756269, emergency: false, paused: true, reason: 'Journal-cap window' };
  risk.data.controllers = Object.fromEntries(Object.entries(risk.data.controllers).map(([id, controller]) => [id, { ...controller, operator: { ...PAUSE }, native: { ...controller.native, complete: true, latched: false } }]));
  risk.data.holds = []; risk.data.native_entry_holds = [];
  risk.completeness = 'complete';
  const at = risk.source_at_ms ?? risk.generated_at_ms;
  const { load } = paperWorkspaceModules();
  const { PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
  const reads = Object.values({ ...fixtures, risk });
  const panel = clock => renderToStaticMarkup(React.createElement(PaperWorkspace, { reads, now: clock, reportAt: fixtures.status.generated_at_ms, heartbeat: 'Fresh', bot: 'meridian_v5_paper' })).match(/<section class="paper-section paper-operator-pause"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.match(panel(at + 1000), /Buying is paused by an operator<\/strong>/);
  const old = panel(at + 121_000);
  assert.match(old, /Buying was paused by an operator when last observed<\/strong>/);
  assert.match(old, /Last observed<\/dt><dd>[^<]*UTC/);
  assert.doesNotMatch(old, /Buying is paused by an operator/);
});

test('item 3: an omitted recovery fault is "not published", a malformed block "unreadable", only an explicit null "no fault"', () => {
  const base = { admission: null, target: null, grants: null, portfolio: null, identity_hold: null, helm_fault: null, fault: null };
  const recovery = (inputs) => helmInputLines({ ...base, ...inputs }, 'off').find(line => line.label === 'Recovery').value;
  assert.match(recovery({ missing: ['recovery.fault'], unreadable: [], recovery: { fault: null, row_holds: 0, quarantined_orders: 0 } }), /^fault not published · row holds 0/);
  assert.equal(recovery({ missing: [], unreadable: ['recovery'], recovery: null }), 'unreadable');
  assert.match(recovery({ missing: [], unreadable: [], recovery: { fault: null, row_holds: 0, quarantined_orders: 0 } }), /^no fault · row holds 0/);
  const lines = helmInputLines({ ...base, missing: [], unreadable: ['admission', 'grants'], recovery: null }, 'off');
  assert.equal(lines.find(line => line.label === 'Admission').value, 'unreadable');
  assert.equal(lines.find(line => line.label === 'Grants').value, 'unreadable');
});

test('item 4: an incomplete executor list is never shown as a confirmed zero', () => {
  const { HelmExecutorsTable } = frontendModules({}).load('v5/HelmDecisions.tsx');
  const html = executors => renderToStaticMarkup(React.createElement(HelmExecutorsTable, { executors }));
  const nullRow = html({ total: 0, rows: [], complete: false, incomplete: ['row_not_an_object'] });
  assert.match(nullRow, /incomplete executor list \(an executor row could not be read\)/);
  assert.doesNotMatch(nullRow, /empty executor list|no executors/);
  const noList = html({ total: 0, rows: [], complete: false, incomplete: ['report_without_list'] });
  assert.match(noList, /a native report has no executor list/);
  assert.match(noList, /count is not known/);
  const row = { id: 'a'.repeat(64), pair: 'BNB-USDC', state: 'TERMINATED', lifecycle: 'x', submitted: null, close_type: 'EXPIRED', opened_at: 1796994361, closed_at: 1796994662, entry_price: '1', amount: '1', filled_quote: '0', fees: '0', pnl: '0', active: false };
  assert.match(html({ total: 1, rows: [row], complete: false, incomplete: ['reports_over_cap'] }), /Newest 1 of at least 1 executors readable \(incomplete list: more native reports than are read\)/);
  assert.match(html({ total: 0, rows: [], complete: true, incomplete: [] }), /published an empty executor list/);
});

test('item 6: a refusal is never printed "for task source_quality" because that attempt started later', () => {
  const at = now;
  // market_context finished REFUSED budget_refused, then source_quality started: task_id moved, the result did not.
  const data = workspace();
  data.advisor.scheduler = { enabled: true, task_id: 'source_quality', last_status: 'REFUSED', last_reason: 'budget_refused', last_attempt_ms: at - 5_000 };
  for (const task of tasks) data.advisor.latest_by_task[task].record.result.expires_at_ms = at - 1000;
  const read = { data };
  const note = advisorAttemptNote(read, at).text;
  assert.match(note, /last refusal: budget_refused, task not published/);
  assert.doesNotMatch(note, /budget_refused for task source_quality/);
  assert.ok(scheduledAgentLines(read, at).every(line => line.silent === null), 'no agent is marked silent');
  for (const task of tasks) assert.equal(agentSilence(read, task, at), null);
  const { render } = pageEnv(read);
  assert.doesNotMatch(render('AgentsPage'), /Silent: /);
});

test('item 7: a condition whose detail is an object leaves the Position cards section rendered', () => {
  const { PaperPositions } = frontendModules().load('v5/PaperPositions.tsx');
  const at = fixtures.status.read_at_ms;
  const row = { ...fixtures.positions.data[0], trading_pair: 'BNB-USDC', state: 'held_reconciliation', quantity: '0.1', protected_exit: true };
  const positions = { ...fixtures.positions, completeness: 'complete', data: [row] };
  const decisions = condition => ({ ...fixtures.decisions, source_at_ms: at, completeness: 'complete', data: { conditions: [condition], controllers: [] } });
  const render = condition => renderToStaticMarkup(React.createElement(PaperPositions, { positions, decisions: decisions(condition), now: at, asOf: at, valuesAt: at }));
  const html = render({ trading_pair: 'BNB-USDC', status: 'held', reason: 'candle_gap', detail: { reason: 'held' }, event_at_ms: at - 1000 });
  assert.match(html, /Buy decision: held · candle gap · detail unreadable/i);
  assert.doesNotMatch(html, /\[object Object\]/);
  const weird = render({ trading_pair: 'BNB-USDC', status: { a: 1 }, reason: ['x'], detail: 5, event_at_ms: at - 1000 });
  assert.match(weird, /Buy decision: status unreadable · reason unreadable · detail unreadable/i);
  assert.match(render({ trading_pair: 'BNB-USDC', status: 'held', reason: 'candle_gap', detail: 'gap of 3 candles', event_at_ms: at - 1000 }), /candle gap · gap of 3 candles/i);
});

test('item 8: an overlapping read that times out keeps the good result a newer read stored meanwhile', async () => {
  const gates = [];
  const { load } = frontendModules({ './api': { v5Api: { workspace: () => new Promise(resolve => gates.push(resolve)) } } });
  const { readWorkspace } = load('v5/workspace-read.ts');
  const first = readWorkspace();
  gates[0](workspace('first good'));
  await first;
  const slow = readWorkspace();   // A: will time out
  const fast = readWorkspace();   // B: returns a newer good report first
  gates[2](workspace('newer good'));
  await fast;
  const timedOut = workspace();
  timedOut.advisor.latest_by_task.market_context = { task_id: 'market_context', status: 'UNAVAILABLE', effect: 'NONE', record: null };
  timedOut.source_error = 'latest_market_context:upstream_timeout';
  gates[1](timedOut);
  const result = await slow;
  assert.equal(result.advisor.latest_by_task.market_context.record.result.advice.summary, 'newer good');
  assert.ok(result.retained.market_context);
});

test('item 10: a recovery SELL shows the recovery order remaining, an older engine row keeps "Remaining close"', () => {
  const { load } = paperWorkspaceModules();
  const { PaperWorkspace } = load('pages/tabs/ActiveBotsTab.tsx');
  const base = fixtures.executors.data[0];
  const render = row => {
    const executors = { ...fixtures.executors, completeness: 'complete', data: [row] };
    const reads = Object.values({ ...fixtures, executors });
    return renderToStaticMarkup(React.createElement(PaperWorkspace, { reads, now: fixtures.status.read_at_ms, reportAt: fixtures.status.generated_at_ms, heartbeat: 'Fresh', bot: 'meridian_v5_paper' }));
  };
  const recovery = { ...base, trading_pair: 'BTC-USDC', state: 'recovery', remaining_close_quantity: '0', remaining_order_quantity: '0.00247666', recovery_state: 'sell_open', recovery_order: { side: 'SELL' } };
  const html = render(recovery);
  assert.match(html, /0\.00247666[^<]*BTC[^<]*<\/span>|0\.0024767[^<]*BTC/);
  assert.match(html, /recovery order remaining/);
  assert.match(html, /<dt>Order remaining<\/dt>/);
  assert.match(html, /<dt>Recovery state<\/dt><dd>sell open<\/dd>/i);
  // an older engine: no new keys, the close quantity is what is shown, with no recovery label
  const older = render({ ...base, trading_pair: 'BTC-USDC', remaining_close_quantity: '0.6' });
  assert.match(older, /0\.6 BTC/);
  assert.doesNotMatch(older, /order remaining|Recovery state/);
  const zero = render({ ...base, trading_pair: 'BTC-USDC', remaining_close_quantity: '0' });
  assert.match(zero, /0 BTC/);
  assert.doesNotMatch(zero, /order remaining/);
});
