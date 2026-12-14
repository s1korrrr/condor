import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { v5Api } from "./api";
import { laneBadges } from "./evidence-model.ts";
import { returnedOfPublished } from "./evidence-model.ts";
import { readState } from "./evidence-state.ts";
import { GapLabel } from "./EvidenceState";
import { LaneSummary } from "./LaneSummary";
import { helmHeadline } from "./helm-model.mjs";
import { readHelm } from "./V5Helm";
import { utcExact } from "./shown.mjs";
import { useHelmClock } from "./useHelmClock";
import { usePaperClock } from "./usePaperClock";
import { V5PauseNotice } from "./V5PauseNotice";
import "./evidence-view.css";

const OWNER_MAX_AGE_S = 30; // condor/v5/paper.py

/**
 * Fleet / Compare, the landing page: two comparable PAPER lane summaries with the four independent checks. System links
 * and the operating flow sit below. No profit figure, no overall status colour, no Money tiles (Money has its own page).
 */
export function V5Overview() {
  const helm = useQuery({ queryKey: ["v5-helm"], queryFn: readHelm, retry: false, refetchInterval: 15_000 });
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, retry: false });
  const { read: helmRead, nowS } = useHelmClock(helm.data, helm.dataUpdatedAt);
  const nowMs = usePaperClock();
  const owner = profile.isError ? undefined : profile.data?.readiness.paper_owner;
  const generated = owner?.generated_at;
  const ownerAgeS = typeof generated === "number" && generated > 0 ? nowMs / 1000 - generated : null;
  const ownerState = !owner ? null : owner.state === "FRESH" && ownerAgeS !== null && ownerAgeS > OWNER_MAX_AGE_S ? "STALE" : owner.state;
  const status = helmRead?.status ?? null;
  const lastHelmAt = typeof helmRead?.status?.generated_at === "number" ? utcExact(helmRead.status.generated_at * 1000) : null;
  const headline = helm.isError && helmRead?.status
    ? { text: `Status refresh failed; last published status${lastHelmAt ? ` (${lastHelmAt})` : ""} is retained, not current`, detail: undefined }
    : helmHeadline(helmRead, { nowS });
  const mandateUntil = !helm.isError && helmRead?.state === "FRESH" ? utcExact(helmRead.status?.mandate?.effective_until_ms) : null;
  const executors = status?.executors;
  const marks = status?.evidence?.marks ?? [];
  // A failed refresh keeps the last response on screen: it is retained, never current, and cannot keep a ready badge.
  const retained = helm.isError && helmRead ? (helm.error?.message ?? "refresh failed; no reason published") : null;
  const risk = status?.evidence?.risk_detail;
  const staleInputs = Number(status?.evidence?.liquidity?.stale_inputs);
  const helmIncomplete = [
    ...(status?.evidence?.liquidity?.pairs.some(pair => pair.age_malformed) ? ["a book age was published malformed and is withheld (U16)"] : []),
    ...(marks.some(mark => mark.contradiction) ? ["a mark is flagged unavailable by Helm (U11)"] : []),
    ...(risk?.complete === false ? ["native risk detail is incomplete"] : []),
    ...(Number.isFinite(staleInputs) && staleInputs > 0 ? [`${staleInputs} stale liquidity input(s)`] : []),
    ...(status?.withheld ? [`${status.withheld} published value(s) withheld`] : []),
  ];
  const helmBadges = laneBadges({
    lane: "Helm", retained, ownerState: helmRead?.state ?? null, ownerReason: helmRead?.reason, statusAgeS: status?.age_s ?? null,
    ready: status?.ready ?? null, readinessReasons: status?.reasons ?? null, incomplete: helmIncomplete,
    executionEnabled: helmRead?.state === "UNBOUND" ? null : false, mode: status?.evidence?.paper_label ?? (status ? "paper" : null),
    authorityNotes: ["UI read only; reports-only advisor", ...(status?.kill_switch === true ? ["kill switch on"] : [])],
  });
  const v5Badges = laneBadges({
    lane: "V5", ownerState, ownerReason: owner?.reason, statusAgeS: ownerAgeS,
    ready: owner?.ready ?? null, readinessReasons: owner?.readiness_reasons ?? null,
    executionEnabled: owner ? false : null, mode: owner?.mode ? owner.mode.toLowerCase() : null,
    authorityNotes: ["UI read only; reports-only advisor"],
  });
  const helmReadState = readState({ pending: helm.isPending, failed: helm.isError, hasData: Boolean(helm.data), lastGoodAtMs: helm.dataUpdatedAt || null, failedAtMs: helm.errorUpdatedAt || null, reason: helm.error?.message });
  const profileState = readState({ pending: profile.isPending, failed: profile.isError, hasData: Boolean(profile.data), lastGoodAtMs: profile.dataUpdatedAt || null, failedAtMs: profile.errorUpdatedAt || null, reason: profile.error?.message });
  return <div className="ev-page" data-page="fleet">
    <header><h1>Fleet · Compare</h1><p className="ev-note">Two PAPER lanes, read only. Four independent checks per lane; no combined status.</p></header>
    <div className="ev-lanes">
      <LaneSummary
        lane="V5" headline={!owner?.state ? "No status in scope" : ownerState !== "FRESH" ? `Owner status ${String(ownerState).toLowerCase()}: any readiness shown is as last published` : owner.ready === true ? "Owner reports ready" : owner.ready === false ? "Owner reports not ready" : "Readiness not published"}
        detail={<V5PauseNotice />} statusAtMs={typeof generated === "number" ? generated * 1000 : null} nowMs={nowMs}
        identity={[{ label: "Owner", value: owner?.bot_name ?? null }]}
        activity="V5 orders and fills are not published on Decisions (see the V5 control records there and the owner's executors under Bots); returned N / published total unknown"
        advisor={<>unverified · <GapLabel id="U7" /></>} badges={v5Badges} read={profileState} onRetry={() => void profile.refetch()}
        inspect={{ to: "/bots", label: "Inspect pause and receipts" }} decisionsTo="/decisions?lane=V5" />
      <LaneSummary
        lane="Helm" headline={headline.text} detail={<>{headline.detail}{mandateUntil && <p>Effective mandate end {mandateUntil}</p>}</>} statusAtMs={status ? status.generated_at * 1000 : null} nowMs={nowMs}
        identity={[{ label: "Image tag", value: status?.image_tag ?? null }, { label: "Image digest", value: status?.evidence?.image_sha256 ?? null }, { label: "Process boot", value: status?.boot_id ?? null }]}
        activity={executors ? returnedOfPublished(executors.returned ?? executors.rows.length, executors.published ?? executors.total, executors.complete ?? null) + " executors" : "executors not published"}
        advisor={<>no path · <GapLabel id="U14" /></>} badges={helmBadges} read={helmReadState} onRetry={() => void helm.refetch()}
        inspect={{ to: "/helm", label: "Inspect entries and exits" }} decisionsTo="/decisions?lane=Helm" />
    </div>
    <nav className="ev-card" aria-label="System and operating flow">
      <h2>System and operating flow</h2>
      <ul className="ev-plain">
        <li><Link to="/system/data-feeds">Market inputs: data feeds</Link> · <Link to="/system/engine-inputs">engine inputs</Link></li>
        <li><Link to="/system/readiness">Readiness and release checks</Link> · <Link to="/system/checks">services and alerts</Link></li>
        <li><Link to="/decisions">Decision records</Link> · <Link to="/agents/decisions">advisor report history</Link> · <Link to="/decision-lineage">research lineage</Link></li>
      </ul>
    </nav>
  </div>;
}
