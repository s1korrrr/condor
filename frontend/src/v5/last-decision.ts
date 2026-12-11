type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const epochMs = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
const word = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;

export type BuyDecision = {
  status: unknown;
  reason: unknown;
  /** The owner's own detail text, when it publishes one. */
  detail: string | null;
  /** The candle (opening time, ms) the decision was taken on, when the owner publishes it. */
  candle_open_ms: number | null;
  event_at_ms: unknown;
  /** "decided": the owner's own decision time. "snapshot": the owner's source time of the snapshot, which is not the decision time. */
  time_basis: "decided" | "snapshot";
};

/**
 * The newest buy decision for one controller from its `custom_info`. The owner's `last_decision {reason, detail,
 * candle_open, at_ms}` is used when it publishes one, with its own decision time. Without it the controller only
 * publishes its current status, and the only time left is the owner's source time of the snapshot (`source_at_ms`); that
 * is labelled as the owner source time, never shown as the decision time.
 */
export function buyDecisionFromInfo(info: Row, snapshotSourceAtMs: unknown): BuyDecision | null {
  const last = record(info.last_decision) ? info.last_decision : null;
  if (last && (word(last.reason) !== null || epochMs(last.at_ms) !== null)) {
    const candle = epochMs(last.candle_open);
    return {
      status: info.modular_status ?? null,
      reason: word(last.reason),
      detail: word(last.detail),
      // The owner's candle open is epoch seconds in the Helm journal and ms here: accept both, keep ms.
      candle_open_ms: candle !== null && candle < 1e11 ? candle * 1000 : candle,
      event_at_ms: epochMs(last.at_ms),
      time_basis: "decided",
    };
  }
  if (info.modular_status == null) return null;
  return { status: info.modular_status, reason: info.modular_reason, detail: null, candle_open_ms: null, event_at_ms: snapshotSourceAtMs, time_basis: "snapshot" };
}
