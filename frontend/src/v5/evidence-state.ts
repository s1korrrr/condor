/**
 * The read-state contract every evidence row inherits (design section 5). Pending is not empty; empty needs a successful,
 * complete, scoped read; a failed or partial read never falls through to "no records"; a retained value is allowed only
 * from a last-good read of the same scope and is always dated.
 */
import { retainedState, type RetainedState } from "./evidence-model.ts";

export type ReadKind = "loading" | "empty" | "error" | "retained" | "partial" | "ready";

export interface ReadStateInput {
  pending: boolean;
  failed: boolean;
  /** A last-good value of the same scope is held. */
  hasData: boolean;
  /** The held value has no records (only meaningful when the read succeeded). */
  empty?: boolean;
  /** The owner says the returned scope is the whole scope; null when it does not say. */
  complete?: boolean | null;
  reason?: string | null;
  lastGoodAtMs?: number | null;
  failedAtMs?: number | null;
}

export interface ReadState { kind: ReadKind; retained: RetainedState | null; partial: boolean; text: string }

export function readState(input: ReadStateInput): ReadState {
  if (input.failed && input.hasData) {
    const retained = retainedState({ currentReadFailed: true, lastGoodAtMs: input.lastGoodAtMs ?? null, failedAtMs: input.failedAtMs ?? null, reason: input.reason ?? null });
    return { kind: "retained", retained, partial: false, text: "Retained, not current" };
  }
  if (input.failed) return { kind: "error", retained: null, partial: false, text: input.reason ?? "Read failed" };
  if (input.pending && !input.hasData) return { kind: "loading", retained: null, partial: false, text: "Reading" };
  if (!input.hasData) return { kind: "loading", retained: null, partial: false, text: "Not read yet" };
  if (input.complete === false) return { kind: "partial", retained: null, partial: true, text: "Partial read: the scope is not complete" };
  if (input.empty === true) return input.complete === true ? { kind: "empty", retained: null, partial: false, text: "No records in this complete scope" } : { kind: "partial", retained: null, partial: true, text: "No records returned; completeness is not published" };
  return { kind: "ready", retained: null, partial: false, text: "Read" };
}

/** Several conditions can coexist: the worst one leads, the others stay listed. */
export const KIND_RANK: Record<ReadKind, number> = { error: 0, retained: 1, partial: 2, loading: 3, empty: 4, ready: 5 };
export function worstState(states: readonly ReadState[]): ReadState | null {
  return states.length ? [...states].sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])[0] : null;
}

/** A published time that is not a representable instant is named, never thrown on and never shown as a date. */
export const fmtMs = (value: number | null | undefined): string => value == null ? "" : Number.isFinite(new Date(value).getTime()) ? `${new Date(value).toISOString().slice(0, 19).replace("T", " ")} UTC` : "time not a valid instant";
