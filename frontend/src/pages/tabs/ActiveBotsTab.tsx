import { useQuery, useMutation, useQueryClient, skipToken } from "@tanstack/react-query";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  Layers,
  Pause,
  Play,
  Rocket,
  Square,
  TrendingUp,
  Volume2,
} from "lucide-react";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PaperPriceChart } from "@/v5/PaperPriceChart";
import { V5Trades } from "@/v5/V5Trades";
import { PaperPositions } from "@/v5/PaperPositions";
import { EntryPauseBanner, LastFillPerPair } from "@/v5/BotsTruth";
import { OperatorPausePanel } from "@/v5/OperatorPause";
import { operatorPauseGroups } from "@/v5/operator-pause";
import { RailLimitsTable } from "@/v5/RailLimitsTable";
import { v5RailLimits } from "@/v5/risk-limits";
import { newestFirstFills, openExecutorsPartial } from "@/v5/bots-truth";
import { PAIRS, hasPaperCandlePair, paperCandleQuery, paperCandleState, usePaperCandleSymbols, type Candles } from "@/v5/paper-candles";
import { readMoney, type MoneyRead } from "@/v5/money-api";
import type { PaperRead } from "@/v5/contracts";
import { usePaperSnapshot } from "@/v5/usePaperSnapshot";
import { usePaperClock } from "@/v5/usePaperClock";
import { OwnerJournalCondition } from "@/v5/OwnerJournalCondition";
import { parsePaperReadText } from "@/v5/paper-json";
import { PAPER_SNAPSHOT_FRESH_MS, paperAge, paperDimmedSnapshot, paperSnapshotPresentation } from "@/v5/snapshot-presentation";
import { paperReadFailureMessage } from "@/v5/policy";
import { ownerGapWords } from "@/v5/owner-codes";
import { holdControllerTitle, paperCompleteRead, paperControllerCoins, paperNativeHolds, paperSnapshotsAgree } from "@/v5/policy";
import { utcExact } from "@/v5/shown.mjs";
import { ownerTitleText, quantity, usdc } from '@/v5/format.mjs';
import { hasZeroExternalFlows, latest, moneySampleTimeState, SAMPLE_MS } from "@/v5/money-model.mjs";
import { paperAmount, paperExecutorRemaining, paperQuantity, paperQuantityValue, paperCoherentRead, paperRetainedRecords, paperControlState, paperExactAmount, paperLifetimeTotals, paperOpenExecutorCount, paperOrderCount, paperReadState, paperRiskHolds, paperExitProjection, paperRiskUsage, paperRiskControllers, paperSectionAdmissionError, paperSectionError, paperTime, paperWalletInventory, paperLastWalletToKeep, paperLastWalletToShow, paperWalletTotals, paperWords, type PaperLastWallet } from "@/v5/policy";
import { phoneRecordTime } from "@/v5/phone-records";
import { PaperTerminalHistory } from "@/v5/PaperTerminalHistory";
import { DataTable, type TableColumn } from "@/features/quant-ops/kit/DataTable";
import { paperHeartbeat } from "@/features/bots/fleet-health";
import "@/components/bots/fleet-strip.css";

import { NoServerCard } from "@/components/NoServerCard";
import { AggregatedPnlChart } from "@/components/bots/AggregatedPnlChart";
import { ControllerBrowser } from "@/components/bots/ControllerBrowser";
import { DeployBotDialog } from "@/components/bots/DeployBotDialog";
import { PnlSparkline } from "@/components/bots/PnlSparkline";
import { NativeEntryControls } from "@/components/bots/NativeEntryControls";
import { BotsRoster } from "@/components/bots/BotsRoster";
import { FallbackSpinner } from "@/components/ui/FallbackSpinner";

import { useRates } from "@/hooks/useRates";
import { useServer } from "@/hooks/useServer";
import { useServerCapabilities } from "@/hooks/useServerCapabilities";
import { useCondorWebSocket } from "@/hooks/useWebSocket";
import { api, type BotLogEntry, type BotSummary, type ControllerInfo, type ControllerPerformanceSnapshot } from "@/lib/api";
import { formatCurrencyPnl, formatCurrencyVolume, pnlColor } from "@/lib/formatters";
import { botPollingPolicy, botCountLabel, expireNativeBotPage, nativeBotQuote, observedFleetCounts, observedPnlColor } from "@/lib/bot-monitoring";
import { nativeCommandOutcome, nativeControlEligibility, awaitingNativeOwnerTransition, type NativeAction } from "@/lib/native-bot-controls";
import { sessionRevision } from '@/lib/auth-session';


function formatUptime(deployedAt: string | null): string {
  if (!deployedAt) return "—";
  try {
    const deployed = new Date(deployedAt);
    const now = new Date();
    const diffMs = now.getTime() - deployed.getTime();
    if (diffMs < 0) return "—";
    const days = Math.floor(diffMs / 86400000);
    const hours = Math.floor((diffMs % 86400000) / 3600000);
    if (days > 0) return `${days}d ${hours}h`;
    const mins = Math.floor((diffMs % 3600000) / 60000);
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  } catch {
    return "—";
  }
}


// ── Sort types ──

type SortKey =
  | "controller_name"
  | "connector"
  | "trading_pair"
  | "realized_pnl_quote"
  | "unrealized_pnl_quote"
  | "global_pnl_quote"
  | "volume_traded"
  | "deployed_at"
  | "status";

type SortDir = "asc" | "desc";

function compareControllers(a: ControllerInfo, b: ControllerInfo, key: SortKey, dir: SortDir): number {
  let cmp = 0;
  switch (key) {
    case "controller_name":
    case "connector":
    case "trading_pair":
    case "status":
      cmp = (a[key] || "").localeCompare(b[key] || "");
      break;
    case "realized_pnl_quote":
    case "unrealized_pnl_quote":
    case "global_pnl_quote":
    case "volume_traded":
      if (a[key] === null) return b[key] === null ? 0 : 1;
      if (b[key] === null) return -1;
      cmp = a[key] - b[key];
      break;
    case "deployed_at": {
      const aTime = a.deployed_at ? new Date(a.deployed_at).getTime() : 0;
      const bTime = b.deployed_at ? new Date(b.deployed_at).getTime() : 0;
      cmp = aTime - bTime;
      break;
    }
  }
  return dir === "asc" ? cmp : -cmp;
}

// ── Stat Card ──

function StatCard({
  label,
  value,
  icon: Icon,
  valueColor,
}: {
  label: string;
  value: string;
  icon: React.ComponentType<{ className?: string }>;
  valueColor?: string;
}) {
  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3">
      <div className="flex items-center gap-2 mb-1">
        <Icon className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
        <span className="text-xs text-[var(--color-text-muted)] uppercase tracking-wider">
          {label}
        </span>
      </div>
      <p
        className="text-xl font-bold tabular-nums"
        style={valueColor ? { color: valueColor } : {}}
      >
        {value}
      </p>
    </div>
  );
}

// ── Status Dot ──

function StatusDot({ status }: { status: string }) {
  const isStopping = status === "stopping";
  const color =
    status === "running"
      ? "text-[var(--color-green)]"
      : status === "stopped" || status === "error"
        ? "text-[var(--color-red)]"
        : "text-[var(--color-yellow)]";
  return isStopping ? (
    <span className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-[var(--color-yellow)] border-t-transparent" />
  ) : (
    <Circle className={`h-2 w-2 fill-current ${color}`} />
  );
}

// ── Sortable Header ──

function SortHeader({
  label,
  sortKey,
  currentKey,
  currentDir,
  onSort,
  align = "left",
}: {
  label: string;
  sortKey: SortKey;
  currentKey: SortKey;
  currentDir: SortDir;
  onSort: (key: SortKey) => void;
  align?: "left" | "right" | "center";
}) {
  const active = currentKey === sortKey;
  const alignCls =
    align === "right" ? "text-right justify-end" : align === "center" ? "text-center justify-center" : "text-left";

  return (
    <th
      className={`px-4 py-3 text-xs font-medium uppercase tracking-wider text-[var(--color-text-muted)] cursor-pointer select-none hover:text-[var(--color-text)] transition-colors ${alignCls}`}
      aria-sort={active ? currentDir === "asc" ? "ascending" : "descending" : "none"}
    >
      <button type="button" onClick={() => onSort(sortKey)} className={`flex w-full items-center gap-1 ${align === "right" ? "justify-end" : align === "center" ? "justify-center" : ""}`}>
        {label}
        {active ? (
          currentDir === "asc" ? (
            <ChevronUp className="h-3 w-3" />
          ) : (
            <ChevronDown className="h-3 w-3" />
          )
        ) : (
          <span className="w-3" />
        )}
      </button>
    </th>
  );
}

function formatLogTime(ts?: number): string {
  if (!ts) return "";
  try {
    const d = new Date(ts * 1000);
    // UTC and labelled, like every other stamp on the Bots page; browser-local time would shift by the viewer's offset.
    return `${d.toLocaleTimeString("en-GB", { timeZone: "UTC", hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })} UTC`;
  } catch {
    return "";
  }
}

function LogsSection({ logs }: { logs: BotLogEntry[] }) {
  const [filter, setFilter] = useState<"all" | "error" | "general">("all");
  const filtered = filter === "all" ? logs : logs.filter((l) => l.log_category === filter);

  if (logs.length === 0) {
    return (
      <p className="text-xs text-[var(--color-text-muted)] py-2">No logs available</p>
    );
  }

  const errorCount = logs.filter((l) => l.log_category === "error").length;
  const generalCount = logs.filter((l) => l.log_category === "general").length;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        {(["all", "general", "error"] as const).map((f) => {
          const count = f === "all" ? logs.length : f === "error" ? errorCount : generalCount;
          return (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
                filter === f
                  ? f === "error"
                    ? "bg-[var(--color-red)]/15 text-[var(--color-red)]"
                    : "bg-[var(--color-primary)]/15 text-[var(--color-primary)]"
                  : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              {f} ({count})
            </button>
          );
        })}
      </div>
      <div className="max-h-[300px] overflow-y-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] font-mono text-[11px] leading-relaxed">
        {filtered.map((log, i) => (
          <div
            key={i}
            className={`flex gap-2 px-2.5 py-1 border-b border-[var(--color-border)]/20 last:border-b-0 ${
              log.log_category === "error" ? "bg-[var(--color-red)]/5" : ""
            }`}
          >
            <span className="text-[var(--color-text-muted)] shrink-0 tabular-nums">
              {formatLogTime(log.timestamp)}
            </span>
            <span
              className={`break-all ${
                log.log_category === "error" ? "text-[var(--color-red)]" : "text-[var(--color-text)]"
              }`}
            >
              {log.msg || JSON.stringify(log)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Controller Row with actions ──

function ControllerRow({
  ctrl,
  server,
  isSelected,
  onSelect,
  formatPnlValue,
  formatValue,
  sparklineValues,
  isBotStopping,
}: {
  ctrl: ControllerInfo;
  server: string;
  isSelected: boolean;
  onSelect: () => void;
  formatPnlValue: (val: number | null, quote: string) => string;
  formatValue: (val: number | null, quote: string) => string;
  sparklineValues?: number[];
  isBotStopping?: boolean;
}) {
  const queryClient = useQueryClient();
  const { access } = useServerCapabilities();
  const isKilled = ctrl.config?.manual_kill_switch === true;
  const isStopping = ctrl.status === "stopping" || (isBotStopping && !isKilled);

  const toggleMutation = useMutation({
    mutationFn: () => {
      if (!access.controllerMutation) throw new Error("Controller controls are unavailable on this server");
      return isKilled
        ? api.startControllers(server, ctrl.bot_name, [ctrl.controller_id])
        : api.stopControllers(server, ctrl.bot_name, [ctrl.controller_id]);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["bots", server] });
    },
  });

  return (
    <tr
      className={`border-b border-[var(--color-border)]/30 hover:bg-[var(--color-surface-hover)]/50 cursor-pointer transition-colors ${isSelected ? "bg-[var(--color-surface-hover)]/70" : ""}`}
      onClick={onSelect}
    >
      <td className="px-4 py-2.5">
        <div className="flex flex-col">
          <button type="button" className="text-left text-sm font-medium" title={ctrl.controller_name} aria-label={`Open ${ctrl.trading_pair || ctrl.controller_name} controller details`} onClick={(event) => { event.stopPropagation(); onSelect(); }}>
            {ctrl.controller_name}
          </button>
          {ctrl.controller_id && ctrl.controller_id !== ctrl.controller_name && (
            <span className="text-xs text-[var(--color-text-muted)] font-mono truncate" title={ctrl.controller_id}>
              {ctrl.controller_id}
            </span>
          )}
        </div>
      </td>
      <td className="px-4 py-2.5 text-sm text-[var(--color-text-muted)]">
        {ctrl.connector || (access.native ? "Not reported" : "—")}
      </td>
      <td className="px-4 py-2.5 text-sm">{ctrl.trading_pair || "—"}</td>
      {(() => {
        const quote = ctrl.trading_pair?.split("-")[1] || "USDT";
        return (
          <>
            <td
              className="px-4 py-2.5 text-sm text-right tabular-nums font-medium"
              style={{ color: observedPnlColor(ctrl.realized_pnl_quote) }}
            >
              {formatPnlValue(ctrl.realized_pnl_quote, quote)}
            </td>
            <td
              className="px-4 py-2.5 text-sm text-right tabular-nums font-medium"
              style={{ color: observedPnlColor(ctrl.unrealized_pnl_quote) }}
            >
              {formatPnlValue(ctrl.unrealized_pnl_quote, quote)}
            </td>
            <td
              className="px-4 py-2.5 text-sm text-right tabular-nums font-medium"
              style={{ color: observedPnlColor(ctrl.global_pnl_quote) }}
            >
              {formatPnlValue(ctrl.global_pnl_quote, quote)}
            </td>
            <td className="px-2 py-2.5">
              <div className="flex justify-center">
                {sparklineValues && sparklineValues.length >= 2 ? (
                  <PnlSparkline values={sparklineValues} />
                ) : (
                  <span className="text-[10px] text-[var(--color-text-muted)]" title={access.native ? "The native source does not provide controller performance history" : undefined}>{access.native ? "No history" : "—"}</span>
                )}
              </div>
            </td>
            <td className="px-4 py-2.5 text-sm text-right tabular-nums text-[var(--color-text-muted)]">
              {formatValue(ctrl.volume_traded, quote)}
            </td>
          </>
        );
      })()}
      <td className="px-4 py-2.5 text-sm text-right tabular-nums text-[var(--color-text-muted)]">
        {access.native && !ctrl.deployed_at ? <span title="The native source does not provide a deployment timestamp">Not reported</span> : formatUptime(ctrl.deployed_at)}
      </td>
      <td className="px-4 py-2.5">
        <div className="flex items-center gap-1.5 justify-center">
          <StatusDot status={isKilled ? "control_requested" : isStopping ? "stopping" : ctrl.status} />
        </div>
      </td>
      <td className="px-4 py-2.5">
        <div className="flex flex-col items-center justify-center" onClick={(e) => e.stopPropagation()}>
          <button
            onClick={() => toggleMutation.mutate()}
            disabled={!access.controllerMutation || toggleMutation.isPending || isStopping}
            className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
              isStopping
                ? "text-[var(--color-yellow)]"
                : isKilled
                  ? "text-[var(--color-green)] hover:bg-[var(--color-green)]/10"
                  : "text-[var(--color-yellow)] hover:bg-[var(--color-yellow)]/10"
            }`}
            title={
              !access.controllerMutation ? "Controller controls are unavailable on this server" : toggleMutation.isError
                ? `Failed to ${isKilled ? "clear" : "set"} controller kill switch: ${toggleMutation.error instanceof Error ? toggleMutation.error.message : "Unknown error"}`
                : isStopping
                  ? "Stopping..."
                  : isKilled
                    ? "Clear controller kill switch"
                    : "Set controller kill switch"
            }
          >
            {toggleMutation.isPending || isStopping ? (
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : isKilled ? (
              <Play className="h-3.5 w-3.5" />
            ) : (
              <Pause className="h-3.5 w-3.5" />
            )}
          </button>
          {toggleMutation.isError && (
            <span
              className="text-[10px] text-[var(--color-red)] whitespace-nowrap"
              title={toggleMutation.error instanceof Error ? toggleMutation.error.message : "Unknown error"}
            >
              Failed to {isKilled ? "clear" : "set"} switch
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}

// ── Bots Collapsible Section ──

function NativeBotControls({server,botName}: {server:string;botName:string}) {
  const {access,data:capabilities}=useServerCapabilities();
  const queryClient=useQueryClient();
  const [now,setNow]=useState(Date.now);
  const [confirmation,setConfirmation]=useState<NativeAction|null>(null);
  const [authRevision]=useState(sessionRevision);
  type Submitted = {bootId:string;sequence:number;action:NativeAction}|null;
  type Receipt = {state:'verified'|'rejected'|'unknown';message:string}|null;
  type CommandSession = {submitted:Submitted;receipt:Receipt;requestId?:string;pending?:boolean};
  type CommandRequest = {action:NativeAction;requestId:string};
  const sessionKey=['native-control-session',server,botName];
  const session=useQuery<CommandSession>({queryKey:sessionKey,queryFn:skipToken,enabled:false,gcTime:Infinity});
  const submitted=session.data?.submitted ?? null;
  const receipt=session.data?.receipt ?? null;
  // Keep unknown/pending outcomes across owner navigation. Auth changes clear the query cache.
  const settleCommand=(requestId:string, outcome:NonNullable<Receipt>)=>{
    if(authRevision!==sessionRevision())return;
    queryClient.setQueryData<CommandSession>(sessionKey,prior=>
      prior?.requestId===requestId ? {...prior,pending:false,receipt:outcome,submitted:outcome.state==='rejected'?null:prior.submitted} : prior);
  };
  useEffect(()=>{const timer=window.setInterval(()=>setNow(Date.now()),1000);return ()=>window.clearInterval(timer);},[]);
  const status=useQuery({queryKey:['native-bot-status',server,botName],queryFn:()=>api.getNativeBotStatus(server,botName),refetchInterval:5000,staleTime:0,retry:false});
  const allowedStart=capabilities?.capabilities?.native_start===true;
  const eligibility=nativeControlEligibility(status.isError?undefined:status.data,botName,access.botStop,allowedStart,now);
  const waitingForOwner=awaitingNativeOwnerTransition(submitted,eligibility);
  const mutation=useMutation({
    retry:false,
    mutationFn:async({action,requestId}:CommandRequest)=>{
      if(authRevision!==sessionRevision())throw new Error('Authentication session changed.');
      const current=nativeControlEligibility(status.isError?undefined:status.data,botName,access.botStop,allowedStart,Date.now());
      const expected={botName,action,bootId:current.bootId,instanceId:current.instanceId};
      const prior=queryClient.getQueryData<CommandSession>(sessionKey);
      if (!current.allowed || current.action!==action || prior?.pending || awaitingNativeOwnerTransition(prior?.submitted??null,current)) return {result:{httpStatus:409,body:{detail:current.reason || 'Await fresh owner telemetry before requesting another transition.'}},expected};
      queryClient.setQueryData<CommandSession>(sessionKey,{submitted:{bootId:current.bootId,sequence:current.sequence,action},receipt:null,requestId,pending:true});
      const result=await api.nativeBotCommand(server,botName,action);
      return {result,expected};
    },
    onSuccess:({result,expected},{requestId})=>{
      const outcome=nativeCommandOutcome(result,expected);
      settleCommand(requestId,outcome);
      setConfirmation(null);
    },
    onError:(_error,{requestId})=>{
      settleCommand(requestId,{state:'unknown',message:'No verified command outcome was received. Await a fresh owner state transition before retrying.'});
      setConfirmation(null);
    },
    onSettled:()=>{
      if(authRevision!==sessionRevision())return;
      queryClient.invalidateQueries({queryKey:['native-bot-status',server,botName]});
      queryClient.invalidateQueries({queryKey:['bots',server]});
    },
  });
  const pending=mutation.isPending || session.data?.pending===true;
  const disabled=!eligibility.allowed || pending || waitingForOwner;
  const reason=status.isError?'Native status is unavailable. Controls require fresh owner evidence.':waitingForOwner?'Awaiting a fresh owner state transition.':eligibility.reason;
  const action=eligibility.action;
  return <div className="flex max-w-sm flex-col items-end gap-1" onClick={event=>event.stopPropagation()}>
    {confirmation ? <div className="flex flex-wrap items-center justify-end gap-2">
      <span className="text-xs text-[var(--color-text-muted)]">{confirmation==='start'?'Start the registered configuration?':'Stop and reconcile this native strategy?'}</span>
      <button type="button" disabled={disabled||confirmation!==action} onClick={()=>mutation.mutate({action:confirmation,requestId:crypto.randomUUID()})} className="rounded bg-[var(--color-primary)] px-3 py-2 text-xs font-medium text-[var(--color-bg)] disabled:opacity-40">{pending?'Awaiting owner…':`Confirm ${confirmation}`}</button>
      <button type="button" disabled={pending} onClick={()=>setConfirmation(null)} className="px-2 py-2 text-xs text-[var(--color-text-muted)] disabled:opacity-40">Cancel</button>
    </div> : <button type="button" disabled={disabled||!action} onClick={()=>action&&setConfirmation(action)} title={reason || `${action==='start'?'Start':'Stop'} native strategy using its registered configuration`} className="flex items-center gap-1 rounded px-3 py-2 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)]/10 disabled:opacity-40">
      {action==='start'?<Play className="h-3.5 w-3.5"/>:<Square className="h-3.5 w-3.5"/>}
      {pending?'Awaiting owner…':action==='start'?'Start native':action==='stop'?'Stop native':'Lifecycle unavailable'}
    </button>}
    {reason&&<span role="status" className="max-w-xs text-right text-xs text-[var(--color-text-muted)]">{reason}</span>}
    {receipt&&<span role="status" className={`max-w-xs text-right text-xs ${receipt.state==='verified'?'text-[var(--color-green)]':receipt.state==='rejected'?'text-[var(--color-red)]':'text-[var(--color-yellow)]'}`}>{receipt.state==='unknown'&&submitted&&!waitingForOwner?`The command acknowledgement was unavailable. Fresh owner telemetry now reports ${eligibility.state}.`:receipt.message}</span>}
  </div>;
}

function BotRow({ bot, server, onStopInitiated, onStopSettled }: { bot: BotSummary; server: string; onStopInitiated?: (botName: string) => void; onStopSettled?: (botName: string) => void }) {
  const { access } = useServerCapabilities();
  const [showLogs, setShowLogs] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const queryClient = useQueryClient();
  const isStopping = bot.status === "stopping";

  const stopMutation = useMutation({
    mutationFn: () => {
      if (access.native) throw new Error("Native bots require the dedicated lifecycle control endpoint");
      if (!access.botStop) throw new Error("Bot controls are unavailable on this server");
      onStopInitiated?.(bot.bot_name);
      return api.stopBot(server, bot.bot_name);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["bots", server] });
      setConfirmStop(false);
    },
    onSettled: () => {
      onStopSettled?.(bot.bot_name);
    },
  });

  const allLogs: BotLogEntry[] = useMemo(() => {
    return [
      ...(bot.error_logs || []).map((l) => ({ ...l, log_category: "error" as const })),
      ...(bot.general_logs || []).map((l) => ({ ...l, log_category: "general" as const })),
    ].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }, [bot.error_logs, bot.general_logs]);

  return (
    <div>
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 text-sm cursor-pointer hover:bg-[var(--color-surface-hover)]/50 transition-colors"
        onClick={() => setShowLogs(!showLogs)}
      >
        <button type="button" className="p-0.5" aria-label={`Logs for ${bot.bot_name}`} aria-expanded={showLogs} onClick={(event) => { event.stopPropagation(); setShowLogs(!showLogs); }}>
          {showLogs ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
          )}
        </button>
        <StatusDot status={bot.status} />
        <span
          className="font-medium truncate max-w-[250px]"
          title={bot.bot_name}
        >
          {bot.bot_name}
        </span>
        <span className="text-[var(--color-text-muted)]">
          {access.native && bot.controller_count_current !== true ? "Controllers UNAVAILABLE" : `${botCountLabel(bot.num_controllers, access.native, bot.controller_count_current === true)} controller${bot.num_controllers !== 1 ? "s" : ""}`}
        </span>
        {bot.error_count > 0 && (
          <span className="text-[var(--color-yellow)] text-xs">
            {bot.error_count} error{bot.error_count !== 1 ? "s" : ""}
          </span>
        )}
        <span className="ml-auto text-[var(--color-text-muted)] tabular-nums">
          {formatUptime(bot.deployed_at)}
        </span>
        {access.native ? <NativeBotControls key={`${server}:${bot.bot_name}`} server={server} botName={bot.bot_name}/> : isStopping ? (
            <div className="flex items-center gap-1.5 text-[var(--color-yellow)]" onClick={(e) => e.stopPropagation()}>
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
              <span className="text-xs font-medium">Stopping</span>
            </div>
          ) : confirmStop ? (
            <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
              <button
                onClick={() => stopMutation.mutate()}
                disabled={!access.botStop || stopMutation.isPending}
                className="rounded px-2 py-1 text-xs font-medium bg-[var(--color-red)] text-white hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                {stopMutation.isPending ? "Stopping..." : "Confirm"}
              </button>
              <button
                onClick={() => setConfirmStop(false)}
                className="rounded px-2 py-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              disabled={!access.botStop}
              onClick={(e) => { e.stopPropagation(); setConfirmStop(true); }}
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--color-red)] hover:bg-[var(--color-red)]/10 transition-colors disabled:opacity-40"
              title={access.botStop ? "Stop bot" : "Bot controls are unavailable on this server"}
            >
              <Square className="h-3 w-3" />
              Stop
            </button>
          )}
      </div>
      {showLogs && (
        <div className="px-4 pb-3 pt-1">
          <LogsSection logs={allLogs} />
        </div>
      )}
      {stopMutation.isError && (
        <div className="px-4 py-2 text-xs text-[var(--color-red)]">
          Failed to stop bot: {stopMutation.error instanceof Error ? stopMutation.error.message : "Unknown error"}
        </div>
      )}
    </div>
  );
}

function BotsSection({ bots, server, onStopInitiated, onStopSettled }: { bots: BotSummary[]; server: string; onStopInitiated?: (botName: string) => void; onStopSettled?: (botName: string) => void }) {
  const [expanded, setExpanded] = useState(true);
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
      <button
        className="flex w-full items-center gap-2 px-4 py-3 text-left hover:bg-[var(--color-surface-hover)] transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <Chevron className="h-4 w-4 text-[var(--color-text-muted)]" />
        <span className="font-medium">Bots</span>
        <span className="text-sm text-[var(--color-text-muted)]">({bots.length})</span>
      </button>
      {expanded && (
        <div className="border-t border-[var(--color-border)] divide-y divide-[var(--color-border)]/30">
          {bots.map((bot) => (
            <BotRow key={bot.bot_name} bot={bot} server={server} onStopInitiated={onStopInitiated} onStopSettled={onStopSettled} />
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main Page ──

const PAPER_SECTIONS = {
  wallet: "fleet/summary", positions: "fleet/holdings", fills: "fleet/fills?limit=100",
  executors: "executors", risk: "risk", decisions: "decisions",
  history: "controller-performance/history?interval=5m&limit=200",
} as const;

type PaperRow = Record<string, unknown>;
const paperObject = (value: unknown): PaperRow => value && typeof value === "object" && !Array.isArray(value) ? value as PaperRow : {};

function PaperBadge({ children, state }: { children: React.ReactNode; state?: string }) {
  return <span className="paper-badge" data-state={state}>{children}</span>;
}

export function paperHoldSentence(controllers: { id?: string; current?: boolean; operator: { paused?: unknown; emergency?: unknown }; native?: { protected_exits?: unknown }; entryHold?: boolean | null }[], holds: { label: string; reason?: string }[], nativeHolds: ReturnType<typeof paperNativeHolds> = [], coins: ReadonlyMap<string, string> = new Map()): string | null {
  const emergency = controllers.filter(controller => controller.operator.emergency === true);
  const paused = controllers.filter(controller => controller.operator.paused === true);
  const latched = controllers.filter(controller => controller.entryHold === true && !nativeHolds.some(hold => hold.controller_id === controller.id));
  const reasons = [...new Set(holds.map(item => item.label))];
  if (!emergency.length && !paused.length && !latched.length && !reasons.length && !nativeHolds.length) return null;
  const label = (id: string) => coins.get(id) ?? id;
  const names = (rows: typeof controllers) => [...new Set(rows.map(controller => controller.id).filter((id): id is string => !!id).map(label))].join(", ");
  const halt = emergency.length ? `The owner reports an emergency halt${names(emergency) ? ` for ${names(emergency)}` : ""}: buying is stopped.` : "";
  const pause = paused.length ? `Buying is paused by an operator${names(paused) ? ` for ${names(paused)}` : ""}.` : "";
  const native = latched.length ? `Buying is held${names(latched) ? ` for ${names(latched)}` : " by the native entry latch"}.` : "";
  const receipts = nativeHolds.length ? `Buying is held: ${[...new Set(nativeHolds.map(hold => `${label(hold.controller_id)}: ${paperWords(hold.reason)}${hold.controllerPublished ? "" : " (controller details not published)"}`))].join("; ")}.` : "";
  const owner = reasons.length ? `Buying is held: ${reasons.join(", ")}.` : "";
  const controls = holds.some(hold => hold.reason === "paper_controls_unavailable") ? "The owner reports paper controls are unavailable: the runtime refuses all native ticks and exits until the control-store failure is resolved." : "";
  const exits = !emergency.length && !reasons.length && !nativeHolds.length && controllers.length > 0 && controllers.every(controller => controller.current === true && controller.native?.protected_exits === "preserved") ? "The owner reports protective exits are preserved by entry controls." : "";
  return [halt, pause, native, receipts, owner, controls, exits].filter(Boolean).join(" ");
}

const paperMoneyDecimal = (value: unknown): value is string => typeof value === "string" && value.length <= 128 && /^-?\d+(\.\d{1,30})?$/.test(value);
const SHOW_TODAY_WITH_MISSING_SAMPLES = true;
type PaperMoney = Pick<MoneyRead, "range" | "now_ms" | "daily"> & Partial<Pick<MoneyRead, "rows">>;

export function paperMoneyTiles({ walletRead, accountingRead, snapshot, complete, now, valuesAt = now, money }: { walletRead?: PaperRead; accountingRead?: PaperRead; snapshot?: PaperRead; complete: boolean; now: number; valuesAt?: number; money?: PaperMoney }) {
  const current = (read?: PaperRead) => complete && !!read && paperCompleteRead(read, valuesAt) && !!snapshot && read.bot_id === snapshot.bot_id && paperSnapshotsAgree([read, snapshot]) && typeof read.generated_at_ms === "number" && read.generated_at_ms <= now;
  const ownerAt = snapshot?.generated_at_ms;
  const staleOwner = typeof ownerAt === "number" && now - ownerAt > PAPER_SNAPSHOT_FRESH_MS;
  const recorded = money?.range === "7d" ? latest(money.rows ?? [], "v5").newest : null;
  const sample = recorded && !recorded.gap && recorded.unit === "USDC" &&
    moneySampleTimeState(recorded.at_ms, now) === "current" ? recorded : null;
  const useMoney = !complete || (sample !== null && staleOwner && sample.at_ms > ownerAt);
  const wallet = useMoney ? sample && {
    equity_quote: sample.equity, initial_funding_quote: sample.initial_funding, external_cash_flows_quote: sample.external_flows,
  } : current(walletRead) ? paperObject(walletRead?.data) : null;
  const accounting = !useMoney && current(accountingRead) ? paperLifetimeTotals(accountingRead, snapshot, valuesAt) : null;
  const walletAt = useMoney ? sample?.at_ms : walletRead?.generated_at_ms;
  const accountingAt = useMoney ? sample?.at_ms : accountingRead?.generated_at_ms;
  const asOf = (at: unknown) => typeof at === "number" && at <= now && utcExact(at) ? `As of ${utcExact(at)} · ${paperAge(now - at)} ago` : "Owner time not published";
  const tile = (label: string, value: unknown, at: unknown, why: string, detail = "", sampled = useMoney && sample !== null) => {
    const exact = paperMoneyDecimal(value) ? value : undefined;
    return { label, value: exact !== undefined ? usdc(exact) : "—", exact,
      note: exact !== undefined ? `${sampled ? "Money sample · " : ""}${asOf(at)}${detail}` : why,
      sampled };
  };
  let net: string | null = null;
  const zeroFlows = hasZeroExternalFlows(wallet?.external_cash_flows_quote);
  if (wallet && zeroFlows && paperMoneyDecimal(wallet.equity_quote) && paperMoneyDecimal(wallet.initial_funding_quote)) {
    const places = Math.max(wallet.equity_quote.split(".")[1]?.length ?? 0, wallet.initial_funding_quote.split(".")[1]?.length ?? 0);
    const scaled = (value: string) => BigInt(value.replace(".", "") + "0".repeat(places - (value.split(".")[1]?.length ?? 0)));
    const difference = scaled(wallet.equity_quote) - scaled(wallet.initial_funding_quote);
    const digits = (difference < 0n ? -difference : difference).toString().padStart(places + 1, "0");
    net = `${difference < 0n ? "-" : ""}${places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits}`;
  }
  const day = Math.floor(now / 86_400_000) * 86_400_000;
  const today = Array.isArray(money?.daily) ? money.daily.find(row => row?.day === day) : undefined;
  const moneyCurrent = money?.range === "7d" && typeof money.now_ms === "number" && money.now_ms <= now && !paperSnapshotPresentation(money.now_ms, now, false).stale;
  const sampleHasEquity = sample !== null && paperMoneyDecimal(sample.equity);
  const equityFirstAt = today?.equity_first_at_ms;
  const elapsedSlots = sample ? Math.floor((sample.at_ms - day) / SAMPLE_MS) + 1 : 0;
  const todayComplete = moneyCurrent && sampleHasEquity && today?.day === day && today.equity_last_at_ms === sample.at_ms &&
    typeof equityFirstAt === "number" && equityFirstAt >= day && equityFirstAt - day < SAMPLE_MS && equityFirstAt < sample.at_ms &&
    Number.isInteger(today.samples) && today.samples >= 2 && Number.isInteger(today.gaps) && today.gaps >= 0 && today.gaps <= today.samples &&
    Number.isInteger(today.valid) && Number.isInteger(today.equity_valid) && today.equity_valid >= 2 && today.equity_valid <= today.valid && today.equity_valid <= elapsedSlots &&
    paperMoneyDecimal(today.equity_start) && paperMoneyDecimal(today.equity_end);
  // The dimmed group is labeled as a retained owner snapshot.
  const retainedOwner = staleOwner && !useMoney;
  const showToday = !retainedOwner && todayComplete && (SHOW_TODAY_WITH_MISSING_SAMPLES || elapsedSlots === today.equity_valid);
  const gap = recorded?.gap ? `Money sample gap · ${ownerGapWords(recorded.gap)}` : null;
  const todayWhy = !moneyCurrent ? "No current Money read"
    : gap ?? (!sample ? "No current Money sample recorded"
      : !sampleHasEquity ? "Latest Money sample has no equity"
      : typeof equityFirstAt === "number" && equityFirstAt >= day + SAMPLE_MS ? "Today's 00:00 UTC sample is missing, so the change cannot cover the whole day"
      : retainedOwner && todayComplete ? "UTC-day change is unavailable in the retained owner snapshot"
      : "No complete current UTC-day Money row recorded");
  const walletWhy = useMoney ? gap ?? "Wallet value is unavailable in the Money sample"
    : `Complete current owner wallet required${walletRead?.reason ? `: ${paperWords(walletRead.reason)}` : ""}`;
  const accountingWhy = useMoney ? gap ?? "Value is unavailable in the Money sample" : "Complete current owner lifetime accounting required";
  return [
    tile("Wallet equity", wallet?.equity_quote, walletAt, walletWhy),
    tile("Since start", net, walletAt, !wallet ? walletWhy : !zeroFlows ? "Owner external cash flows are not exactly zero" : "Owner equity or initial funding not published"),
    tile("Today", showToday ? today.equity_change : null, today?.equity_last_at_ms, todayWhy, showToday && elapsedSlots > today.equity_valid ? ` · ${elapsedSlots - today.equity_valid} of ${elapsedSlots} samples missing` : "", showToday),
    tile("Profit from closed trades", useMoney ? sample?.realized : accounting?.realized_pnl_quote, accountingAt, accountingWhy),
    tile("Coins still held", useMoney ? sample?.unrealized : accounting?.unrealized_pnl_quote, accountingAt, accountingWhy),
    tile("Fees paid", useMoney ? sample?.fees : accounting?.fees_paid_quote, accountingAt, accountingWhy),
  ];
}

function PaperMetric({ label, value, note, exact }: { label: string; value: React.ReactNode; note?: string; exact?: string }) {
  return <div className="paper-metric"><dt>{label}</dt><dd title={ownerTitleText(exact)}>{value}</dd>{note && <small>{note}</small>}</div>;
}

function PaperRecords({ read, positions, executors, now, valuesAt = now, kind }: { read?: PaperRead; positions?: PaperRead; executors?: PaperRead; now: number; valuesAt?: number; kind: "fills" | "executors" | "positions" }) {
  const [copied, setCopied] = useState("");
  const [copyError, setCopyError] = useState(false);
  const completeRows = paperRetainedRecords(read, valuesAt);
  const rows = (kind === "fills" ? newestFirstFills(completeRows, row => phoneRecordTime(row, now, read?.generated_at_ms)) : completeRows) ?? [];
  const orderingExecutors = kind === "positions" && executors?.snapshot_id === read?.snapshot_id ? paperRetainedRecords(executors, now) ?? [] : [];
  const phoneNewestAt = (row: PaperRow) => {
    const executor = kind === "positions" ? orderingExecutors.find(candidate => candidate.executor_id === row.executor_id) : undefined;
    return phoneRecordTime(executor ?? row, now, executor ? executors?.generated_at_ms : read?.generated_at_ms);
  };
  const idKey = kind === "fills" ? "trade_id" : kind === "positions" ? "position_id" : "executor_id";
  const unit = (row: PaperRow) => typeof row.unit === "string" ? row.unit : "USDC";
  const base = (row: PaperRow) => String(row.trading_pair ?? "").split("-")[0] || "base units";
  const exactAmount = (value: unknown, denomination: string, places = 4) => <span title={ownerTitleText(typeof value === "string" ? value : undefined)}>{paperAmount(value, denomination, places)}</span>;
  const rowQuantity = (row: PaperRow) => kind === "executors" ? paperExecutorRemaining(row).value : row.quantity;
  const quantityText = (row: PaperRow) => paperQuantity(rowQuantity(row), base(row));
  const detailAmount = (value: unknown, denomination: string, isQuantity = false) => {
    const exact = paperExactAmount(value, denomination);
    return exact === "Not published" ? exact : <span title={ownerTitleText(String(value))}>{isQuantity ? quantity(value, denomination) : usdc(value, denomination)}</span>;
  };
  const columns: TableColumn<PaperRow>[] = [
    { id: "id", header: kind === "fills" ? "Fill ID" : kind === "positions" ? "Position ID" : "Executor ID", value: row => String(row[idKey] ?? "Not published"), size: 180, cell: row => <button className="paper-copy" onClick={() => { const id = String(row[idKey] ?? ""); void navigator.clipboard.writeText(id).then(() => { setCopied(id); setCopyError(false); }, () => setCopyError(true)); }} title="Copy full owner ID">{copied === row[idKey] ? "Copied" : String(row[idKey] ?? "Not published")}</button> },
    { id: "pair", header: "Pair", value: row => String(row.trading_pair ?? "Not published"), size: 130 },
    { id: "state", header: kind === "fills" ? "Side" : "State", value: row => paperWords(row.side ?? row.state), size: 150 },
    { id: "quantity", header: kind === "executors" ? "Remaining close" : "Quantity", kind: "number", value: row => paperQuantityValue(rowQuantity(row)), searchText: quantityText, cell: row => {
      const raw = rowQuantity(row);
      const label = kind === "executors" ? paperExecutorRemaining(row).label : null;
      return <span title={ownerTitleText(typeof raw === "string" ? raw : undefined)}>{quantityText(row)}{label && <small className="paper-caption"> · {label}</small>}</span>;
    }, size: 180 },
    ...(kind === "fills" ? [
      { id: "price", header: "Fill price", value: (row: PaperRow) => paperAmount(row.price, "USDC"), cell: (row: PaperRow) => exactAmount(row.price, "USDC"), size: 160 },
      { id: "fee", header: "Fee", value: (row: PaperRow) => paperAmount(row.fee_amount, String(row.fee_currency ?? "unit not published")), cell: (row: PaperRow) => exactAmount(row.fee_amount, String(row.fee_currency ?? "unit not published")), size: 160 },
      { id: "time", header: "Filled at · UTC", value: (row: PaperRow) => paperTime(row.event_at_ms, now), size: 330 },
    ] : [{ id: "basis", header: "Remaining basis", value: (row: PaperRow) => paperAmount(row.remaining_basis_quote, unit(row)), cell: (row: PaperRow) => exactAmount(row.remaining_basis_quote, unit(row)), size: 175 }]),
    ...(kind === "executors" ? [
      { id: "realized", header: "Realized PnL", value: (row: PaperRow) => paperAmount(row.realized_pnl_quote, unit(row), 6), cell: (row: PaperRow) => exactAmount(row.realized_pnl_quote, unit(row), 6), size: 180 },
      { id: "unrealized", header: "Unrealized PnL", value: (row: PaperRow) => paperAmount(row.unrealized_pnl_quote, unit(row), 6), cell: (row: PaperRow) => exactAmount(row.unrealized_pnl_quote, unit(row), 6), size: 180 },
      { id: "closed", header: "Closed at · UTC", value: (row: PaperRow) => paperTime(row.close_at_ms, now), size: 330 },
    ] : []),
    { id: "detail", header: "Owner detail", value: row => String(row.executor_id ?? ""), size: 340, wrap: true, cell: row => <details><summary>Expand record</summary><dl className="paper-detail"><dt>Executor</dt><dd>{String(row.executor_id ?? "Not published")}</dd><dt>Controller</dt><dd>{String(row.controller_id ?? "Not published")}</dd>{kind === "positions" && <><dt>Protected exit</dt><dd>{paperExitProjection(row, positions, executors, now).verified ? paperWords(paperExitProjection(row, positions, executors, now).protectedExit) : paperExitProjection(row, positions, executors, now).reason}</dd></>}{kind === "executors" && <><dt>Terminal receipt</dt><dd>{paperWords(row.terminal)}</dd><dt>Close reason</dt><dd>{paperWords(row.close_type)}</dd><dt>Remaining basis</dt><dd>{detailAmount(row.remaining_basis_quote, unit(row))}</dd><dt>Remaining close</dt><dd>{detailAmount(row.remaining_close_quantity, base(row), true)}</dd>{paperExecutorRemaining(row).label && <><dt>Order remaining</dt><dd>{detailAmount(row.remaining_order_quantity, base(row), true)}</dd></>}{paperExecutorRemaining(row).recoveryState && <><dt>Recovery state</dt><dd>{paperWords(paperExecutorRemaining(row).recoveryState)}</dd></>}<dt>Residual inventory</dt><dd>{detailAmount(row.quantity, base(row), true)}</dd><dt>Realized PnL</dt><dd>{detailAmount(row.realized_pnl_quote, unit(row))}</dd><dt>Unrealized PnL</dt><dd>{detailAmount(row.unrealized_pnl_quote, unit(row))}</dd><dt>Fees paid</dt><dd>{detailAmount(row.cum_fees_quote, unit(row))}</dd></>}</dl></details> },
  ];
  return <section className="paper-section"><div className="paper-section-heading"><h2>{kind === "positions" ? "Holdings" : kind === "fills" ? "Recent fills" : "Executors"}</h2><PaperBadge state={read ? paperReadState(read, now) : "collecting"}>{paperWords(read ? paperReadState(read, now) : "collecting")}</PaperBadge></div><p className="paper-caption">{paperTime(read?.generated_at_ms, now)} · Bounded owner records, not lifetime totals. Search, filter or resize columns.</p>{read?.completeness === "partial" && <p className="paper-caption">Partial retained window · not lifetime history. Fills retain at most 500 rows; executors retain active rows and at most 100 closed rows. Paging restores only this owner window. Counts describe displayed rows, not complete totals.</p>}{read?.reason && <p className="paper-caption">{paperWords(read.reason)}</p>}{completeRows === null ? <p className="paper-caption">Incomplete or stale owner read. Record counts and totals are not published.</p> : <DataTable rows={rows} columns={columns} rowId={(row, index) => String(row[idKey] ?? index)} label={`Paper ${kind}`} phoneNewestAt={phoneNewestAt} pageSize={8} emptyText={read?.data == null ? "Owner records are not available in this snapshot." : read.completeness === "partial" ? "No rows in this partial window; absence does not prove no activity." : "No records in this owner snapshot."} maxHeight={360} exportName={`paper-${kind}`} />}{read?.next_cursor && <p className="paper-caption">More records exist beyond this page; totals must not be inferred from these rows.</p>}{copyError && <p role="alert">Copy was unavailable. Select the owner ID to copy it manually.</p>}</section>;
}

class PaperSectionBoundary extends Component<{ name: string; resetKey: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous: Readonly<{ resetKey: string }>) {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? <section className="v5-error-panel" role="alert">{this.props.name} could not be rendered. Other owner sections remain available.</section> : this.props.children;
  }
}

function PaperSectionContent({ render }: { render: () => ReactNode }) { return render(); }

function PaperIsolatedSection({ name, resetKey, render, pending }: { name: string; resetKey: string; render: () => ReactNode; pending?: string }) {
  if (pending) return <section className="paper-section"><h2>{name}</h2><p className="paper-caption" role="status">{pending}</p></section>;
  return <PaperSectionBoundary name={name} resetKey={resetKey}><PaperSectionContent render={render} /></PaperSectionBoundary>;
}

type PaperMarket = { priceReasons: Record<string, string>; prices: Record<string, Candles | undefined>; money?: MoneyRead; pair: string; range: string; setPair: (pair: string) => void; setRange: (range: string) => void; view?: Candles; reason: string };

export function PaperWorkspace({ reads, safetyReads = [], accountingRead, accountingError = false, money, complete = true, readFailed = false, now, valuesAt = now, reportAt, heartbeat, bot, asOf = null, snapshotStamp, market }: { reads: PaperRead[]; safetyReads?: PaperRead[]; accountingRead?: PaperRead; accountingError?: boolean; money?: PaperMoney; complete?: boolean; readFailed?: boolean; now: number; valuesAt?: number; reportAt: number | null; heartbeat: string; bot: string; asOf?: number | null; snapshotStamp?: ReactNode; market?: PaperMarket }) {
  // asOf labels retained values, not current state. The separate valuesAt admits only display values;
  // states, safety evidence and timestamps still use now.
  const notCurrent = asOf === null ? null : `Not current · values from ${paperTime(asOf, now)}`;
  const riskEvidence = [...new Set([...reads.filter(read => read.section === 'risk'), ...safetyReads])];
  const holds = [...new Map(riskEvidence.flatMap(read => paperRiskHolds(read).map(hold => ({...hold, receivedAt: read.generated_at_ms}))).map(hold => [hold.reason, hold])).values()];
  const hold = holds.length > 0;
  const errors = reads.map(read => paperSectionError(read) ?? (typeof read.reason === "string" && read.reason.includes("schema invalid") ? read.reason : null)).filter(Boolean);
  reads = reads.map(read => paperSectionError(read) ? { schema: "rsibot.v5-paper.read.v1", section: typeof read.section === "string" ? read.section : "unknown", state: "degraded", execution_mode: "paper", simulated: true, bot_id: null, snapshot_id: null, generated_at_ms: null, data: null, reason: paperSectionError(read), completeness: "unavailable" } : read);
  const bySection = Object.fromEntries(reads.map(read => [read.section, read]));
  const resetKey = reads.map(read => `${read.section}:${read.snapshot_id}:${read.state}`).join("|");
  const pending = (...sections: string[]) => !complete && sections.some(section => !bySection[section])
    ? readFailed ? "Owner section unavailable" : "Reading owner section…" : undefined;
  const wallet = paperObject(bySection.wallet?.data);
  const walletTotals = paperWalletTotals(bySection.wallet, valuesAt);
  // When a mark is missing the owner withholds equity; show the last complete equity with its time, never a guess.
  const lastWallet = useRef<PaperLastWallet | null>(null);
  const keep = paperLastWalletToKeep(bot, walletTotals, bySection.wallet, now);
  if (keep) lastWallet.current = keep;
  const previousWallet = !walletTotals && complete ? paperLastWalletToShow(lastWallet.current, bot, bySection.wallet, now) : null;
  const walletWhy = paperWords(String(bySection.wallet?.reason ?? paperObject(bySection.wallet?.data).reason ?? "incomplete"));
  const cash = walletTotals?.cash ?? previousWallet?.cash;
  const cashAt = walletTotals ? bySection.wallet?.generated_at_ms : previousWallet?.asOf;
  const cashTime = typeof cashAt === "number" && cashAt <= now ? paperTime(cashAt, now) : "Not published";
  const cashAmount = cashTime !== "Not published" ? paperAmount(cash, "USDC", 2) : "Not published";
  const hasCash = cashAmount !== "Not published";
  const inventory = paperWalletInventory(bySection.wallet, now, valuesAt);
  const accounting = paperLifetimeTotals(accountingRead, bySection.status, valuesAt);
  const openExecutors = paperOpenExecutorCount(bySection.executors, valuesAt);
  const partialExecutors = openExecutors === null ? openExecutorsPartial(bySection.executors, now, valuesAt) : null;
  const decisions = paperObject(bySection.decisions?.data);
  const risk = paperObject(bySection.risk?.data);
  const rails = paperRiskUsage(bySection.risk, now) ?? [];
  const riskControllers = paperRiskControllers(bySection.risk, now);
  const nativeHolds = riskEvidence.flatMap((read, evidence) => paperNativeHolds(read).map(hold => ({ ...hold, evidence })));
  const safetyControllers = riskEvidence.flatMap((read, evidence) => (paperRiskControllers(read, now) ?? []).map(controller => ({...controller, current: controller.current && typeof read.generated_at_ms === "number" && read.generated_at_ms <= now, evidence})));
  const controllerCoins = paperControllerCoins(bySection.decisions);
  const entryHoldObserved = hold || nativeHolds.length > 0 || safetyControllers.some(controller => controller.holds.length || controller.operator.paused === true || controller.operator.emergency === true || controller.entryHold === true);
  const retentionLabel = asOf === null ? undefined : reads.some(read => read.completeness === "unavailable")
    ? "Retained owner values, not current" : "Last complete owner snapshot, not current";
  const moneyTiles = paperMoneyTiles({ walletRead: bySection.wallet, accountingRead, snapshot: bySection.status, complete, now, valuesAt, money });
  const showSampleAboveRetained = asOf !== null && moneyTiles[0].sampled;
  const moneySummary = <dl className="paper-metrics paper-money-summary" aria-label="Paper money summary">
    {moneyTiles.map(({ label, value, exact, note }) => <PaperMetric key={label} label={label} value={value} exact={exact} note={note} />)}
  </dl>;
  return <>
    {errors.map(error => <section className="v5-error-panel" role="alert" key={error}>{error}</section>)}
    <EntryPauseBanner decisions={bySection.decisions} riskPaused={safetyControllers.some(controller => controller.current && controller.operator.paused === true)} now={now} retained={readFailed || asOf !== null} />
    <PaperIsolatedSection name="Operator pause" resetKey={resetKey} render={() => <OperatorPausePanel groups={operatorPauseGroups(riskControllers ?? safetyControllers)} risk={bySection.risk} now={now} retained={readFailed || asOf !== null} />} />
    {(entryHoldObserved || safetyControllers.length > 0) && <PaperIsolatedSection name="Entry hold" resetKey={resetKey} render={() => <aside className="paper-fleet paper-entry-controls" data-state={entryHoldObserved ? safetyControllers.some(controller => controller.operator.emergency === true) ? "stopped" : "degraded" : "unknown"} role="status"><div className="paper-section-heading"><h2>{entryHoldObserved ? "New acquisitions held" : "Entry controls"}</h2><PaperBadge state={entryHoldObserved ? safetyControllers.some(controller => controller.operator.emergency === true) ? "stopped" : "degraded" : "unknown"}>{safetyControllers.some(controller => controller.operator.emergency === true) ? "Emergency halt reported" : entryHoldObserved ? "Owner action required" : paperReadState(bySection.risk, now) === "stale" ? "Stale owner report" : "Owner report"}</PaperBadge></div>{entryHoldObserved && <p className="paper-hold-sentence"><strong title={holdControllerTitle(safetyControllers, nativeHolds, controllerCoins)}>{paperHoldSentence(safetyControllers, holds, nativeHolds, controllerCoins)}</strong>{riskEvidence.map((read, index) => <span className="paper-caption" key={index}> · As of {utcExact(read.generated_at_ms) ?? "unknown owner time"}{typeof read.generated_at_ms === "number" && read.generated_at_ms <= now ? ` · ${paperAge(now - read.generated_at_ms)} ago` : " · owner time is not current"}</span>)}</p>}<details className="paper-hold-details"><summary>Details: holds, controllers and evidence</summary><div className="paper-rails">{holds.map(item => <article key={item.reason}><h3>{item.label}</h3><p>{item.explanation}</p><p className="paper-caption">{item.action}</p><p className="paper-caption">Safety evidence received {paperTime(item.receivedAt, now)}</p></article>)}</div>{nativeHolds.map((item, index) => <article key={`native:${item.evidence}:${index}`}><h3>{item.controller_id}: {paperWords(item.reason)}{!item.controllerPublished && " (controller details not published)"}</h3><p>{item.explanation}</p><p>Owner native exits: {paperWords(item.protected_exits)}</p><p className="paper-caption">Safety evidence received {paperTime(riskEvidence[item.evidence]?.generated_at_ms, now)}</p></article>)}{safetyControllers.map(controller => <article key={`${controller.evidence}:${controller.id}`}><h3>{controller.id}</h3><PaperBadge state={controller.holds.length || controller.operator.paused === true || controller.operator.emergency === true || controller.entryHold === true ? "degraded" : "unknown"}>{controller.holds.length || controller.operator.paused === true || controller.operator.emergency === true || controller.entryHold === true ? "New entries held" : controller.current ? "Owner report" : "Current entry state unknown"}</PaperBadge><p>Reported operator pause: {controller.operator.paused === true ? "Yes" : controller.operator.paused === false ? "No" : "Not published"} · Reported emergency halt: {controller.operator.emergency === true ? "Yes" : controller.operator.emergency === false ? "No" : "Not published"} · Reported native entry hold: {controller.entryHold === true ? "Yes" : controller.entryHold === false ? "No" : "Not published"} · Owner native exits: {paperWords(controller.native.protected_exits)}{!controller.current && <> · As of {paperTime(riskEvidence[controller.evidence]?.source_at_ms ?? riskEvidence[controller.evidence]?.generated_at_ms, now)}</>}</p><p className="paper-caption">Safety evidence received {paperTime(riskEvidence[controller.evidence]?.generated_at_ms, now)}</p>{riskEvidence[controller.evidence] !== bySection.risk && controller.latch === true && riskControllers?.find(row => row.id === controller.id)?.latch === null && <p className="paper-caption">Hold retained: the newer owner read did not publish the native latch.</p>}</article>)}<p className="paper-caption">Received and retained safety evidence can differ from the displayed data snapshot. Omitted controllers remain unknown, not cleared. Only qualified newer evidence for that controller or owner hold list can supersede a received hold.</p><p className="paper-caption">Clock high-water mark: {paperTime(paperObject(risk.clock_recovery).high_water_ms, now)}. Order protection is verified per position below.</p></details></aside>} /> }
    {snapshotStamp}
    {showSampleAboveRetained && moneySummary}
    <div className={asOf !== null ? "paper-dimmed" : undefined} style={asOf !== null ? { opacity: 0.6 } : undefined} aria-label={retentionLabel}>
    {!showSampleAboveRetained && moneySummary}
    {!complete && <p role="status" className="paper-caption">{readFailed ? "Owner snapshot unavailable" : "Checking owner snapshot"}</p>}
    <PaperIsolatedSection name="Paper fleet" resetKey={resetKey} pending={pending("wallet")} render={() => <section className="paper-fleet"><div className="paper-section-heading"><div><span className="paper-eyebrow">SIMULATED ACCOUNT</span><h2>Paper fleet</h2></div><PaperBadge state={heartbeat === "Fresh" ? "available" : "stale"}>{heartbeat} · heartbeat</PaperBadge></div><p className="paper-caption">{bot} · Valuation: {paperWords(wallet.valuation_policy)}. Book freshness and completeness are separate from process heartbeat.</p><dl className="paper-metrics">
      {previousWallet && <PaperMetric label="Last complete wallet equity" value={paperAmount(previousWallet.equity, "USDC", 2)} exact={typeof previousWallet.equity === "string" ? previousWallet.equity : undefined} note={`Last complete equity, as of ${paperTime(previousWallet.asOf, now)} · now withheld by the owner: ${walletWhy}`} />}
      <PaperMetric label={previousWallet ? "Last complete available cash" : "Available cash"} value={complete || hasCash ? cashAmount : "—"} exact={hasCash && typeof cash === "string" ? cash : undefined} note={hasCash ? `Owner wallet section · As of ${cashTime}` : undefined} />
      <PaperMetric label="Holdings value" value={inventory ? paperAmount(inventory.value, inventory.unit, 2) : "Not published"} exact={inventory?.value} note={inventory ? `${paperReadState(bySection.wallet, now) === "stale" ? "Stale valuation · " : ""}Valuation: ${inventory.basis} · As of ${paperTime(inventory.asOf, now)} · Wallet marks, excluding cash` : "Complete current wallet marks not published"} />
      <PaperMetric label="Open executors" value={openExecutors ?? partialExecutors?.value ?? "Not published"} note={openExecutors === null ? partialExecutors?.note ?? "Incomplete or stale owner read · count not inferred" : notCurrent ? `${notCurrent} · excludes terminal receipts` : `Owner executor section · As of ${paperTime(bySection.executors?.generated_at_ms, now)} · excludes terminal receipts`} />



      <PaperMetric label="Traded volume" value={paperAmount(accounting?.volume_traded_quote, "USDC", 2)} exact={typeof accounting?.volume_traded_quote === "string" ? accounting.volume_traded_quote : undefined} note={accounting ? `Lifetime · native receipts · As of ${paperTime(accountingRead?.generated_at_ms, now)}` : "Lifetime · complete current owner accounting required"} />
      <PaperMetric label="Last report" value={paperTime(reportAt, now)} note="Native process heartbeat" />
    </dl><p className="paper-caption">{accounting ? <>Filled orders: {paperOrderCount(accounting.entry_count, "entry")} · {paperOrderCount(accounting.exit_count, "exit")}. Accounting since: {paperTime(accounting.accounting_since_ms, now)}. Counts are distinct filled orders, not actions.</> : <>Lifetime accounting: {accountingError ? "Owner read unavailable; no totals are inferred from recent fills." : paperWords(accountingRead?.reason ?? "Collecting the snapshot-bound owner aggregate; no totals are inferred from recent fills.")}</>}</p></section>} />
    <PaperIsolatedSection name="Positions" resetKey={resetKey} pending={pending("positions")} render={() => <PaperRecords read={bySection.positions} positions={bySection.positions} executors={bySection.executors} kind="positions" now={now} valuesAt={valuesAt} />} />
    <PaperIsolatedSection name="Fills" resetKey={resetKey} pending={pending("fills")} render={() => <><LastFillPerPair read={bySection.fills} pairs={PAIRS} now={now} valuesAt={valuesAt} /><PaperRecords read={bySection.fills} kind="fills" now={now} valuesAt={valuesAt} /></>} />
    <PaperIsolatedSection name="Executors" resetKey={resetKey} pending={pending("executors")} render={() => <PaperRecords read={bySection.executors} kind="executors" now={now} valuesAt={valuesAt} />} />
    <PaperIsolatedSection name="Terminal history" resetKey={resetKey} pending={pending("history")} render={() => <PaperTerminalHistory read={bySection.history} now={now} valuesAt={valuesAt} />} />
    <PaperIsolatedSection name="Risk rails" resetKey={resetKey} pending={pending("risk")} render={() => <section className="paper-section"><div className="paper-section-heading"><h2>Risk rails & entry latch</h2><PaperBadge state={paperReadState(bySection.risk, now)}>{paperWords(paperReadState(bySection.risk, now))}</PaperBadge></div><p className="paper-caption">{(riskControllers ? `Controller entry observations are shown above.${rails.length ? "" : " Numeric rail limits are not published"}` : paperWords(bySection.risk?.reason ?? "controls_not_integrated")).replace(/[.!?]+$/, "")}. Loss rails stop new acquisitions, never force a sale.</p><div className="paper-rails">{rails.length ? rails.map((rail, index) => <article className="paper-pair" key={index}><h3>{paperWords(rail.label)}</h3><p><span title={ownerTitleText(typeof rail.used_quote === "string" ? rail.used_quote : undefined)}>{paperAmount(rail.used_quote, "USDC")}</span> of <span title={ownerTitleText(typeof rail.limit_quote === "string" ? rail.limit_quote : undefined)}>{paperAmount(rail.limit_quote, "USDC")}</span></p>{typeof rail.used_percent === "number" && Number.isFinite(rail.used_percent) && rail.used_percent >= 0 && rail.used_percent <= 100 ? <progress max={100} value={rail.used_percent} aria-label={`${paperWords(rail.label)} use`} /> : <p className="paper-caption">Use not published</p>}{typeof rail.note === "string" && <p className="paper-caption" title={ownerTitleText(typeof rail.note_exact === "string" ? rail.note_exact : undefined)}>{rail.note}</p>}</article>).concat(entryHoldObserved ? [<article className="paper-pair" key="new-acquisitions"><h3>New acquisitions</h3><PaperBadge>Held by owner</PaperBadge><p className="paper-caption">The owner reports an entry hold. Review the controller evidence and owner clearing procedure above; protection is verified per position.</p></article>] : []) : ["Pair exposure", "Program exposure", "New acquisitions"].map(label => <article className="paper-pair" key={label}><h3>{label}</h3><PaperBadge>{entryHoldObserved && label === "New acquisitions" ? "Held by owner" : "Not connected"}</PaperBadge><div className="paper-empty-rail" aria-hidden="true" /><p className="paper-caption">{entryHoldObserved && label === "New acquisitions" ? "The owner reports an entry hold. Review the controller evidence and owner clearing procedure above; protection is verified per position." : "No owner limit or latch observation. No use bar is inferred."}</p></article>)}</div><RailLimitsTable rows={v5RailLimits(riskControllers)} label="Configured loss limits" /></section>} />
    <PaperIsolatedSection name="Decisions and paper control" resetKey={resetKey} pending={pending("decisions")} render={() => <section className="paper-section"><h2>Decisions & paper control</h2><div className="paper-rails"><article><h3>Exit policy</h3><p>{paperWords(paperObject(decisions.trailing).reason)}</p><p>Underwater positions remain held. Protective exits must survive entry halt.</p></article><article><h3>Acquisition plan</h3><p>{paperWords(paperObject(decisions.dca).reason)}</p><p>Comparable history: {pending("history") ?? paperWords(paperObject(bySection.history?.data).reason)}</p></article><article><h3>{paperControlState(null)}</h3><p>Read-only dashboard. A separately authenticated owner path must acknowledge paper commands before controls can appear here.</p></article></div><details className="paper-provenance"><summary>Observation provenance</summary><p>Snapshot: <span>{reads[0]?.snapshot_id ?? "Not published"}</span></p><p>Observed: {paperTime(reads[0]?.generated_at_ms, now)}</p></details></section>} />
    </div>
    <PaperIsolatedSection name="Position cards" resetKey={resetKey} pending={pending("wallet", "positions", "executors", "decisions")} render={() => <PaperPositions positions={bySection.positions} executors={bySection.executors} decisions={bySection.decisions} wallet={bySection.wallet} now={now} valuesAt={valuesAt} asOf={asOf} prices={market?.prices} priceReasons={market?.priceReasons} money={market?.money} />} />
    <PaperIsolatedSection name="Price and trades" resetKey={resetKey} pending={pending("fills", "positions", "decisions")} render={() => <PaperPriceChart fills={bySection.fills} positions={bySection.positions} decisions={bySection.decisions} now={now} valuesAt={valuesAt} asOf={asOf} {...market} />} />
  </>;
}

async function readPaper(path: string, section: string, signal: AbortSignal): Promise<PaperRead> {
  signal.throwIfAborted();
  const response = await fetch(`/api/v5/dashboard/read?${new URLSearchParams({ path })}`, { credentials: "include", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(14_000)]) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 502 && body?.detail?.reason === "schema_invalid" && typeof body.detail.section === "string") throw new PaperSectionSchemaError(body.detail.section, body.detail.holds);
    throw Object.assign(new Error(paperReadFailureMessage(response.status, body)), {status:response.status});
  }
  const value = parsePaperReadText(await response.text()) as PaperRead;
  signal.throwIfAborted();
  if (!value || value.section !== section || paperSectionAdmissionError(value)) throw new PaperSectionSchemaError(section, section === "risk" ? paperRiskHolds(value).map(({ reason }) => ({ reason })) : undefined);
  return value;
}

class PaperSectionSchemaError extends Error {
  section: string;
  holds?: unknown;
  constructor(section: string, holds?: unknown) { super(`${paperWords(section)} owner schema invalid; this section is unavailable.`); this.section = section; this.holds = holds; }
}

export function V5PaperBots({ bot, generatedAt, ownerState }: { bot: string; generatedAt: number | null; ownerState: string }) {
  const [pair, setPair] = useState(PAIRS[0]);
  const now = usePaperClock();
  const query = usePaperSnapshot<PaperRead[]>(["v5-paper-bots", bot], true, 9, (progress, signal) => {
      const prefix = `/api/v1/servers/rsibot-v5/`;
      const sections = Object.entries({...PAPER_SECTIONS, accounting:"fleet/accounting"}).map(([section, suffix]) => {
        const path = ["executors", "risk", "decisions"].includes(section) ? `${prefix}bots/${encodeURIComponent(bot)}/${suffix}` : `${prefix}${suffix}`;
        // Bots shows only the newest terminal history page (the full walk was 8 pages / ~1.1 MB per refresh).
        return {section, path, paginate:["positions", "fills", "executors", "history"].includes(section), maxPages:section === "history" ? 1 : undefined};
      });
      return paperCoherentRead(`${prefix}bots/${encodeURIComponent(bot)}/native/status`, sections, async (path, section, status) => {
        try { return await readPaper(path, section, signal); }
        catch (error) {
          if (!status) throw error;
          if (section === "accounting" && error && typeof error === "object" && "status" in error && ![409,503,401,403].includes(Number(error.status))) {
            return {...status, section, state:"degraded",reason:"Accounting owner read unavailable.",data:null,completeness:"unavailable"};
          }
          if (!(error instanceof PaperSectionSchemaError) || error.section !== section) throw error;
          return { ...status, section, state: "degraded" as const, reason: error.message, data: section === "risk" && error.holds ? { holds: error.holds } : null, completeness: "unavailable" };
        }
      }, undefined, progress);
  }, 20_000, {journalAcrossRoutes:true});
  const [range, setRange] = useState("24h");
  // The candle store is its own owner: prices are read at once, not after the whole paper snapshot is complete.
  const symbols = usePaperCandleSymbols(true);
  const listed = (item: string) => !symbols.isError && hasPaperCandlePair(symbols.data, item);
  const bnb = useQuery(paperCandleQuery(PAIRS[0], "24h", listed(PAIRS[0])));
  const btc = useQuery(paperCandleQuery(PAIRS[1], "24h", listed(PAIRS[1])));
  const eth = useQuery(paperCandleQuery(PAIRS[2], "24h", listed(PAIRS[2])));
  const sol = useQuery(paperCandleQuery(PAIRS[3], "24h", listed(PAIRS[3])));
  const xrp = useQuery(paperCandleQuery(PAIRS[4], "24h", listed(PAIRS[4])));
  const extended = useQuery(paperCandleQuery(pair, "7d", range === "7d" && listed(pair)));
  const money = useQuery({ queryKey: ["v5-money", "7d"], queryFn: () => readMoney("7d"), retry: false, refetchInterval: 60_000 });
  const states = Object.fromEntries([bnb, btc, eth, sol, xrp].map((query, index) => [PAIRS[index], paperCandleState(PAIRS[index], symbols, query, now)]));
  const prices = Object.fromEntries(PAIRS.map(item => [item, states[item].view]));
  const priceReasons = Object.fromEntries(PAIRS.map(item => [item, states[item].reason]));
  const selected = range === "7d" ? paperCandleState(pair, symbols, extended, now) : states[pair];
  const market: PaperMarket = { prices, priceReasons, money: !money.isError ? money.data : undefined, pair, range, setPair, setRange, ...selected };
  const complete = query.complete;
  const reads = query.data ?? query.reads;
  // Dimmed values (Falco 14 Nov, option B): between the 30 s freshness line and the hard cap, the last complete
  // snapshot's values stay on screen, admitted as of its own time, dimmed, with ONE stamp saying it is not current. Past the cap
  // the normal stale rules withhold it, as before.
  const { dimmed, snapshotAt, valuesAt } = paperDimmedSnapshot(complete ? reads[0]?.generated_at_ms : null, now);
  const accounting = reads.find(read => read.section === "accounting");
  const journal = query.journalReads.find(read => read.bot_id === bot);
  const snapshotStatus = reads[0];
  const snapshot = paperSnapshotPresentation(snapshotStatus?.generated_at_ms, now, query.isFetching || query.isError, query.isError ? "refresh failed" : null);
  const clock = paperHeartbeat(generatedAt === null ? null : Math.floor(generatedAt * 1000), ownerState, now);
  const heartbeat = clock.current ? "Fresh" : ownerState === "UNAVAILABLE" ? "Unavailable" : "Stale";
  const [showTrades, setShowTrades] = useState(false);
  return <div className="v5-paper-bots">
    <header className="v5-page-heading"><div><h1>V5 paper bot</h1><p>{bot} · simulated wallet · live disabled</p></div><div className="v5-button-row"><button className="v5-button" aria-expanded={showTrades} onClick={() => setShowTrades(value => !value)}>{showTrades ? 'Hide trades' : 'Show trades'}</button><button className="v5-button" onClick={() => void query.refetch()}>Refresh paper data</button></div></header>

    <OwnerJournalCondition status={journal} snapshotLabel={!complete || query.isFetching || query.isError || journal !== snapshotStatus
      ? "Received owner status · retained until a qualified newer status supersedes it."
      : snapshot.label} />
    {complete && query.isFetching && <p className="paper-caption" role="status">Refreshing owner snapshot…</p>}
    {query.isError && <section className="v5-error-panel" role="alert">{query.error.message}</section>}
    <PaperWorkspace snapshotStamp={complete && <p role={dimmed ? "status" : undefined} className={dimmed ? "paper-dimmed-stamp" : undefined}>{snapshot.label} · As of {paperTime(reads[0]?.generated_at_ms, now)}{dimmed ? " · snapshot values are from that time, dimmed until a new report" : ""}</p>} asOf={dimmed ? snapshotAt : null} reads={reads} safetyReads={query.safetyReads} complete={complete} readFailed={query.isError} money={money.isError ? undefined : money.data} accountingRead={accounting} accountingError={accounting?.state === "degraded"} now={now} valuesAt={valuesAt} reportAt={generatedAt === null ? null : Math.floor(generatedAt * 1000)} heartbeat={heartbeat} bot={bot} market={market} />
    {showTrades && <V5Trades bot={bot} now={now} read={readPaper} readFailed={query.isError} heartbeat={heartbeat} />}
  </div>;
}

export function ActiveBotsTab({ allowDrafts = true, ownerUnavailableReason }: { allowDrafts?: boolean; ownerUnavailableReason?: string } = {}) {
  const { server } = useServer();
  const { access } = useServerCapabilities();
  const polling = botPollingPolicy(access.native);
  const [observationClock,setObservationClock]=useState(Date.now);
  useEffect(()=>{if(!access.native)return;const timer=window.setInterval(()=>setObservationClock(Date.now()),1000);return()=>window.clearInterval(timer);},[access.native]);
  const [sortKey, setSortKey] = useState<SortKey>("global_pnl_quote");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showDeploy, setShowDeploy] = useState(false);
  const [pendingStopBots, setPendingStopBots] = useState<Set<string>>(new Set());

  const onStopInitiated = useCallback((botName: string) => {
    setPendingStopBots((prev) => new Set(prev).add(botName));
  }, []);
  const onStopSettled = useCallback((botName: string) => {
    setPendingStopBots((prev) => {
      const next = new Set(prev);
      next.delete(botName);
      return next;
    });
  }, []);

  // Subscribe to real-time bots updates via WS
  useCondorWebSocket(polling.channels, server);

  const { data: rawData, isLoading, error } = useQuery({
    queryKey: ["bots", server],
    queryFn: () => api.getBots(server!),
    enabled: !!server,
    refetchInterval: polling.interval,
  });
  const data=useMemo(()=>expireNativeBotPage(rawData,access.native,observationClock),[rawData,access.native,observationClock]);

  // Compute earliest deploy time from active bots for filtering perf history
  const earliestDeploy = useMemo(() => {
    if (!data?.bots?.length) return undefined;
    let earliest: number | undefined;
    for (const bot of data.bots) {
      if (bot.deployed_at) {
        const ms = Date.parse(bot.deployed_at);
        if (!isNaN(ms) && (earliest === undefined || ms < earliest)) earliest = ms;
      }
    }
    return earliest ? new Date(earliest).toISOString() : undefined;
  }, [data?.bots]);

  // Fetch performance history for sparklines (all controllers at once)
  const { data: perfHistory } = useQuery({
    queryKey: ["controller-perf-history-all", server, earliestDeploy],
    queryFn: () =>
      api.getControllerPerformanceHistory(server!, {
        interval: "5m",
        limit: 1000,
        start_time: earliestDeploy,
      }),
    enabled: !!server && polling.controllerHistory && (data?.controllers?.length ?? 0) > 0,
    refetchInterval: 120_000,
    staleTime: 60_000,
  });

  const handleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const bots = useMemo(() => data?.bots ?? [], [data?.bots]);

  // Track which bots are stopping (server-side status + optimistic pending mutations)
  const stoppingBotNames = useMemo(() => {
    const names = new Set(pendingStopBots);
    for (const bot of bots) {
      if (bot.status === "stopping") names.add(bot.bot_name);
    }
    return names;
  }, [bots, pendingStopBots]);

  // Deduplicate controllers by bot_name + controller_id (WS updates can cause duplicates)
  const controllers = useMemo(() => {
    const raw = data?.controllers ?? [];
    const seen = new Map<string, ControllerInfo>();
    for (const ctrl of raw) {
      const key = `${ctrl.bot_name}:${ctrl.controller_id || ctrl.controller_name}`;
      seen.set(key, ctrl); // last wins (most recent data)
    }
    return Array.from(seen.values());
  }, [data?.controllers]);

  const sortedControllers = useMemo(
    () => [...controllers].sort((a, b) => compareControllers(a, b, sortKey, sortDir)),
    [controllers, sortKey, sortDir],
  );

  // Filter performance snapshots to only active controllers and current run
  const activeSnapshots = useMemo(() => {
    if (!perfHistory?.snapshots || controllers.length === 0) return [];

    // Build set of active controller IDs and their deploy times
    const activeControllers = new Map<string, number>(); // id -> deployedAt ms
    for (const ctrl of controllers) {
      const cid = ctrl.controller_id || ctrl.controller_name;
      const deployMs = ctrl.deployed_at ? Date.parse(ctrl.deployed_at) : 0;
      activeControllers.set(cid, deployMs);
    }

    return perfHistory.snapshots.filter((snap) => {
      const key = snap.controller_id || snap.controller_name;
      if (!key || !activeControllers.has(key)) return false;
      const deployMs = activeControllers.get(key)!;
      if (!deployMs) return true; // no deploy time known, keep it
      const snapMs = Date.parse(snap.timestamp) || 0;
      return snapMs >= deployMs;
    });
  }, [perfHistory, controllers]);

  // Build a map: controller_id -> sorted pnl values for sparklines
  const sparklineMap = useMemo(() => {
    const map: Record<string, number[]> = {};
    if (activeSnapshots.length === 0) return map;
    // Group by controller_id
    const grouped: Record<string, ControllerPerformanceSnapshot[]> = {};
    for (const snap of activeSnapshots) {
      const key = snap.controller_id || snap.controller_name;
      if (!key) continue;
      (grouped[key] ??= []).push(snap);
    }
    for (const [key, snaps] of Object.entries(grouped)) {
      const sorted = snaps.sort((a, b) => {
        const ta = Date.parse(a.timestamp) || 0;
        const tb = Date.parse(b.timestamp) || 0;
        return ta - tb;
      });
      if (sorted.some(snapshot => snapshot.global_pnl_quote === null)) continue;
      map[key] = sorted.flatMap((snapshot) => snapshot.global_pnl_quote === null ? [] : [snapshot.global_pnl_quote]);
    }
    return map;
  }, [activeSnapshots]);

  // Currency conversion
  const quoteCurrencies = useMemo(
    () => controllers.map((c) => c.trading_pair?.split("-")[1] || "USDT"),
    [controllers],
  );
  const rates = useRates(access.native ? [] : quoteCurrencies);
  const currencySymbol = access.native ? "USDC " : rates.resolvedSymbol;
  const convert = access.native ? nativeBotQuote : rates.convert;
  const formatPnlValue = (value: number | null, quote: string) => {
    if (value === null || !Number.isFinite(value)) return "UNAVAILABLE";
    return access.native ? (nativeBotQuote(value, quote).converted ? formatCurrencyPnl(value, "USDC ") : "UNAVAILABLE") : rates.formatPnlValue(value, quote);
  };
  const formatValue = (value: number | null, quote: string) => {
    if (value === null || !Number.isFinite(value)) return "UNAVAILABLE";
    return access.native ? (nativeBotQuote(value, quote).converted ? formatCurrencyVolume(value, "USDC ") : "UNAVAILABLE") : rates.formatValue(value, quote);
  };

  if (!server) {
    return <NoServerCard message="Select a server from the sidebar to view active bots." />;
  }
  if (access.native) return <BotsRoster allowDrafts={allowDrafts} ownerUnavailableReason={ownerUnavailableReason} page={error ? undefined : data}
    renderControls={botName=><div key={`${server}:${botName}`}><NativeBotControls server={server} botName={botName}/><NativeEntryControls server={server} botName={botName}/></div>}
    renderLogs={botName=>{const bot=bots.find(item=>item.bot_name===botName);return bot ? <LogsSection logs={[
      ...(bot.error_logs ?? []).map(log=>({...log,log_category:'error' as const})),
      ...(bot.general_logs ?? []).map(log=>({...log,log_category:'general' as const})),
    ].sort((a,b)=>(b.timestamp??0)-(a.timestamp??0))}/> : null;}}/>;
  if (isLoading) return <FallbackSpinner />;
  if (error)
    return (
      <p className="text-[var(--color-red)]">
        {error instanceof Error ? error.message : "Error"}
      </p>
    );

  const serverOnline = data?.server_online !== false;
  const metricsAvailable = data?.metrics_available !== false && (!access.native || quoteCurrencies.every(quote => quote === "USDC"));
  const observedCounts = observedFleetCounts(bots);
  const errorHint = data?.error_hint;
  const activeBots = bots.filter((b) => b.status === "running" || b.status === "stopping").length;

  // Compute totals with currency conversion
  let totalPnl = 0;
  let totalVolume = 0;
  for (const ctrl of controllers) {
    const quote = ctrl.trading_pair?.split("-")[1] || "USDT";
    totalPnl += ctrl.global_pnl_quote === null ? Number.NaN : convert(ctrl.global_pnl_quote, quote).value;
    totalVolume += ctrl.volume_traded === null ? Number.NaN : convert(ctrl.volume_traded, quote).value;
  }

  const isEmpty = controllers.length === 0 && bots.length === 0;

  if (!serverOnline) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-[var(--color-yellow)]/40 bg-[var(--color-yellow)]/10 px-4 py-3">
          <p className="text-sm font-medium text-[var(--color-yellow)]">
            Unable to reach server
          </p>
          {errorHint && (
            <p className="text-xs text-[var(--color-text-muted)] mt-1">{errorHint}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {!metricsAvailable && <p role="status" className="rounded-lg border border-[var(--color-yellow)]/40 bg-[var(--color-yellow)]/10 px-4 py-3 text-sm text-[var(--color-text)]">{data?.metrics_unavailable_reason || "Current bot performance is unavailable."}</p>}
      {/* Summary stat cards + deploy button */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_1fr_1fr_1fr_auto]">
        <StatCard
          label={access.native ? "Tracked executor PnL" : "Total PnL"}
          value={metricsAvailable ? (totalPnl >= 0 ? "+" : "") + formatCurrencyVolume(totalPnl, currencySymbol) : "UNAVAILABLE"}
          icon={TrendingUp}
          valueColor={metricsAvailable ? pnlColor(totalPnl) : undefined}
        />
        <StatCard label="Volume" value={metricsAvailable ? formatCurrencyVolume(totalVolume, currencySymbol) : "UNAVAILABLE"} icon={Volume2} />
        <StatCard label="Active Bots" value={access.native ? observedCounts.active : String(activeBots)} icon={Bot} />
        <StatCard label="Controllers" value={access.native ? observedCounts.controllers : String(controllers.length)} icon={Layers} />
        <button
          disabled={!access.deployment}
          title={access.deployment ? "Deploy bot" : "Deployment is unavailable on this server"}
          onClick={() => setShowDeploy(true)}
          className="flex items-center gap-2 justify-center rounded-lg bg-[var(--color-primary)] px-5 py-2 text-sm font-medium text-white transition-all hover:shadow-lg hover:shadow-[var(--color-primary)]/20 h-full col-span-2 lg:col-span-1 disabled:opacity-40"
        >
          <Rocket className="h-4 w-4" />
          Deploy Bot
        </button>
      </div>

      {/* Aggregated PnL chart */}
      {activeSnapshots.length > 0 && (!access.native || metricsAvailable) && (
        <AggregatedPnlChart
          snapshots={activeSnapshots}
          controllers={controllers}
          currencySymbol={currencySymbol}
          convert={convert}
        />
      )}

      {isEmpty ? (
        <div className="flex flex-col items-center gap-2 py-16 text-[var(--color-text-muted)]">
          <Bot className="h-10 w-10" />
          <p>No bots running</p>
        </div>
      ) : (
        <>
          {/* Controllers table */}
          {controllers.length > 0 && (
            <div className="overflow-hidden rounded-lg border border-[var(--color-border)]">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
                      <SortHeader label="Controller" sortKey="controller_name" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                      <SortHeader label="Connector" sortKey="connector" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                      <SortHeader label="Pair" sortKey="trading_pair" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                      <SortHeader label="Realized" sortKey="realized_pnl_quote" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="right" />
                      <SortHeader label="Unrealized" sortKey="unrealized_pnl_quote" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="right" />
                      <SortHeader label="Total PnL" sortKey="global_pnl_quote" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="right" />
                      <th className="px-2 py-3 text-xs font-medium uppercase tracking-wider text-[var(--color-text-muted)] text-center">
                        Trend
                      </th>
                      <SortHeader label="Volume" sortKey="volume_traded" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="right" />
                      <SortHeader label="Age" sortKey="deployed_at" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="right" />
                      <SortHeader label="Status" sortKey="status" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} align="center" />
                      <th className="px-4 py-3 text-xs font-medium uppercase tracking-wider text-[var(--color-text-muted)] text-center">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedControllers.map((ctrl) => {
                      const cid = ctrl.controller_id || ctrl.controller_name;
                      return (
                        <ControllerRow
                          key={`${ctrl.bot_name}-${cid}`}
                          ctrl={ctrl}
                          server={server!}
                          isSelected={selectedKey === `${ctrl.bot_name}-${ctrl.controller_id || ctrl.controller_name}`}
                          onSelect={() => setSelectedKey(`${ctrl.bot_name}-${ctrl.controller_id || ctrl.controller_name}`)}
                          formatPnlValue={formatPnlValue}
                          formatValue={formatValue}
                          sparklineValues={sparklineMap[cid]}
                          isBotStopping={stoppingBotNames.has(ctrl.bot_name)}
                        />
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Bots collapsible section */}
          {bots.length > 0 && <BotsSection bots={bots} server={server} onStopInitiated={onStopInitiated} onStopSettled={onStopSettled} />}
        </>
      )}


      {/* Fullscreen controller overlay */}
      {selectedKey && controllers.length > 0 && (!access.native || quoteCurrencies.every(quote => quote === "USDC")) && (
        <ControllerBrowser
          controllers={sortedControllers}
          server={server}
          initialControllerKey={selectedKey}
          onClose={() => setSelectedKey(null)}
          convert={convert}
          currencySymbol={currencySymbol}
        />
      )}

      {/* Deploy dialog */}
      {access.deployment && <DeployBotDialog
        open={showDeploy}
        onClose={() => setShowDeploy(false)}
        server={server}
      />}
    </div>
  );
}
