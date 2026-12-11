import type { SeriesPoint } from "@/features/quant-ops/kit/series";

export const SAMPLE_MS: number;
export const MONEY_SAMPLE_MAX_AGE_MS: number;
export function moneySampleTimeState(atMs: unknown, now: number): 'current' | 'future' | 'stale' | 'unknown';

export type MoneyRow = {
  bot: string; at_ms: number; gap?: string; unit?: string | null; snapshot_at_ms?: number | null;
  equity?: string | null; initial_funding?: string | null; external_flows?: string | null;
  realized?: string | null; unrealized?: string | null; fees?: string | null;
  coins?: Record<string, { realized: string | null; unrealized: string | null }>;
  /** The owner's own run id (boot id) and, for Helm, its image tag and valuation time. Absent on rows written before they were recorded. */
  session_id?: string | null; image_tag?: string | null; valued_at_ms?: number | null;
};
export type SessionBoundary = { at_ms: number; from: string; to: string; fromImage: string | null; toImage: string | null; valuedAt: number | null };
/** Where the owner's run id changes between two consecutive samples with values; rows without an id never make a boundary. */
export function sessionBoundaries(rows: MoneyRow[], bot: string): SessionBoundary[];
export function hasZeroExternalFlows(value: unknown): boolean;
export function moneySinceStart(row: MoneyRow | null): { value: null; reason: string; title?: never } | { value: string; title: string; reason?: never };
export type DailyRow = {
  day: number; samples: number; gaps: number; valid: number; equity_start: string | null; equity_end: string | null;
  equity_change: string | null; realized_change: string | null; first_at_ms: number | null; last_at_ms: number | null;
  equity_valid: number; equity_first_at_ms: number | null; equity_last_at_ms: number | null;
};
export function botRows(rows: MoneyRow[], bot: string): MoneyRow[];
export function series(rows: MoneyRow[], bot: string, field: keyof MoneyRow): SeriesPoint[];
export function latest(rows: MoneyRow[], bot: string): { newest: MoneyRow | null; withValues: MoneyRow | null };
export function holdReturn(closesByCoin: Record<string, [number, number][] | undefined>): { pct: string | null; exact?: string; title?: string; startS: number | null; endS: number | null; missing: string[] };
export function equityChange(rows: MoneyRow[], bot: string): { pct: string | null; exact?: string; title?: string; startMs: number | null; endMs: number | null };

/** Exact strings returned by the shared Python daily report and export CLI. */
export type DailyMoneyRow = {
  day: number; date: string; bot: "v5" | "helm"; unit: string;
  first_at_ms: number | null; last_at_ms: number | null;
  equity_start: string; equity_end: string; equity_change: string; equity_change_pct: string;
  /** First/last samples of the day that carry equity, with their times; UNAVAILABLE (time null) when none. */
  equity_first_observed?: string; equity_first_observed_at_ms?: number | null;
  equity_last_observed?: string; equity_last_observed_at_ms?: number | null;
  realized_pnl: string; fees: string; unrealized_pnl_end: string;
  buys: string; sells: string; fills: string; cash_end: string; held_value_end: string;
  samples: number; expected_samples: number; present_slots: number; value_slots: number;
  /** Slots that have started so far in this UTC day (288 once the day is over); coverage is measured against these. */
  elapsed_slots?: number; in_progress?: boolean;
  missing_slots: number; gaps: number; partial: boolean; data_quality: string;
};
