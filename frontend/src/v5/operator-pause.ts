import type { PaperRead } from "./contracts";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const MAX_TEXT = 300;
const MAX_ACKS = 100;

const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? (value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value) : null;
/** A published epoch time; 0 and negative values are the owner's "no time", never a date. */
const epoch = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
const whole = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

export type PauseGroup = {
  controllers: string[]; reason: string | null; sinceMs: number | null; commandId: string | null;
  /** False when any controller of the group comes from a read that is not current (`current: false`); the pause is then past tense. */
  current: boolean;
};

/**
 * The operator pause as the owner publishes it per controller (`risk.controllers.<id>.operator`): one group per
 * distinct reason, start time and command, so five controllers paused by one command read as one pause. Nothing is
 * inferred: a field the owner did not publish stays null and the page says so.
 */
export function operatorPauseGroups(controllers: readonly { id?: string; operator?: unknown; current?: boolean }[]): PauseGroup[] {
  const groups = new Map<string, PauseGroup>();
  for (const controller of controllers) {
    const operator = controller.operator;
    if (!record(operator) || operator.paused !== true) continue;
    const group = { reason: text(operator.reason), sinceMs: epoch(operator.effective_at_ms), commandId: text(operator.command_id) };
    const key = JSON.stringify(group);
    const existing = groups.get(key) ?? { controllers: [], ...group, current: true };
    if (controller.id) existing.controllers.push(controller.id);
    if (controller.current === false) existing.current = false;
    groups.set(key, existing);
  }
  return [...groups.values()];
}

export type AckRow = {
  id: string;
  /** The owner's effective time, else the time it observed a rejected command; null when it published neither. */
  atMs: number | null;
  timeBasis: "effective" | "observed" | null;
  action: string;
  commandId: string;
  /** The owner's own status word, verbatim (applied, rejected, or any other it adds). */
  status: string;
  error: string | null;
  sequence: number | null;
  controllers: number | null;
};

/**
 * The owner's command acknowledgements from the risk read, newest first. Returns null when the read has none
 * published (not an array), which is different from an empty list.
 */
export function acknowledgementRows(read: Pick<PaperRead, "data"> | undefined): { rows: AckRow[]; total: number } | null {
  const data = read?.data;
  const acks = record(data) ? data.acknowledgements : undefined;
  if (!Array.isArray(acks)) return null;
  const rows = acks.filter(record).map((ack, index): AckRow => {
    const effective = epoch(ack.effective_at_ms);
    const observed = epoch(ack.observed_at_ms);
    const commandId = text(ack.command_id) ?? "command id not published";
    const sequence = whole(ack.sequence);
    return {
      id: `${commandId}:${sequence ?? index}:${index}`,
      atMs: effective ?? observed,
      timeBasis: effective !== null ? "effective" : observed !== null ? "observed" : null,
      action: text(ack.action) ?? "action not published",
      commandId,
      status: text(ack.status) ?? "status not published",
      error: text(ack.error),
      sequence,
      controllers: Array.isArray(ack.controller_scope) ? ack.controller_scope.length : null,
    };
  });
  rows.sort((left, right) => (right.atMs ?? -1) - (left.atMs ?? -1) || (right.sequence ?? -1) - (left.sequence ?? -1));
  return { rows: rows.slice(0, MAX_ACKS), total: rows.length };
}
