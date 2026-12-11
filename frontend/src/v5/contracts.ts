export type AgentStatus = "ready" | "blocked";

export type PaperReadState = "available" | "collecting" | "not_applicable" | "degraded" | "stale";
export interface PaperRiskController {
  operator: Record<string, unknown>;
  native: Record<string, unknown>;
}
export interface PaperRiskData {
  controllers?: Record<string, PaperRiskController>;
  native_entry_holds?: { controller_id: string; reason: string; explanation: string; protected_exits: "preserved" }[];
}
export interface PaperRead {
  schema: "rsibot.v5-paper.read.v1";
  section: string;
  state: PaperReadState;
  reason: string | null;
  bot_id: string | null;
  execution_mode: "paper";
  simulated: true;
  snapshot_id: string | null;
  generated_at_ms: number | null;
  source_at_ms?: number | null;
  observed_at_ms?: number | null;
  read_at_ms?: number;
  stale_reason?: string | null;
  completeness?: string;
  capabilities?: string[];
  data: unknown;
  next_cursor?: string | null;
  source?: Record<string, unknown>;
}

export interface V5Skill {
  id: string;
  name: string;
  content?: string;
}

export interface V5Loop {
  id: string | null;
  name: string;
  frequency_sec: number;
  max_ticks: number;
}

export interface V5Agent {
  id: string;
  name: string;
  description: string;
  task_id: string | null;
  mode: string;
  model: string | null;
  status: AgentStatus;
  blockers: string[];
  tools: string[];
  loops: V5Loop[];
  skills: Pick<V5Skill, "id" | "name">[];
}

export interface V5Session {
  id: string;
  agent_id: string | null;
  loop_id: string | null;
  /** The action that started the row: "inspect", "report" or "loop". */
  kind?: string;
  status: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  summary: string;
  effect: "NONE" | string;
  ticks?: V5Tick[];
  journal?: string;
}

export interface V5Tick {
  id: string;
  status: string;
  at_ms: number;
  summary: string;
  evidence_refs: string[];
  report: string | Record<string, unknown> | null;
  error: string | null;
}

export interface MarketEvidence {
  schema_version?: string;
  snapshot_id?: string | null;
  source_snapshot_ids?: string[];
  available_at_ms?: number | null;
  cutoff_ms?: number | null;
  baseline_binding_hash?: string | null;
  strategy_assessment_eligible?: boolean;
  features?: Record<string, { value: number | string | null; unit: string; status: string }>;
  quality?: Record<string, unknown>;
  lineage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AdvisorTaskProfile {
  task_id: string | null;
  model: string | null;
  enabled?: boolean;
  enablement_error?: "task_enablement_not_published" | "task_enablement_invalid";
  reason: string;
  credential_status?: "READY" | "API_KEY_REQUIRED";
}

export interface V5TaskReport {
  task_id: string;
  status: string;
  effect: "NONE";
  /** Why reports requested before this time cannot be current (advisor-owned reason code). */
  validity_watermark?: { watermark_ms: number; reason: string };
  record: null | {
    request_id?: string;
    snapshot_id?: string;
    result: {
      task_id: string;
      effect: "NONE";
      status?: string;
      coverage_status?: "COMPLETE_OBSERVED_COHORT" | "PARTIAL_OR_UNKNOWN";
      model?: string;
      reason?: string;
      /** Application-written reason a reply failed validation; never model text. */
      rejection?: string;
      requested_at_ms?: number;
      received_at_ms?: number;
      expires_at_ms?: number;
      input_cutoff_ms?: number;
      input_available_at_ms?: number;
      actual_usd?: string | null;
      advice?: {
        assessment?: string;
        summary?: string;
        reason_codes?: string[];
        reason_codes_total?: number;
        evidence_refs?: string[];
        evidence_refs_total?: number;
        truncated_fields?: ('assessment' | 'summary')[];
      };
    };
  };
}

export interface V5BudgetPolicy {
  pilot_usd?: string;
  daily_usd?: string;
  authorized_ceiling_usd?: string;
  remaining_pilot_usd?: string;
}

export interface V5Scheduler {
  enabled?: boolean;
  last_status?: string;
  /** The owner's reason for its latest refusal, when it publishes one (a coming API field; absent today). */
  last_reason?: string;
  last_attempt_ms?: number;
  /** The task of the attempt that started last (set at the start, so it can be newer than last_status). */
  task_id?: string;
  /** The task the owner binds its latest result to; not published today. Only this attributes a refusal to an agent. */
  last_task_id?: string;
  /**
   * The owner's next run per role, only if it publishes one. The three roles share one slot, so a single shared next
   * run is not a role's next run. Today the owner publishes none; the dashboard then says so.
   */
  next_run_by_task?: Record<string, number>;
}

export interface V5FeedRefresh {
  schema_version: "v5-feed-refresh-status.v1";
  state: "HEALTHY" | "FAILED" | "RUNNING" | "NOT_READY" | "UNKNOWN";
  last_attempt_at_ms?: number;
  last_success_at_ms?: number;
  last_success_cutoff_ms?: number;
  observed_at_ms?: number;
  feed_fresh_until_ms?: number;
  feed_freshness?: "FRESH" | "UNAVAILABLE";
  refresher_status?: "CURRENT" | "STALE";
  error?: string;
}

export interface V5Workspace {
  schema_version: "v5-workspace.v1";
  identity: {
    name: string;
    host: string;
    mode: string;
    execution_enabled: boolean;
    baseline_binding: string | null;
    upstream_revision?: string | null;
  };
  context: MarketEvidence | null;
  source_refresh?: V5FeedRefresh;
  advisor: {
    enabled?: boolean;
    model: string | null;
    calls_today: number | null;
    spent_usd: number | string | null;
    reserved_usd: number | string | null;
    task_profiles: AdvisorTaskProfile[];
    latest_by_task?: Record<string, V5TaskReport>;
    budget_policy?: V5BudgetPolicy;
    scheduler?: V5Scheduler;
  };
  agents: V5Agent[];
  sessions: V5Session[];
  source_error: string | null;
  /** Client stamp of this read (set by `readWorkspace`); not an owner field. */
  read_at_ms?: number;
  /** Tasks whose latest report could not be read this time and whose last good report is shown instead (client-made). */
  retained?: Record<string, { failed_at_ms: number; last_good_read_ms: number | null; error: string }>;
}

export interface V5AgentDetail extends V5Agent {
  playbook: string;
  skills: V5Skill[];
  notes: string;
  policy: {
    allowed_tools: string[];
    execution_enabled: boolean;
    tool_policy_mode: string;
    empty_allowlist_means: "deny_all" | "allow_all" | "unknown";
  };
}

export interface V5Settings {
  identity: V5Workspace["identity"];
  budget: V5Workspace["advisor"];
  advisor_enabled_error?: "not a boolean" | null;
  task_profiles?: AdvisorTaskProfile[];
  budget_policy?: V5BudgetPolicy;
  scheduler?: V5Scheduler;
  tool_readiness?: Record<string, unknown>;
  source_readiness?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface V5SessionDetail extends V5Session {
  ticks: V5Tick[];
  journal: string;
}
