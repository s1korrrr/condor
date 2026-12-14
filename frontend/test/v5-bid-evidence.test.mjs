// The evidence behind "Unfilled: the entry bid expired": what the owner published, in plain words, never invented.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { frontendModules } from "./helpers/frontend-module.mjs";
import { helmBidEvidence, helmCloseWords } from "../src/v5/helm-decisions.ts";

const { load } = frontendModules({});
const records = load("v5/decision-records.ts");
const { HelmExecutorsTable } = load("v5/HelmDecisions.tsx");
const { EvidenceDrawer } = load("v5/EvidenceDrawer.tsx");

const AT = 1_796_994_371; // 2026-12-11 13:06:11 UTC
const AT_TEXT = "2026-12-11 13:06:11 UTC";
const ID = "7f3a1b2c3d4e5f60718293a4b5c6d7e8c2";
const row = (extra = {}) => ({ id: "E17", pair: "BNB-USDC", state: "TERMINATED", lifecycle: "ended_no_fill", submitted: true, close_type: "EXPIRED", opened_at: AT - 10, closed_at: AT + 300, entry_price: "1", amount: "1", filled_quote: "0", fees: "0", pnl: "0", active: false, ...extra });
const basis = (kind, order_id = null, submitted_at = null) => ({ basis: kind, order_id, submitted_at });

test("an order id and a time are both named", () => {
  assert.equal(helmBidEvidence(row({ submitted_basis: basis("order_id", ID, AT) })), `bid order 7f3a1b2c3d4e… placed ${AT_TEXT}`);
});

test("an order id without a time says the time is not published", () => {
  assert.equal(helmBidEvidence(row({ submitted_basis: basis("order_id", "paper-7") })), "bid order paper-7 placed (time not published)");
});

test("a time without an order id says the id is not published", () => {
  assert.equal(helmBidEvidence(row({ submitted_basis: basis("submission_time", null, AT) })), `bid placed ${AT_TEXT} (order id not published)`);
});

test("an id found only in the order list says so", () => {
  assert.equal(helmBidEvidence(row({ submitted_basis: basis("order_ids", "listed-1") })), "bid order listed-1 placed (time not published) (found in the executor's order list)");
});

test("the owner's flag alone says no id or time is published", () => {
  assert.equal(helmBidEvidence(row({ submitted_basis: basis("flag") })), "the engine says a bid was placed (no order id or time published)");
});

test("an executor from an older status without a basis does not invent one", () => {
  assert.equal(helmBidEvidence(row()), "the basis for this bid is not published in this status");
  assert.equal(helmBidEvidence(row({ submitted_basis: basis(null) })), "the basis for this bid is not published in this status");
});

test("only the expired-bid outcome has evidence", () => {
  assert.equal(helmBidEvidence(row({ submitted: false, submitted_basis: basis("flag") })), null);
  assert.equal(helmBidEvidence(row({ submitted: null, submitted_basis: basis(null) })), null);
  assert.equal(helmBidEvidence(row({ close_type: "TAKE_PROFIT", submitted_basis: basis("order_id", "x", AT) })), null);
});

test("the three existing wordings are unchanged", () => {
  assert.equal(helmCloseWords("EXPIRED", false, true), "Unfilled: the entry bid expired");
  assert.equal(helmCloseWords("EXPIRED", false, false), "Ended before a bid was placed");
  assert.equal(helmCloseWords("EXPIRED", false, null), "Expired; whether a bid was placed is not published");
});

test("the table shows the basis next to the wording, and only for the expired bid", () => {
  const rows = [row({ id: "a".repeat(64), submitted_basis: basis("order_id", ID, AT) }), row({ id: "b".repeat(64), submitted: false, submitted_basis: basis("flag") }), row({ id: "c".repeat(64), submitted: null, submitted_basis: basis(null) })];
  const markup = renderToStaticMarkup(React.createElement(HelmExecutorsTable, { executors: { total: 3, rows } }));
  assert.match(markup, /Unfilled: the entry bid expired<small[^>]*> · bid order 7f3a1b2c3d4e… placed 2026-12-11 13:06:11 UTC<\/small>/);
  // The shared table renders each row twice (the table and the phone list); only the one expired bid carries evidence.
  assert.equal((markup.match(/data-bid-evidence/g) ?? []).length, 2);
  assert.equal((markup.match(/bid order 7f3a1b2c3d4e…/g) ?? []).length, 2);
  assert.match(markup, /Ended before a bid was placed/);
});

test("the decision record and its drawer carry the evidence", () => {
  const record = records.executorRecord(row({ submitted_basis: basis("submission_time", null, AT) }));
  assert.equal(record.outcome, "Unfilled: the entry bid expired");
  assert.equal(record.bidEvidence, `bid placed ${AT_TEXT} (order id not published)`);
  assert.equal(records.executorRecord(row({ submitted: false, submitted_basis: basis("flag") })).bidEvidence, null);
  const markup = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(EvidenceDrawer, { record, position: 0, count: 1, onStep() {}, onClose() {}, readAtMs: AT * 1000 })));
  assert.match(markup, /Bid evidence/);
  assert.match(markup, /order id not published/);
});
