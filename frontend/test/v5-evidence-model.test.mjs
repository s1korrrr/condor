import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  ADVISOR_TASKS, advisorMatrix, bookRows, clockRows, dependentTotal, divergenceForExecutor, divergenceForSymbol, fillTier, firstDivergence,
  gapCell, gapIds, gapLabel, laneBadges, markRows, publishedOrGap, replayView, retainedState, returnedOfPublished, stepIndex, v5Extras,
} from "../src/v5/evidence-model.ts";
import { EVIDENCE_GAPS } from "../src/v5/evidence-gaps.generated.ts";

test("the generated gap registry is the one in condor/v5/schemas and every label names text, owner and id", () => {
  execFileSync("node", ["tooling/gen-evidence-gaps.mjs", "--check"], { cwd: new URL("..", import.meta.url) });
  assert.equal(gapIds().length, 25);
  for (const gap of Object.values(EVIDENCE_GAPS)) assert.equal(gapLabel(gap.id), `${gap.text} (${gap.owner}, ${gap.id})`);
  assert.equal(gapLabel("U18"), "decision time not published (hummingbot, U18)");
  assert.throws(() => gapLabel("U999"));
});

test("a missing value is a gap cell, never a blank or a zero; a published zero stays a zero", () => {
  for (const missing of [null, undefined, "", Number.NaN]) assert.deepEqual(publishedOrGap(missing, "U10"), gapCell("U10"));
  assert.deepEqual(publishedOrGap(0, "U10"), { kind: "value", text: "0" });
  assert.deepEqual(publishedOrGap("0", "U10"), { kind: "value", text: "0" });
});

test("four separate badges: ready is not paper-verified, running is not ready, no composite", () => {
  const badges = laneBadges({ lane: "Helm", ownerState: "FRESH", statusAgeS: 4, ready: true, readinessReasons: [], executionEnabled: false, mode: "paper" });
  assert.deepEqual(badges.map(b => b.key), ["process", "readiness", "paper", "authority"]);
  assert.equal(badges[0].state, "ok");
  assert.equal(badges[2].state, "unknown");
  assert.ok(badges[2].reasons.some(reason => reason.includes("U22")) && badges[2].reasons.some(reason => reason.includes("U11")));
  const partial = laneBadges({ lane: "V5", ownerState: "FRESH", ready: true, readinessReasons: [], incomplete: ["fresh_books_required:BNB-USDC"], executionEnabled: false, mode: "paper" });
  assert.equal(partial[0].state, "ok");
  assert.equal(partial[1].state, "attention");
  assert.ok(partial[1].reasons.includes("fresh_books_required:BNB-USDC"));
  const stale = laneBadges({ lane: "V5", ownerState: "STALE", ready: true, readinessReasons: [], executionEnabled: null, mode: null });
  assert.equal(stale[0].state, "attention");
  assert.equal(stale[3].state, "unknown");
  assert.equal(laneBadges({ lane: "V5", ownerState: null, ready: null, readinessReasons: null, executionEnabled: null, mode: null })[1].state, "unknown");
});

test("each clock is its own row and read time never stands in for decision time", () => {
  const rows = clockRows({ readAtMs: 1_797_267_401_000, observedAtMs: 1_797_267_400_000 });
  assert.deepEqual(rows.map(row => row.key), ["decision", "source", "observed", "read", "mark", "advisor_requested", "advisor_completed", "advisor_expires"]);
  const by = Object.fromEntries(rows.map(row => [row.key, row]));
  assert.equal(by.decision.cell.kind, "gap");
  assert.equal(by.decision.cell.id, "U18");
  assert.equal(by.read.cell.kind, "value");
  assert.equal(by.observed.cell.kind, "value");
  assert.notEqual(by.decision.ms, by.read.ms);
  assert.equal(by.source.cell.id, "U3");
  assert.equal(by.mark.cell.id, "U11");
  const advisor = clockRows({ advisor: { requestedAtMs: 1_797_000_000_000, completedAtMs: 1_797_000_005_000, expiresAtMs: 1_797_000_900_000 } });
  assert.equal(advisor.filter(row => row.key.startsWith("advisor") && row.cell.kind === "value").length, 3);
  assert.equal(clockRows({ decisionAtMs: -5 }).find(row => row.key === "decision").cell.kind, "gap");
});

test("retained, not current: both times and the reason are kept and dependents go stale or incomplete", () => {
  const retained = retainedState({ currentReadFailed: true, lastGoodAtMs: 1_797_000_000_000, failedAtMs: 1_797_000_060_000, reason: "Helm read failed (HTTP 503)" });
  assert.equal(retained.label, "retained, not current");
  assert.equal(retained.lastGoodAtMs, 1_797_000_000_000);
  assert.equal(retained.failedAtMs, 1_797_000_060_000);
  assert.equal(retained.reason, "Helm read failed (HTTP 503)");
  assert.equal(retained.dependent, "stale");
  assert.equal(retainedState({ currentReadFailed: true, lastGoodAtMs: null, failedAtMs: null, reason: null }).reason, "read failed; no reason published");
  assert.deepEqual(dependentTotal("123.4", retained), { value: null, text: "stale: depends on a retained read" });
  assert.deepEqual(dependentTotal("123.4", { retained: false }, true), { value: null, text: "incomplete: a part is missing" });
  assert.deepEqual(dependentTotal("123.4", { retained: false }), { value: "123.4", text: null });
  assert.equal(retainedState({ currentReadFailed: false, lastGoodAtMs: 1, failedAtMs: null, reason: null }).retained, false);
});

test("returned N / owner published M, with coverage unknown unless the owner's count is confirmed", () => {
  assert.equal(returnedOfPublished(40, 83, true), "returned 40 / owner published 83");
  assert.equal(returnedOfPublished(40, 83, false), "returned 40 / owner published 83 / coverage unknown");
  assert.equal(returnedOfPublished(40, null, null), "returned 40 / owner published unknown / coverage unknown");
});

test("first divergence: an executor joins order to result by executor id only; everything earlier cannot be attributed", () => {
  const result = divergenceForExecutor({ id: "ex1", submission_at: 1_797_000_000, amount: "0.1", lifecycle: "expired", close_type: "EXPIRED", closed_at: 1_797_000_300, filled_quote: "0" });
  const by = Object.fromEntries(result.rows.map(row => [row.key, row]));
  assert.equal(by.order.join, "missing");
  assert.equal(by.result.join, "joined");
  assert.equal(by.result.link, "ex1");
  assert.equal(by.order.clockMs, 1_797_000_000_000);
  assert.equal(result.firstUnattributable, "advisor");
  assert.equal(result.text, "cannot attribute: U1");
});

test("first divergence: stages on the same instant are not joined by time", () => {
  const same = 1_797_000_000_000;
  const out = firstDivergence({ signal: { present: true, clockMs: same }, advisor: { present: true, clockMs: same }, approval: { present: true, clockMs: same }, order: { present: true, clockMs: same }, result: { present: true, clockMs: same } });
  assert.deepEqual(out.rows.map(row => row.join), ["start", "missing", "missing", "missing", "missing"]);
  assert.equal(out.firstUnattributable, "advisor");
  const joined = firstDivergence(Object.fromEntries(["signal", "advisor", "approval", "order", "result"].map(key => [key, { present: true, joinKey: "ep1" }])));
  assert.equal(joined.firstUnattributable, null);
  assert.equal(joined.text, "chain joined by published ids");
  assert.equal(firstDivergence({ signal: { present: true, joinKey: "a" }, advisor: { present: true, joinKey: "b" } }).firstUnattributable, "advisor");
});

test("first divergence: Helm has no advisor path, which is not silence, and the first break is the approval join", () => {
  const out = divergenceForSymbol({ pair: "BNB-USDC", status: "operator_entry_pause", signal: { at: 1_797_000_000, decision: { enter: false, reason: "not_oversold" } }, last_decision: { at: 1_797_000_005, reason: "operator_entry_pause" } });
  const by = Object.fromEntries(out.rows.map(row => [row.key, row]));
  assert.equal(by.advisor.noPath, true);
  assert.equal(by.advisor.joinGap, "U14");
  assert.equal(by.signal.reason, "no entry: not_oversold");
  assert.equal(by.signal.clockMs, 1_797_000_000_000);
  assert.equal(by.approval.clockMs, 1_797_000_005_000);
  assert.equal(out.firstUnattributable, "approval");
  assert.equal(out.text, "cannot attribute: U1");
});

test("fill tier is derived from the source: paper receipts only, unknown sources are gap U19, never venue-confirmed", () => {
  assert.equal(fillTier("paper", "native_paper_simulation_event").tier, "native_paper_receipt");
  assert.equal(fillTier("paper").label, "native paper-engine receipt");
  for (const [mode, semantics] of [["live", undefined], [undefined, undefined], ["paper", "exchange_event"]]) {
    const tier = fillTier(mode, semantics);
    assert.equal(tier.tier, null);
    assert.equal(tier.gap, "U19");
  }
  assert.notEqual(fillTier("paper").tier, "venue_confirmed");
});

const report = (task, status, received, extra = {}) => ({ task_id: task, status: "ok", effect: "NONE", record: { request_id: `${task}-${received}`, snapshot_id: "snap1", result: { task_id: task, status, model: "claude-sonnet-5-5", requested_at_ms: received - 5000, received_at_ms: received, expires_at_ms: received + 900000, input_cutoff_ms: received - 9000, input_available_at_ms: received - 8000, advice: { assessment: "caution", summary: "range bound", reason_codes: ["low_vol"] }, ...extra } } });

test("advisor matrix: configured vs installed vs observed, with denominators and gaps for what no owner counts", () => {
  const workspace = { advisor: { task_profiles: ADVISOR_TASKS.map(task => ({ task_id: task, enabled: true, model: `m-${task}` })), scheduler: { last_attempt_ms: 1_797_000_100_000, task_id: "source_quality", last_reason: "budget_refused" } } };
  const history = { market_context: [report("market_context", "ACCEPTED", 1_797_000_000_000), report("market_context", "LATE_OR_CLOCK_INVALID", 1_796_999_000_000), report("market_context", "REJECTED", 1_796_998_000_000)], source_quality: [], decision_review: [report("decision_review", "ACCEPTED", 1_797_000_050_000)] };
  const rows = advisorMatrix(workspace, history);
  const by = Object.fromEntries(rows.map(row => [row.task, row]));
  assert.equal(rows.length, 3);
  assert.equal(by.market_context.configured, true);
  assert.equal(by.decision_review.configured, false, "the checked-in profile lists two tasks");
  assert.equal(by.decision_review.installed.text, "installed, enabled", "the installed profile lists three");
  assert.deepEqual(by.market_context.counts, { read: 3, accepted: 1, late: 1, notAccepted: 1 });
  assert.equal(by.market_context.lastAcceptedMs, 1_797_000_000_000);
  assert.equal(by.source_quality.counts.read, 0);
  assert.equal(by.source_quality.lastAcceptedMs, null);
  for (const row of rows) { assert.equal(row.abstentions.id, "U8"); assert.equal(row.suppressed.id, "U9"); assert.equal(row.conflicting.id, "U9"); }
  assert.equal(by.market_context.silence.kind, "value");
  assert.match(by.market_context.silence.text, /scheduler-wide/);
  assert.match(by.market_context.silence.text, /U7/);
  assert.equal(by.market_context.lastAttemptMs, null, "an attempt is attributed to a role only when the owner names the task");
  assert.equal(by.market_context.observedModel.text, "claude-sonnet-5-5");
  const none = advisorMatrix(null, {});
  assert.equal(none[0].installed.kind, "gap");
  assert.equal(none[0].silence.id, "U7");
  assert.equal(none[0].requestedModel.kind, "gap");
});

test("replay view shows the recorded advisor output and names what the record lacks; it holds no decision clock", () => {
  const view = replayView(report("market_context", "ACCEPTED", 1_797_000_000_000));
  assert.equal(view.recorded.assessment.text, "caution");
  assert.equal(view.recorded.reasonCodes.text, "low_vol");
  assert.equal(view.ids.requestId.text, "market_context-1797000000000");
  assert.equal(view.ids.promptHash.kind, "gap");
  assert.equal(view.journalReplayable, false);
  assert.equal(view.replayGap.id, "U20");
  assert.deepEqual(view.missing.map(cell => cell.id), ["U1", "U18", "U8", "U9", "U5"]);
  const clock = Object.fromEntries(view.clocks.map(row => [row.key, row]));
  assert.equal(clock.decision.cell.id, "U18");
  assert.equal(clock.advisor_requested.ms, 1_796_999_995_000);
  assert.equal(clock.advisor_completed.ms, 1_797_000_000_000);
  assert.equal(clock.advisor_expires.ms, 1_797_000_900_000);
  const empty = replayView({ task_id: "decision_review", record: null });
  assert.equal(empty.recorded.status.kind, "gap");
  assert.equal(empty.recorded.summary.kind, "gap");
});

test("book and mark rows: a malformed age and a contradicted mark are never values", () => {
  const books = bookRows([{ pair: "BNB-USDC", book_age_seconds: null, age_malformed: true }, { pair: "ETH-USDC", book_age_seconds: 0.31, age_malformed: false }, { pair: "SOL-USDC", book_age_seconds: null, age_malformed: false }]);
  assert.equal(books[0].age.id, "U16");
  assert.equal(books[1].age.text, "0.31 s");
  assert.equal(books[2].age.id, "U14");
  assert.equal(bookRows(null), null);
  const marks = markRows([{ pair: "ETH-USDC", availability: "unavailable", price: "1444.395", observed_at: null, contradiction: true }, { pair: "BNB-USDC", availability: "available", price: "600", observed_at: 1_797_000_000, contradiction: false }]);
  assert.match(marks[0].price.text, /withheld/);
  assert.equal(marks[0].observed.id, "U11");
  assert.equal(marks[1].price.text, "600");
});

test("V5 observation extras: absent sections are gaps, an incomplete mark set is flagged, the tier comes from the source", () => {
  const reads = [
    { section: "status", observed_at_ms: 1_797_000_000_000, source_at_ms: 1_796_999_999_000, execution_mode: "paper", data: { restored: false } },
    { section: "wallet", observed_at_ms: 1_797_000_000_000, data: { assets: [{ mark_at_ms: 1_797_000_000_000 }, { mark_at_ms: null }] } },
    { section: "risk", observed_at_ms: 1_797_000_000_000, completeness: "partial", stale_reason: "native_accounting_partial", data: { controllers: { bnb: { native: { daily_loss_use: "1.5", hard_account_loss_ceiling: false, missing_mark_policy: "hold_new_acquisitions_only" } } } } },
  ];
  const extras = v5Extras(reads);
  assert.equal(extras.marksIncomplete, true);
  assert.equal(extras.markAtMs, null, "no mark time is claimed when one asset has none");
  assert.equal(extras.controllers[0].dailyLossUse.text, "1.5");
  assert.equal(extras.controllers[0].drawdownUse.id, "U10");
  assert.match(extras.controllers[0].hardAccountLossCeiling.text, /no account-level loss ceiling/);
  assert.equal(extras.controllers[0].missingMarkPolicy.text, "hold_new_acquisitions_only");
  assert.equal(extras.recovery.restored.text, "not restored");
  assert.equal(extras.recovery.startupReconciliation.id, "U13");
  assert.equal(extras.fillTier.tier, "native_paper_receipt");
  const empty = v5Extras(undefined);
  assert.equal(empty.controllers.length, 0);
  assert.equal(empty.marksIncomplete, true);
  assert.equal(empty.recovery.restored.kind, "gap");
});

test("keyboard stepping keeps to the list bounds", () => {
  assert.equal(stepIndex("ArrowDown", 0, 3), 1);
  assert.equal(stepIndex("ArrowDown", 2, 3), 2);
  assert.equal(stepIndex("ArrowUp", 0, 3), 0);
  assert.equal(stepIndex("Home", 2, 3), 0);
  assert.equal(stepIndex("End", 0, 3), 2);
  assert.equal(stepIndex("a", 0, 3), null);
  assert.equal(stepIndex("ArrowDown", 0, 0), null);
});
