import { useQuery } from "@tanstack/react-query";
import type { RecordedMinute } from "@/components/charts/RecordedCandleChart";
import { readCandleStore } from "./candle-store-api";

export const PAIRS = ["BNB-USDC", "BTC-USDC", "ETH-USDC", "SOL-USDC", "XRP-USDC"];
export type Candles = { pair: string; venue: string; volume_unit: string; start: number; end: number; buckets: RecordedMinute[] };
export type Symbols = { rows: { lane: string; pair: string }[] };

export function hasPaperCandlePair(symbols: Symbols | undefined, pair: string) {
  return Array.isArray(symbols?.rows) && symbols.rows.some(row => row?.lane === "okx__spot" && row?.pair === pair);
}

export function latestFinalCandle(buckets: RecordedMinute[] | undefined) {
  if (!Array.isArray(buckets)) return null;
  let latest: { close: number; at: number } | null = null;
  for (const row of buckets) {
    if (!Array.isArray(row) || row[6] !== 1 || typeof row[4] !== "number" || !Number.isFinite(row[4]) || row[4] <= 0 || !Number.isSafeInteger(row[0])) continue;
    const at = (row[0] + 60) * 1000;
    if (Number.isSafeInteger(at) && (!latest || at > latest.at)) latest = { close: row[4], at };
  }
  return latest;
}

type CandleQuery<T> = { isPending: boolean; isError: boolean; error: Error | null; data?: T };

function candleFailure(error: Error | null) {
  const reason = error?.message ?? "";
  return /^(owner_[a-z_]{1,48}|incomplete_snapshot|snapshot_incomplete)$/i.test(reason)
    ? `Candle read failed: ${reason.toLowerCase().replaceAll("_", " ")}` : "Candle read failed";
}

export function paperCandleState(pair: string, symbols: CandleQuery<Symbols>, query: CandleQuery<Candles>, now: number): { view?: Candles; reason: string } {
  if (symbols.isPending) return { reason: "Reading candles" };
  if (symbols.isError) return { reason: candleFailure(symbols.error) };
  if (!Array.isArray(symbols.data?.rows)) return { reason: "Candle catalog incomplete" };
  if (!hasPaperCandlePair(symbols.data, pair)) return { reason: "Pair not listed in the candle store" };
  if (query.isPending) return { reason: "Reading candles" };
  if (query.isError) return { reason: candleFailure(query.error) };
  const view = query.data;
  const latest = latestFinalCandle(view?.buckets);
  if (!view || view.pair !== pair || !latest || latest.at > now) return { reason: "Candle snapshot incomplete" };
  return { view, reason: now - latest.at > 180_000 ? "Latest closed candle is stale" : "" };
}

export function usePaperCandleSymbols(enabled: boolean) {
  return useQuery({ queryKey: ["v5-bots-candle-symbols"], queryFn: () => readCandleStore<Symbols>("symbols"), enabled: query => enabled && query.state.status === "pending", retry: false, staleTime: Infinity, refetchOnWindowFocus: false });
}

export function paperCandleQuery(pair: string, range: string, enabled: boolean) {
  return { queryKey: ["v5-bots-candles", pair, range], queryFn: () => readCandleStore<Candles>("candles", { lane: "okx__spot", pair, range }), enabled, retry: false, staleTime: 55_000, refetchInterval: 60_000 };
}
