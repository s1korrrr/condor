import { helmReadTimeS } from "./helm-model.mjs";
import { usePaperClock } from "./usePaperClock";
import type { HelmRead } from "./V5Helm";

const MAX_STATUS_AGE_S = 30; // condor/v5/helm.py

/** Age from generation, with the server-reported age as a lower bound even if the browser clock lags. */
export function useHelmClock(read: HelmRead | undefined, updatedAt: number) {
  const nowMs = usePaperClock();
  const elapsedS = Math.max(0, nowMs - updatedAt) / 1000;
  const status = read?.status;
  const ageS = status && Number.isFinite(elapsedS) && status.generated_at > 0 && Number.isFinite(status.generated_at)
    && status.age_s >= 0 && Number.isFinite(status.age_s)
    ? Math.max(nowMs / 1000 - status.generated_at, status.age_s + elapsedS) : null;
  const effectiveRead = read?.state === "FRESH" && (ageS === null || ageS > MAX_STATUS_AGE_S)
    ? { ...read, state: "STALE" as const } : read;
  return { read: effectiveRead, ageS, nowS: helmReadTimeS(read, elapsedS) };
}
