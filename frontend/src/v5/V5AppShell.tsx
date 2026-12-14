import { Banknote, Bot, Eye, ListChecks, LogOut, Menu, Moon, Network, ScanSearch, Settings, ShieldCheck, Sun, Wallet, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { v5Api } from "./api";
import { paperWorkspaceLabel } from "./policy";
import { useTheme } from "@/hooks/useTheme";
import { useAuth } from "@/lib/auth";
import { usePaperClock } from "./usePaperClock";
import { ReloadBanner } from "./build-watch";
import { useEscapeLayer } from "./escape-stack";
import { SYSTEM_ALIASES, SYSTEM_TABS } from "./system-routes";
import "./phone.css";

/**
 * Six menu groups (S6 organization decision, 30 Nov): Overview, V5 (Bot, Wallet), Helm, Market, System, Research. Each group
 * owns the older pages it replaces; they stay reachable from the group's sub-row, so no address stops working.
 */
type NavGroup = { to: string; label: string; icon: typeof Wallet; pages: [to: string, label: string][] };

const nav: NavGroup[] = [
  { to: "/", label: "Fleet", icon: Wallet, pages: [["/", "Compare"], ["/bots", "V5"], ["/capital", "Wallet"], ["/helm", "Helm"]] },
  { to: "/decisions", label: "Decisions", icon: ListChecks, pages: [["/decisions", "Decisions"]] },
  { to: "/money", label: "Money", icon: Banknote, pages: [["/money", "Money"]] },
  { to: "/market", label: "Market", icon: ScanSearch, pages: [["/market", "Market"], ["/market/stocks", "OKX stocks"]] },
  { to: "/agents", label: "Advisors", icon: Bot, pages: [["/agents", "Task coverage"], ["/agents/decisions", "Report history"], ["/sessions", "Sessions"]] },
  { to: "/system/readiness", label: "More", icon: Network, pages: [...SYSTEM_TABS.map(([tab, label]): [string, string] => [`/system/${tab}`, label]), ["/research", "Research"], ["/backtests", "Tradepad"], ["/learning", "Learning"], ["/research-factory", "Research factory"], ["/decision-lineage", "Research lineage"]] },
];

/** The group a path belongs to: its own page, or a sub-page (e.g. /agents/x under Research). */
function groupOf(pathname: string): NavGroup | null {
  pathname = SYSTEM_ALIASES.get(pathname) ?? pathname;
  return nav.find(group => group.pages.some(([to]) => to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`))) ?? null;
}

export function V5AppShell({ children, reconnecting = false }: { children: React.ReactNode; reconnecting?: boolean }) {
  const { pathname } = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const subNavRef = useRef<HTMLElement>(null);
  const [navOpen, setNavOpen] = useState(false);
  useEscapeLayer(navOpen, () => setNavOpen(false));
  const query = useQueryClient();
  const { theme, toggleTheme } = useTheme();
  const { logout } = useAuth();
  const profile = useQuery({ queryKey: ["v5-profile"], queryFn: v5Api.profile, refetchInterval: 15_000 });
  const paperLabel = paperWorkspaceLabel(profile.data);
  const group = groupOf(pathname);
  const subPath = SYSTEM_ALIASES.get(pathname) ?? pathname;
  const onSystem = subPath.startsWith("/system");
  const safety = <><ShieldCheck className="h-3.5 w-3.5 text-[var(--color-primary)]" />{pathname === "/market/stocks" ? "OKX stocks · public market observations · execution disabled" : paperLabel ?? "V5 profile · separate Razer service · execution disabled · baseline and account owners unbound"}<NavLink to="/system/readiness" className="underline">Readiness and open gates</NavLink></>;
  // The one most specific sub-page that matches (exact, else the longest prefix): /market/stocks marks only OKX stocks,
  // /market/BTC marks Market, /agents/x marks Agents; "/" matches only exactly.
  const subActive = group?.pages.map(([to]) => to).filter(to => subPath === to || (to !== "/" && subPath.startsWith(`${to}/`))).sort((x, y) => y.length - x.length)[0] ?? null;
  const heading = group?.pages.find(([to]) => to === pathname)?.[1] ?? (onSystem ? "System" : pathname.startsWith("/agents/") ? "Agent workspace" : pathname.startsWith("/sessions/") ? "Session record" : pathname === "/market/stocks" ? "Stocks" : "RSI V5");
  useEffect(() => {
    setNavOpen(false);
    for (const nav of [navRef.current, subNavRef.current]) {
      const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
      if (active?.offsetParent) active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [pathname]);
  return <div className="condor-shell condor-native flex h-dvh flex-col">
    <header className="condor-topbar v5-shell-header">
      <div className="v5-shell-primary">
        <NavLink to="/" className="v5-shell-brand flex shrink-0 items-center gap-2 font-bold tracking-tight"><img src="/condor_old.jpeg" alt="RSIBOT" className="h-6 w-6 rounded-full" /><span className="text-sm">RSIBOT <span className="text-[var(--color-primary)]">V5</span></span></NavLink>
        {!reconnecting && <div className="v5-shell-scope" title={paperLabel ?? "Razer · advisor reports only · live disabled"}><span className="v5-shell-scope-long">{paperLabel ? "PAPER · live disabled" : "ADVISOR · live disabled"}</span><details className="v5-shell-scope-short v5-phone-safety hidden"><summary><span className="v5-shell-mode">{paperLabel ? "PAPER" : "ADVISOR"}</span><small>execution disabled</small></summary><div className="v5-phone-safety-body">{safety}</div></details></div>}
        <PhoneClock />
        <button className="v5-shell-menu" aria-label={navOpen ? "Close navigation" : "Open navigation"} aria-expanded={navOpen} aria-controls="v5-main-navigation" onClick={() => setNavOpen(open => !open)}>{navOpen ? <X size={16} /> : <Menu size={16} />}Menu</button>
      </div>
      <nav ref={navRef} id="v5-main-navigation" aria-label="Main navigation" className={`v5-shell-nav${navOpen ? " is-open" : ""}`}>
        {nav.map(item => { const { to, label, icon: Icon } = item; const current = item === group; return <Link key={to} to={to} aria-current={current ? "page" : undefined} onClick={() => setNavOpen(false)} className={`v5-shell-link ${current ? "bg-[var(--color-primary)]/15 text-[var(--color-primary)]" : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"}`}><Icon className="h-3.5 w-3.5 shrink-0" />{label}</Link>; })}
      </nav>
      <div className="v5-shell-tools"><span className="v5-shell-route text-sm text-[var(--color-text-muted)]">{heading}</span><NavLink to="/settings" aria-label="V5 settings" title="V5 settings" className={({ isActive }) => `rounded p-1.5 ${isActive ? "bg-[var(--color-primary)]/15 text-[var(--color-primary)]" : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]"}`}><Settings className="h-4 w-4" /></NavLink><button onClick={toggleTheme} className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]" title={theme === "dark" ? "Switch to light mode" : theme === "light" ? "Switch to color-blind mode" : "Switch to dark mode"}>{theme === "dark" ? <Sun className="h-4 w-4" /> : theme === "light" ? <Eye className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</button><button aria-label="Refresh V5 workspace" title="Refresh V5 workspace" onClick={() => { void query.invalidateQueries({ queryKey: ["v5-workspace"] }); void query.invalidateQueries({ queryKey: ["v5-sessions"] }); }} className="rounded px-2 py-1 text-sm text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]">Refresh</button><button aria-label="Sign out of RSI V5" title="Sign out" onClick={logout} className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]"><LogOut className="h-4 w-4" /></button></div>
    </header>
    <div id="v5-shell-status-slot" role="status">
      {reconnecting && <div className="border-b border-[var(--color-border)] px-4 py-2 text-sm">V5 session reconnecting. Showing last loaded workspace data.</div>}
    </div>
    {!reconnecting && <div role="status" className="v5-shell-safety flex flex-wrap items-center gap-2 border-b border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-text-muted)]">{safety}</div>}
    {group && group.pages.length > 1 && <nav ref={subNavRef} aria-label={`${group.label} pages`} className="v5-shell-subnav flex flex-wrap gap-1 border-b border-[var(--color-border)] px-4 py-1.5 text-sm">{group.pages.map(([to, label]) => { const isActive = to === subActive; return <Link key={to} to={to} aria-current={isActive ? "page" : undefined} className={`rounded-md px-2.5 py-1 ${isActive ? "bg-[var(--color-primary)]/15 text-[var(--color-primary)]" : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"}`}>{label}</Link>; })}</nav>}
    <ReloadBanner />
    <main className="v5-shell-main relative flex-1 overflow-auto p-3 sm:p-6"><div className="mx-auto w-full max-w-[1600px]">
      {onSystem && <nav aria-label="System tools" className="v5-phone-tools hidden"><Link to="/system/settings">Settings</Link><button onClick={toggleTheme}>Theme: {theme}</button><button onClick={() => { void query.invalidateQueries({ queryKey: ["v5-workspace"] }); void query.invalidateQueries({ queryKey: ["v5-sessions"] }); }}>Refresh workspace</button><button onClick={logout}>Sign out</button></nav>}
      {children}</div></main>
  </div>;
}

function PhoneClock() {
  const utc = new Date(usePaperClock()).toISOString();
  return <time className="v5-shell-clock hidden" dateTime={utc}>{utc.slice(11, 19)} UTC</time>;
}
