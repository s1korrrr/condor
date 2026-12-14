import { useQuery } from "@tanstack/react-query";
import { createElement } from "react";
import { fetchWithDeadline } from "./request-policy.ts";

const ENTRY = /\/assets\/(v5-[A-Za-z0-9_-]+\.js)/;

/** The entry script this page was loaded from, or null in development. */
export function loadedBuildId(doc: { querySelectorAll(selector: string): ArrayLike<{ getAttribute(name: string): string | null }> } | undefined = typeof document === "undefined" ? undefined : document): string | null {
  if (!doc) return null;
  for (const script of Array.from(doc.querySelectorAll("script[src]"))) {
    const match = ENTRY.exec(script.getAttribute("src") ?? "");
    if (match) return match[1];
  }
  return null;
}

/** A banner is due only when both ids are known and differ: an unknown id is never a reason to ask for a reload. */
export function buildReplaced(loaded: string | null, served: string | null | undefined): boolean {
  return Boolean(loaded) && Boolean(served) && loaded !== served;
}

async function readServedBuild(): Promise<string | null> {
  const response = await fetchWithDeadline("/api/v5/build", { credentials: "include", cache: "no-store" });
  if (!response.ok) return null;
  const body = await response.json() as { build_id?: unknown };
  return typeof body.build_id === "string" ? body.build_id : null;
}

/** Polls the served build id; `replaced` turns true when the server now serves another build than this page loaded. */
export function useBuildWatch(intervalMs = 60_000) {
  const loaded = loadedBuildId();
  const query = useQuery({ queryKey: ["v5-build"], queryFn: readServedBuild, refetchInterval: intervalMs, retry: false, enabled: loaded !== null });
  return { loaded, served: query.data ?? null, replaced: buildReplaced(loaded, query.data) };
}

/** A non-blocking banner; it never reloads by itself, so a pinned record keeps its place until the reviewer chooses. */
export function ReloadBanner() {
  const { replaced } = useBuildWatch();
  if (!replaced) return null;
  return createElement("div", { className: "ev-reload", role: "status" },
    createElement("span", null, "Build changed: a newer dashboard build is being served. Your review position is kept until you reload."),
    createElement("button", { type: "button", className: "v5-button", onClick: () => location.reload() }, "Reload"));
}
