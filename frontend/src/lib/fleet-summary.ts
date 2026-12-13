/**
 * Typed client for the server-side fleet summary, `GET /api/v1/servers/{server}/fleet/summary` (schema
 * `fleet-summary.v1`, documented in docs/reference/fleet-summary-v1.md of the rsibot workspace).
 *
 * The server computes fleet PnL, wallet equity, per-bot cards and the Market verdict once; this module only
 * validates the wire shape and exposes it. Nothing here recomputes a number. A section that the server could not
 * produce is `null` and is explained in `missing` / `sections`; callers render only what is present.
 */

export const FLEET_SUMMARY_SCHEMA = 'fleet-summary.v1';
export const FLEET_WALLET_CLAIMS = { 'X-RSIBOT-Wallet-Claims': 'native-account-v1' } as const;

export type FleetSummaryView = 'full' | 'glance';
export type SectionName = 'wallet' | 'pnl' | 'market' | 'bots' | 'fills' | 'incidents';
export type SectionStatus = 'ok' | 'stale' | 'partial' | 'missing';

export type SectionMeta = { status: SectionStatus; observed_at_ms: number | null; stale_after_ms: number | null; reason: string | null };
/** `reason` is an upper-case code (see the contract's reason-code table); `section`-level entries carry no `field`. */
export type MissingItem = { section: SectionName; field?: string; bot?: string; reason: string };

export type Wallet = {
  equity: string; unit: 'USDT' | 'USDC'; observed_at_ms: number; source_bot: string | null;
  valuation_complete: boolean; stale: boolean;
  source?: 'native_account_portfolio';
  account_scope?: { account: 'master_account'; connector: 'okx'; market: 'spot'; identity: string };
  unpriced_assets?: string[]; unpriced_count?: number;
  valuation_basis?: 'native_account_usdc_material_v1'; dust_threshold_usd?: string;
  excluded_dust_assets?: string[]; excluded_dust_count?: number;
};

export type WindowMissing = { bot: string; reason: string; samples?: number; quote?: string | null };
export type WindowBot = {
  bot: string; change: string | null; realized: string | null; unrealized: string | null;
  first_at_ms: number | null; last_at_ms: number | null; samples: number; restarts: number; full: boolean; stale: boolean;
  /** Additive (2026-10-05): unrecorded time this bot's change sums across. Older servers omit it. */
  uncovered_ms?: number;
};
/** One fleet PnL window. `total` is the SUM of per-bot changes (deposit independent); decimals are strings. */
export type PnlWindow = {
  span_ms: number | null; unit: string | null; total: string | null; realized: string | null; unrealized: string | null;
  counted: number; expected: number; partial: boolean; since_ms: number | null; latest_at_ms: number | null; stale: boolean;
  missing: WindowMissing[]; bots?: WindowBot[];
  /** Additive (2026-10-05): unrecorded time inside the window, summed over counted bots; > 0 makes the window incomplete. */
  uncovered_ms?: number;
  /** Full view only (additive): each counted bot whose samples are spaced wider than its read spacing. */
  gaps?: { bot: string; uncovered_ms: number }[];
};
export type PnlWindowName = 'day' | 'week' | 'month' | 'all';
export type Pnl = { unit: string | null } & Record<PnlWindowName, PnlWindow>;

export type VerdictState = 'risk-on' | 'mixed' | 'risk-off';
export type Verdict = {
  state: VerdictState; label: string; score: number; instant_score: number; smoothed: boolean; smoothed_frames: number;
  smoothing_minutes: number; held: boolean; horizon: string; horizon_label: string; components: { id: string; score: number }[];
  advancing: number | null; declining: number | null; unchanged: number | null; valid: number | null; expected: number | null;
};
export type Market = {
  verdict: Verdict;
  frame: { snapshot_id: string; cutoff_ms: number; available_at_ms: number; expires_at_ms: number; source_kind: string; freshness: 'fresh' | 'lagging' | 'stale' | 'future' };
  history_points: number | null;
};

export type Money = { amount: string; unit: string };
export type BotCard = {
  bot: string; display_name: string; generation: 'V1' | 'V2' | 'V3' | 'V4' | null; paper: boolean | null; status: string | null; controllers: number | null;
  lane_at_ms?: number | null; status_at_ms?: number | null; status_stale_after_seconds?: number | null; status_current?: boolean;
  report_at_ms: number | null; report_stale: boolean;
  positions: { held: number; registered: number; current: boolean } | null;
  executors: number | null; executors_basis: 'runtime_active_executors' | 'open_lifecycle_cycles' | null;
  /** `uncovered_ms` is additive (2026-10-27): unrecorded time the day change sums across; older servers omit it. */
  pnl_day: { change: string | null; unit: string | null; partial: boolean; stale: boolean; uncovered_ms?: number } | null;
  net_now: { value: string | null; unit: string; source: 'controller' | 'history' } | null;
  fees: Money | null;
  /** The 24h cycle counts are null for a bot whose reporting publishes no lifecycle projection (V1): unknown, not zero. */
  trades: { lifetime: number | null; opened_24h: number | null; closed_24h: number | null } | null;
  /** Per-pair, per-side trading capability (full: object, glance: one word). Read it with `parseBotTrading`; absent on older servers. */
  trading?: unknown;
  missing: { field: string; reason: string }[];
};
export type Fill = {
  bot: string; fill_id: string; pair: string | null; side: string | null;
  amount: string | null; price: string | null; volume: string | null; fee: string | null; time_ms: number | null;
  /** Attested venue time, independent of the recorded clock used for ordering. */
  execution_timestamp_ms: number | null; execution_timestamp_source: 'okx.fillTime' | null;
};
export type Incidents = { state: 'healthy' | 'degraded' | 'critical' | 'unknown'; open: number; critical: number; warning: number; monitor: 'healthy' | 'degraded' | null; generated_at_ms: number; observed_at_ms: number };

export type FleetSummary = {
  schema_version: typeof FLEET_SUMMARY_SCHEMA; view: 'full'; server: string; generated_at_ms: number;
  sections: Record<SectionName, SectionMeta>; missing: MissingItem[];
  wallet: Wallet | null; pnl: Pnl | null; market: Market | null; bots: BotCard[]; fills: Fill[] | null; incidents: Incidents | null;
};

export type GlanceWindow = Pick<PnlWindow, 'unit' | 'total' | 'partial' | 'counted' | 'expected' | 'stale'>;
/** The Watch view: headline numbers only, under 8 KB. `bots` is capped; `bots_total` / `missing_total` say what was cut. */
export type FleetGlance = {
  schema_version: typeof FLEET_SUMMARY_SCHEMA; view: 'glance'; server: string; generated_at_ms: number;
  sections: Record<SectionName, SectionMeta>; missing: MissingItem[]; missing_total: number;
  wallet: Wallet | null;
  pnl: ({ unit: string | null } & Record<PnlWindowName, GlanceWindow>) | null;
  market: { state: VerdictState; label: string; score: number; horizon_label: string; held: boolean; freshness: Market['frame']['freshness']; cutoff_ms: number } | null;
  bots: {
    bot: string; display_name: string; generation: BotCard['generation']; paper: boolean | null; status: string | null;
    report_stale: boolean; report_at_ms?: number; pnl_day: string | null;
    pnl_day_unit?: string; pnl_day_stale?: boolean;
  }[];
  bot_day_partial?: (boolean | null)[];
  bots_total: number;
  fills: Pick<Fill, 'bot' | 'pair' | 'side' | 'volume' | 'time_ms' | 'execution_timestamp_ms' | 'execution_timestamp_source'>[] | null;
  incidents: Pick<Incidents, 'state' | 'open' | 'critical'> | null;
};

const SECTIONS: SectionName[] = ['wallet', 'pnl', 'market', 'bots', 'fills', 'incidents'];
const STATUSES = ['ok', 'stale', 'partial', 'missing'];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const decimal = (value: unknown): value is string => typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
const MAX_WIRE_TIME_MS = 253402300799999;

function qualifiedSummaryFill(raw: unknown, generatedAtMs: number): Record<string, unknown> {
  if (!object(raw)) throw new FleetSummaryError('Fleet summary fill is invalid.');
  const executed = raw.execution_timestamp_ms;
  const recorded = raw.time_ms;
  // The summary producer emits an attestation only for OKX live receipts from the native owner,
  // then compacts away connector/paper fields. Keep it only when its remaining wire proof
  // is coherent; a malformed additive field never changes the recorded clock or any money.
  const attested = raw.execution_timestamp_source === 'okx.fillTime'
    && integer(executed) && executed > 0 && executed <= MAX_WIRE_TIME_MS
    && integer(recorded) && recorded > 0 && recorded <= MAX_WIRE_TIME_MS
    && executed <= recorded + 5000 && executed <= generatedAtMs + 5000;
  return {
    ...raw,
    execution_timestamp_ms: attested ? executed : null,
    execution_timestamp_source: attested ? 'okx.fillTime' : null,
  };
}

export class FleetSummaryError extends Error {}

/**
 * Validate the envelope and the parts every client relies on. Throws `FleetSummaryError` for a different major
 * schema (the caller should tell the user to update rather than guess) or a malformed body; unknown extra fields
 * are ignored, because `fleet-summary.v1` only ever adds fields.
 */
export function parseFleetSummary(payload: unknown, view: 'full'): FleetSummary;
export function parseFleetSummary(payload: unknown, view: 'glance'): FleetGlance;
export function parseFleetSummary(payload: unknown, view: FleetSummaryView): FleetSummary | FleetGlance {
  if (!object(payload)) throw new FleetSummaryError('Fleet summary is not an object.');
  if (payload.schema_version !== FLEET_SUMMARY_SCHEMA) throw new FleetSummaryError(`Unsupported fleet summary schema ${String(payload.schema_version)}.`);
  if (payload.view !== view) throw new FleetSummaryError(`Fleet summary view ${String(payload.view)} does not match the requested ${view}.`);
  if (typeof payload.server !== 'string' || !integer(payload.generated_at_ms)) throw new FleetSummaryError('Fleet summary identity is invalid.');
  const sections = payload.sections;
  if (!object(sections) || !SECTIONS.every(name => {
    const meta = sections[name];
    return object(meta) && STATUSES.includes(meta.status as string) && (meta.observed_at_ms === null || integer(meta.observed_at_ms)) && (meta.reason === null || typeof meta.reason === 'string');
  })) throw new FleetSummaryError('Fleet summary sections are invalid.');
  if (!Array.isArray(payload.missing) || !payload.missing.every(item => object(item) && SECTIONS.includes(item.section as SectionName) && typeof item.reason === 'string')) throw new FleetSummaryError('Fleet summary missing list is invalid.');
  if (!Array.isArray(payload.bots)) throw new FleetSummaryError('Fleet summary bots are invalid.');
  if (payload.fills !== null && !Array.isArray(payload.fills)) throw new FleetSummaryError('Fleet summary fills are invalid.');
  // A section the server says is present must have its headline number in the documented type.
  const wallet = payload.wallet;
  if (wallet !== null && (!object(wallet) || !decimal(wallet.equity) || typeof wallet.unit !== 'string' || !integer(wallet.observed_at_ms))) throw new FleetSummaryError('Fleet summary wallet is invalid.');
  if (object(wallet) && wallet.source === 'native_account_portfolio') {
    const scope = wallet.account_scope;
    const baseValid = wallet.source_bot === null && (wallet.unit === 'USDT' || wallet.unit === 'USDC')
      && typeof wallet.valuation_complete === 'boolean'
      && object(scope) && scope.account === 'master_account' && scope.connector === 'okx' && scope.market === 'spot'
      && typeof scope.identity === 'string' && scope.identity.trim().length >= 1 && scope.identity.length <= 80
      && Array.isArray(wallet.unpriced_assets) && wallet.unpriced_assets.length <= 16
      && wallet.unpriced_assets.every(asset => typeof asset === 'string' && asset.length > 0 && asset.length <= 80)
      && integer(wallet.unpriced_count) && wallet.unpriced_count >= wallet.unpriced_assets.length
      && wallet.valuation_complete === (wallet.unpriced_count === 0);
    const usdtValid = wallet.unit === 'USDT' && wallet.valuation_basis == null;
    const excluded = wallet.excluded_dust_assets;
    const usdcValid = wallet.unit === 'USDC'
      && wallet.valuation_basis === 'native_account_usdc_material_v1'
      && wallet.dust_threshold_usd === '1'
      && Array.isArray(excluded) && excluded.length <= 16
      && excluded.every(asset => typeof asset === 'string' && asset.length > 0 && asset.length <= 80)
      && new Set(excluded).size === excluded.length
      && integer(wallet.excluded_dust_count) && wallet.excluded_dust_count >= excluded.length
      && (excluded.length === 16 || wallet.excluded_dust_count === excluded.length);
    if (!baseValid || !(usdtValid || usdcValid)) throw new FleetSummaryError('Fleet summary wallet account scope is invalid.');
  }
  const pnl = payload.pnl;
  if (pnl !== null) {
    if (!object(pnl)) throw new FleetSummaryError('Fleet summary PnL is invalid.');
    for (const name of ['day', 'week', 'month', 'all']) {
      const window = pnl[name];
      if (!object(window) || !(window.total === null || decimal(window.total)) || !integer(window.counted) || !integer(window.expected) || typeof window.partial !== 'boolean') throw new FleetSummaryError(`Fleet summary PnL window ${name} is invalid.`);
    }
  }
  const fills = payload.fills === null ? null : payload.fills.map(fill => qualifiedSummaryFill(fill, payload.generated_at_ms as number));
  if (view === 'glance' && object(pnl)) {
    const windows = Object.fromEntries((['day', 'week', 'month', 'all'] as const).map(name => {
      const window = pnl[name] as Record<string, unknown>;
      return [name, { ...window, unit: typeof window.unit === 'string' ? window.unit : null }];
    }));
    return { ...payload, fills, pnl: { ...pnl, ...windows } } as unknown as FleetGlance;
  }
  return { ...payload, fills } as unknown as FleetSummary;
}

export function fleetSummaryPath(server: string, view: FleetSummaryView = 'full'): string {
  // `schema` pins the major version: a server that can only answer another one returns 400 instead of a guess.
  return `/api/v1/servers/${encodeURIComponent(server)}/fleet/summary?${view === 'full' ? '' : `view=${view}&`}schema=${FLEET_SUMMARY_SCHEMA}`;
}

/** Age of a section's observation at `now`, or null when the server has none. Ages are computed by the client, never sent. */
export function sectionAgeMs(meta: SectionMeta, now: number): number | null {
  return meta.observed_at_ms === null ? null : Math.max(0, now - meta.observed_at_ms);
}

/** True when the server marked the section stale or its observation is older than the section's own threshold at `now`. */
export function sectionIsStale(meta: SectionMeta, now: number): boolean {
  const age = sectionAgeMs(meta, now);
  return meta.status === 'stale' || (age !== null && meta.stale_after_ms !== null && age > meta.stale_after_ms);
}
