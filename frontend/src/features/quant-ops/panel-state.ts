import { formatAge } from './format-age';

/** Typed panel states (spec §5.4). A panel renders exactly one; the footer reports the worst on the page. */
export type PanelStateKind = 'fresh' | 'stale' | 'collecting' | 'incomplete' | 'loading' | 'unavailable' | 'unsupported' | 'unauthorized' | 'error';

export type PanelState = {
  kind: PanelStateKind;
  reason?: string;
  /** Source observation time (ISO) when the value is an observation. */
  observedAt?: string | null;
  /** Collecting progress: samples held versus samples required. */
  sample?: { have: number; need: number };
};

export const PANEL_STATE_LABEL: Record<PanelStateKind, string> = {
  fresh: 'Fresh',
  stale: 'Stale',
  collecting: 'Sampling',
  incomplete: 'Partial',
  loading: 'Loading',
  unavailable: 'Unavailable',
  unsupported: 'Unsupported',
  unauthorized: 'Unauthorized',
  error: 'Error',
};

export const FRESH: PanelState = { kind: 'fresh' };

export function panelStateText(state: PanelState, now = Date.now()) {
  const label = PANEL_STATE_LABEL[state.kind];
  const age = state.observedAt ? formatAge(now - Date.parse(state.observedAt)) : '';
  const sample = state.sample ? `${state.sample.have}/${state.sample.need}` : '';
  const reason = state.reason?.trim() ?? '';
  const shortReason = reason.length > 40 ? `${reason.slice(0, 39).replace(/\s+\S*$/, '')}…` : reason;
  const fact = age || sample || shortReason || (state.kind === 'fresh' ? '' : 'No details provided');
  const text = fact ? `${label} · ${fact}` : label;
  return { text, details: state.observedAt || sample || reason ? describePanelState(state, age) : text };
}

export function describePanelState(state: PanelState, age?: string): string {
  const parts = [PANEL_STATE_LABEL[state.kind]];
  if (age) parts.push(age);
  if (state.sample) parts.push(`${state.sample.have}/${state.sample.need} samples`);
  if (state.observedAt) {
    const observed = Date.parse(state.observedAt);
    parts.push(Number.isFinite(observed)
      ? `observed ${new Date(observed).toISOString().slice(0, 19).replace('T', ' ')} UTC`
      : 'Observation time unavailable');
  }
  if (state.reason) parts.push(state.reason);
  return parts.join(' · ');
}

/**
 * State for a panel built from rows. Owners whose heartbeat is not current fall back to last-known rows, and
 * those rows must read as stale rather than fresh; an empty panel is unavailable, never "fresh with zero rows".
 */
export function rowsPanelState(count: number, emptyReason: string, staleOwners: { name: string; observedAt: string | null }[]): PanelState {
  if (!count) return { kind: 'unavailable', reason: emptyReason };
  if (!staleOwners.length) return { kind: 'fresh' };
  const oldest = staleOwners.map(owner => owner.observedAt).filter((at): at is string => Boolean(at)).sort()[0] ?? null;
  return {
    kind: 'stale', observedAt: oldest,
    reason: `Last-known rows: ${staleOwners.map(owner => owner.name).join(', ')} ${staleOwners.length === 1 ? 'has' : 'have'} no current owner heartbeat.`,
  };
}
