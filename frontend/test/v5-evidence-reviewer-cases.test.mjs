// Reviewer protocol cases 1-12 (design section 7) as negative fixtures. Each test is named by its case number.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { frontendModules } from "./helpers/frontend-module.mjs";

const { load } = frontendModules({});
const model = load("v5/evidence-model.ts");
const records = load("v5/decision-records.ts");
const state = load("v5/evidence-state.ts");
const parts = load("v5/EvidenceState.tsx");
const drawer = load("v5/EvidenceDrawer.tsx");
const lane = load("v5/LaneSummary.tsx");
const html = element => renderToStaticMarkup(React.createElement(MemoryRouter, null, element));

const executor = (extra = {}) => ({ id: "E17", pair: "BTC-USDC", state: "TERMINATED", lifecycle: "ended_no_fill", close_type: "EXPIRED", opened_at: 1_797_000_000, closed_at: 1_797_000_300, amount: "0.001", filled_quote: "0", active: false, submitted: true, ...extra });

test("reviewer case 01: four fresh marks do not make NAV current when BNB is stale", () => {
  const reads = [{ section: "wallet", data: { assets: [{ mark_at_ms: 1_797_000_000_000 }, { mark_at_ms: 1_797_000_001_000 }, { mark_at_ms: null }] } }];
  const extras = model.v5Extras(reads);
  assert.equal(extras.marksIncomplete, true);
  assert.equal(extras.markAtMs, null);
  assert.deepEqual(model.dependentTotal("1000", { retained: false }, extras.marksIncomplete), { value: null, text: "incomplete: a part is missing" });
  const badges = model.laneBadges({ lane: "V5", ownerState: "FRESH", ready: true, readinessReasons: [], incomplete: ["fresh_books_required:BNB-USDC"], executionEnabled: false, mode: "paper" });
  assert.equal(badges[1].state, "attention");
});

test("reviewer case 02: a rejected resume is not applied and the signal behind a pause is not a no-signal decision", () => {
  const record = records.v5ControlRecord({ id: "c1", atMs: 1_797_000_000_000, timeBasis: "observed", action: "resume_entries", commandId: "cmd-9", status: "rejected", error: "stop_persistence_failed", controllers: 5 });
  assert.match(record.outcome, /rejected, not applied/);
  const signal = record.stages.find(row => row.key === "signal");
  assert.match(records.stageWords(signal), /Signal not observable behind the operator pause/);
  assert.doesNotMatch(records.stageWords(signal), /no signal/i);
});

test("reviewer case 03: Helm pair status is not an approval and carries no decision clock", () => {
  const chain = model.divergenceForSymbol({ pair: "BNB-USDC", status: "no_rebound", signal: { at: 1_797_000_000, decision: { enter: false, reason: "no_rebound" } }, last_decision: { at: 1_797_000_005, reason: "no_rebound" } });
  assert.equal(chain.rows.find(row => row.key === "advisor").noPath, true);
  assert.equal(chain.firstUnattributable, "approval");
  assert.equal(model.clockRows({ readAtMs: 1_797_000_010_000 }).find(row => row.key === "decision").cell.id, "U18");
});

test("reviewer case 04: three EXPIRED records stay three different outcomes and no missed value is quantified", () => {
  const outcomes = [executor({ submitted: true }), executor({ id: "E18", submitted: false }), executor({ id: "E19", submitted: null })].map(row => records.executorRecord(row).outcome);
  assert.deepEqual(outcomes, ["Unfilled: the entry bid expired", "Ended before a bid was placed", "Expired; whether a bid was placed is not published"]);
  const result = records.executorRecord(executor()).stages.find(row => row.key === "result");
  assert.equal(result.amount, "0");
  assert.doesNotMatch(JSON.stringify(records.executorRecord(executor())), /missed|shortfall/i);
});

test("reviewer case 05: a paper receipt is never a venue-confirmed trade", () => {
  const record = records.executorRecord(executor({ close_type: "TAKE_PROFIT", filled_quote: "24" }));
  assert.equal(record.fillTier.tier, "native_paper_receipt");
  const markup = html(React.createElement(parts.FillTierTag, { tier: record.fillTier }));
  assert.match(markup, /PAPER · native paper-engine receipt/);
  assert.doesNotMatch(markup, /VENUE/);
  const unknown = html(React.createElement(parts.FillTierTag, { tier: model.fillTier("live") }));
  assert.match(unknown, /Tier unverified/);
});

test("reviewer case 06: a failed refresh after a good read is retained, dated and marks dependents stale", () => {
  const retained = state.readState({ pending: false, failed: true, hasData: true, lastGoodAtMs: 1_797_000_000_000, failedAtMs: 1_797_000_100_000, reason: "Helm read failed (HTTP 503)" });
  assert.equal(retained.kind, "retained");
  const markup = html(React.createElement(parts.EvidenceNotice, { state: retained, label: "Helm status read" }));
  assert.match(markup, /Retained, not current/);
  assert.match(markup, /2026-12-1\d \d\d:\d\d:\d\d UTC/);
  assert.match(markup, /HTTP 503/);
  assert.match(markup, /stale/);
  const ok = state.readState({ pending: false, failed: false, hasData: true });
  assert.equal(state.worstState([ok, retained]).kind, "retained");
  assert.equal(html(React.createElement(parts.EvidenceNotice, { state: ok, label: "x" })), "");
});

test("reviewer case 07: an enabled task with no result is not an abstention; Helm has no path", () => {
  const workspace = { advisor: { task_profiles: [{ task_id: "decision_review", enabled: true, model: "claude-haiku-5-5" }] } };
  const row = model.advisorMatrix(workspace, {}).find(item => item.task === "decision_review");
  assert.equal(row.abstentions.kind, "gap");
  assert.equal(row.silence.id, "U7");
  assert.deepEqual(row.counts, { read: 0, accepted: 0, late: 0, notAccepted: 0 });
  assert.equal(row.configured, false);
  assert.equal(row.installed.text, "installed, enabled");
});

test("reviewer case 08: a late or expired advisor report has no native join even when its clock is near", () => {
  const record = records.reportRecord({ task_id: "decision_review", record: { request_id: "r1", result: { status: "LATE_OR_CLOCK_INVALID", received_at_ms: 1_797_000_002_000, expires_at_ms: 1_797_000_000_500, advice: { assessment: "caution" } } } }, 1_797_000_010_000);
  assert.match(record.firstDivergence, /no decision link/);
  assert.equal(record.stages.find(row => row.key === "advisor").join, "missing");
  assert.equal(record.stages.find(row => row.key === "approval").join, "missing");
});

test("reviewer case 09: a process boot is not a decision session and no record has a run binding", () => {
  const markup = html(React.createElement(lane.LaneSummary, {
    lane: "Helm", headline: "No rebound", statusAtMs: 1_797_000_000_000, nowMs: 1_797_000_010_000, identity: [{ label: "Process boot", value: "495dcb3c" }],
    activity: "x", advisor: "none", badges: model.laneBadges({ lane: "Helm", ownerState: "FRESH", ready: true, readinessReasons: [], executionEnabled: false, mode: "paper" }),
    read: state.readState({ pending: false, failed: false, hasData: true }), inspect: { to: "/helm", label: "Inspect" }, decisionsTo: "/decisions",
  }));
  assert.match(markup, /Process boot/);
  assert.match(markup, /Decision session<\/dt><dd><span class="ev-gap"/);
  assert.match(markup, /decision time not published/);
  assert.equal(records.executorRecord(executor()).run, null);
  assert.match(records.RUN_UNBOUND_TEXT, /U1/);
});

test("reviewer case 10: an absent record or an empty filter does not prove no action", () => {
  const cover = records.coverage({ returned: 40, published: 83, complete: true, matching: 7 });
  assert.equal(cover.text, "Returned 40 / published 83 · 43 outside this read");
  assert.match(cover.exportText, /7 matching returned rows/);
  assert.equal(records.coverage({ returned: 40, published: null, complete: false, matching: 0 }).text, "At least 40 readable · published total unknown");
  assert.equal(state.readState({ pending: false, failed: false, hasData: true, empty: true, complete: null }).kind, "partial");
  assert.equal(state.readState({ pending: false, failed: false, hasData: true, empty: true, complete: true }).kind, "empty");
  assert.equal(state.readState({ pending: true, failed: false, hasData: false }).kind, "loading");
  assert.equal(state.readState({ pending: false, failed: true, hasData: false }).kind, "error");
  const filtered = records.filterRecords([records.executorRecord(executor()), records.executorRecord(executor({ id: "E20", pair: "ETH-USDC" }))], { ...records.NO_FILTERS, asset: "ETH-USDC" });
  assert.equal(filtered.length, 1);
});

test("reviewer case 11: replay shows no matched intent and no model call; order to result alone is joined", () => {
  const record = records.executorRecord(executor());
  assert.equal(record.stages.find(row => row.key === "result").join, "joined");
  assert.match(record.firstDivergence, /^cannot attribute: U1/);
  const markup = html(React.createElement(drawer.EvidenceDrawer, { record, position: 0, count: 1, readAtMs: 1_797_000_400_000, onClose() {}, onStep() {} }));
  assert.match(markup, /Replay unavailable/);
  assert.match(markup, /No model call\. No order\. No new market read/);
  assert.match(markup, /cannot attribute: U1/);
  assert.match(markup, /Not bound/);
  assert.doesNotMatch(markup, /Run replay/);
  assert.match(markup, /role="dialog"/);
  assert.match(markup, /aria-modal="true"/);
});

test("reviewer case 12: a contradicted mark and a negative book age cannot quantify a return", () => {
  const marks = model.markRows([{ pair: "ETH-USDC", availability: "unavailable", price: "1444.395", observed_at: null, contradiction: true }]);
  assert.match(marks[0].price.text, /withheld/);
  assert.equal(marks[0].observed.id, "U11");
  assert.equal(model.bookRows([{ pair: "BNB-USDC", book_age_seconds: null, age_malformed: true }])[0].age.id, "U16");
  const badges = model.laneBadges({ lane: "Helm", ownerState: "FRESH", ready: true, readinessReasons: [], incomplete: ["a mark is flagged unavailable by Helm (U11)"], executionEnabled: false, mode: "paper" });
  assert.equal(badges[1].state, "attention");
  assert.equal(badges[2].state, "unknown");
});

test("decision records: (clock, id) order is stable for equal clocks and unclocked records sit apart", () => {
  const a = records.executorRecord(executor({ id: "A", opened_at: 1_797_000_000 }));
  const b = records.executorRecord(executor({ id: "B", opened_at: 1_797_000_000 }));
  const none = records.executorRecord(executor({ id: "C", opened_at: null }));
  const first = records.orderRecords([a, none, b]);
  const second = records.orderRecords([b, a, none]);
  assert.deepEqual(first.ordered.map(r => r.id), ["B", "A"]);
  assert.deepEqual(second.ordered.map(r => r.id), ["B", "A"]);
  assert.deepEqual(first.notEstablished.map(r => r.id), ["C"]);
  assert.equal(new Set([a.key, b.key, none.key]).size, 3);
});

test("export carries the returned scope, filters and cutoff and neutralises formulas", () => {
  const record = records.executorRecord(executor({ pair: "=BTC", close_type: "TAKE_PROFIT", filled_quote: "24" })); // a filled executor: only a fill carries the receipt tier
  const csv = records.exportRecords([record], { coverage: "Returned 1 / published 83", filters: records.NO_FILTERS, cutoffMs: 1_797_000_000_000 }, "csv");
  assert.match(csv.split("\n")[0], /^# Returned 1 \/ published 83/);
  assert.match(csv, /'=BTC/);
  assert.match(csv, /native_paper_receipt/);
  const json = JSON.parse(records.exportRecords([record], { coverage: "c", filters: records.NO_FILTERS, cutoffMs: null }, "json"));
  assert.match(json.scope.note, /not a full window/);
  assert.equal(json.rows[0].run, "unbound (U1)");
});

test("reviewer case 04b: the expired-bid record shows which published value backs it and the other two show none", () => {
  const evidence = [
    executor({ submitted: true, submitted_basis: { basis: "order_id", order_id: "paper-1", submitted_at: 1_797_000_100 } }),
    executor({ id: "E18", submitted: false, submitted_basis: { basis: "flag", order_id: null, submitted_at: null } }),
    executor({ id: "E19", submitted: null, submitted_basis: { basis: null, order_id: null, submitted_at: null } }),
  ].map(row => records.executorRecord(row).bidEvidence);
  assert.deepEqual(evidence, ["bid order paper-1 · submitted 2026-12-11 14:41:40 UTC", null, null]);
});
