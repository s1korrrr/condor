import { rationalPercent } from "./format.mjs";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

type Fixed = { n: bigint; p: number };
/**
 * A non-negative owner number as an exact integer and its decimal places. The owner publishes decimal strings, and the
 * condor backend passes safe integers and exact decimal text through as published; a finite JS number (an integer or a
 * float) is read too. Anything else is not a number here.
 */
const fixedPoint = (value: unknown): Fixed | null => {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    text = Number.isInteger(value) && Number.isSafeInteger(value) ? String(value) : /e/i.test(String(value)) ? value.toFixed(30).replace(/0+$/, "").replace(/\.$/, "") : String(value);
  } else return null;
  if (!/^\d{1,30}(?:\.\d{1,30})?$/.test(text)) return null;
  const [, fraction = ""] = text.split(".");
  return { n: BigInt(text.replace(".", "")), p: fraction.length };
};
const toText = ({ n, p }: Fixed): string => {
  const digits = n.toString().padStart(p + 1, "0");
  const text = p ? `${digits.slice(0, -p)}.${digits.slice(-p)}` : digits;
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
};

/** The owner's own decimal text when it published text; a published number is written out in full. */
const verbatim = (raw: unknown, fixed: Fixed): string => typeof raw === "string" ? raw : toText(fixed);

export type RailKind = "daily_loss" | "drawdown";
export type RailLimit = {
  /** The controller (V5) or "Helm". */
  scope: string;
  kind: RailKind;
  rail: string;
  /** Owner decimal texts, verbatim, or null when not published. */
  use: string | null;
  fraction: string | null;
  budget: string | null;
  /** fraction × budget, exact; null unless both are published. */
  limit: string | null;
  /** use as a percentage of the limit; null unless all three are published. */
  usedOfLimit: { value: string; exact: string } | null;
  /** Why a number is missing, in plain words, or null. */
  note: string | null;
};

const RAILS: { kind: RailKind; rail: string; use: string; fraction: string }[] = [
  { kind: "daily_loss", rail: "Daily loss", use: "daily_loss_use", fraction: "max_daily_loss_fraction" },
  { kind: "drawdown", rail: "Drawdown", use: "drawdown_use", fraction: "max_drawdown_fraction" },
];

/**
 * One rail: the owner's configured fraction of its budget against what the owner reports used. The values are not
 * judged. A missing input leaves its own field null and says which one, never a made-up number.
 */
function rail(scope: string, spec: (typeof RAILS)[number], use: unknown, fraction: unknown, budget: unknown, budgetName: string): RailLimit {
  const u = fixedPoint(use), f = fixedPoint(fraction), b = fixedPoint(budget);
  const limit = f && b ? { n: f.n * b.n, p: f.p + b.p } : null;
  let usedOfLimit: RailLimit["usedOfLimit"] = null;
  if (u && limit && limit.n > 0n) {
    const shown = rationalPercent(u.n * 10n ** BigInt(limit.p) * 100n, 10n ** BigInt(u.p) * limit.n, 2);
    usedOfLimit = shown && { value: shown.value, exact: shown.exact };
  }
  const missing = [!u && `${spec.rail.toLowerCase()} use`, !f && `${spec.fraction.replaceAll("_", " ")}`, !b && budgetName].filter(Boolean);
  return {
    scope, kind: spec.kind, rail: spec.rail,
    use: u ? verbatim(use, u) : null, fraction: f ? verbatim(fraction, f) : null, budget: b ? verbatim(budget, b) : null,
    limit: limit ? toText(limit) : null, usedOfLimit,
    note: missing.length ? `not published: ${missing.join(", ")}` : null,
  };
}

/**
 * V5: per controller, from the owner's `native` risk block. The engine measures against the controller's own
 * `pair_quote` budget (configured_limits), so the limit is max fraction × pair_quote.
 */
export function v5RailLimits(controllers: readonly { id?: string; native?: unknown }[] | null | undefined): RailLimit[] {
  return (controllers ?? []).flatMap(controller => {
    const native = record(controller.native) ? controller.native : {};
    const limits = record(native.configured_limits) ? native.configured_limits : {};
    return RAILS.map(spec => rail(controller.id ?? "controller id not published", spec, native[spec.use], limits[spec.fraction], limits.pair_quote, "pair_quote"));
  });
}

/**
 * Helm: from the Helm status risk block. Helm measures against its `risk_reference_quote`. Helm's status does not
 * publish its limit fractions today, so those rows show use only until the owner adds them.
 */
export function helmRailLimits(risk: unknown): RailLimit[] {
  if (!record(risk)) return [];
  const limits = record(risk.configured_limits) ? risk.configured_limits : {};
  return RAILS.map(spec => rail("Helm", spec, risk[spec.use], limits[spec.fraction] ?? risk[spec.fraction], risk.risk_reference_quote, "risk_reference_quote"));
}
