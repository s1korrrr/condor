import type { PanelState } from '../panel-state';
import { StateGlyph } from '../primitives';
import './kit.css';

type RetainedRow = { owner: string; value: string; unit: string; state: PanelState };

export function LastKnownInset({ rows, qualifier = 'not in the total above' }: { rows: RetainedRow[]; qualifier?: string }) {
  if (!rows.length) return null;
  return <aside className="q-inset">
    <span className="sr-only">Last known values, {qualifier}.</span>
    <strong aria-hidden="true">Last known · {qualifier}</strong>
    {rows.map(row => <div className="q-inset__row" key={row.owner}>
      <span>{row.owner}</span>
      <span>{row.value} <small className="q-unit">{row.unit}</small></span>
      <StateGlyph state={row.state} />
    </div>)}
  </aside>;
}

export function BridgeInset({ value, unit, reason }: { value: string; unit: string; reason: string }) {
  return <aside className="q-inset">
    <span className="sr-only">Not reconciled: {value} {unit} {reason}</span>
    <span aria-hidden="true"><strong>Not reconciled:</strong> {value} <small className="q-unit">{unit}</small> {reason}</span>
  </aside>;
}

type Span = { from: number; to: number };
const utc = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
const stamp = (time: number) => `${utc.format(time).replace(',', '')} UTC`;

export function CoverageBar({ from, to, spans, endsAt }: Span & { spans: Span[]; endsAt: number | null }) {
  const end = endsAt == null ? to : Math.min(to, endsAt);
  const segments = spans.map(span => ({ from: Math.max(from, span.from), to: Math.min(end, span.to) }))
    .filter(span => span.to > span.from && Number.isFinite(new Date(span.from).getTime()) && Number.isFinite(new Date(span.to).getTime()));
  const last = Math.max(...segments.map(span => span.to));
  const early = segments.length > 0 && last < to;
  return <div className="q-coverage-bar">
    <span className="sr-only">{segments.length ? `Coverage: ${segments.map(span => `${stamp(span.from)} to ${stamp(span.to)}`).join('; ')}.` : 'No coverage.'}</span>
    <div className="q-coverage-bar__track" aria-hidden="true">
      {segments.map(span => <i key={`${span.from}:${span.to}`} style={{ left: `${100 * (span.from - from) / (to - from)}%`, width: `${100 * (span.to - span.from) / (to - from)}%` }} />)}
    </div>
    {early && <small>ends {stamp(last)}</small>}
  </div>;
}
