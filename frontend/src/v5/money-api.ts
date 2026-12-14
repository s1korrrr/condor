import type { DailyMoneyRow, DailyRow, MoneyRow } from "./money-model.mjs";

export type MoneyRead = { sampler: boolean; started_at_ms: number | null; now_ms: number; range: string; rows: MoneyRow[]; daily: DailyRow[]; daily_report?: DailyMoneyRow[]; recorder_errors: { count: number; last: string | null; at_ms: number | null } };

export async function readViewResponse<T>(response: Response, view: "Money" | "Helm"): Promise<T> {
  if (response.ok) return response.json();
  const body = response.status === 409 ? await response.json().catch(() => null) : null;
  const reason = [body?.gap, body?.reason, body?.detail?.gap, body?.detail?.reason]
    .find(value => typeof value === "string" && value.trim());
  throw Object.assign(new Error(`${view} read failed (HTTP ${response.status})${reason ? `: ${reason.trim()}` : ""}`), { status: response.status });
}

export async function readMoney(range: string, signal?: AbortSignal): Promise<MoneyRead> {
  const response = await fetch(`/api/v5/money?range=${range}`, { credentials: "include", cache: "no-store", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(14_000)]) : AbortSignal.timeout(14_000) });
  return readViewResponse<MoneyRead>(response, "Money");
}
