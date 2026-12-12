import { useEffect, useRef, type ReactNode } from 'react';
import { assetColor, formatDecimal, formatSigned, formatSignedAmount, metricTone } from './format';
import { decimalParts } from './decimal-display';
import { describePanelState, panelStateText, type PanelState } from './panel-state';
import { BarsChart, DonutChart, SparkChart, TimeSeriesChart, TooltipCard } from './kit/charts';
import { HeatStrip } from './kit/HeatStrip';
import { CHART, ratioPercentTick } from './kit/series';
import { TileGrid } from './kit/grid';

const stateShapes = {
  fresh: <circle cx="8" cy="8" r="6" fill="currentColor" />,
  stale: <><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></>,
  incomplete: <><circle cx="8" cy="8" r="6" /><path d="M8 2a6 6 0 0 0 0 12Z" fill="currentColor" /></>,
  collecting: <circle cx="8" cy="8" r="6" strokeDasharray="0.2 3.57" />,
  loading: <path d="M8 2a6 6 0 1 1-6 6" />,
  unavailable: <path d="M2 8h12" />,
  unsupported: <><circle cx="8" cy="8" r="6" /><path d="M4 12l8-8" /></>,
  unauthorized: <path d="M8 2 15 14H1Z" />,
  error: <path d="M8 2 15 14H1Z" fill="currentColor" />,
};

export function StateGlyph({ state }: { state: PanelState }) {
  const { text, details } = panelStateText(state);
  return <span className="q-state" data-state={state.kind} role="img" aria-label={details} tabIndex={details !== text ? 0 : undefined}>
    <svg data-shape={state.kind} aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {stateShapes[state.kind]}
    </svg>
    <span className="q-state__text">{text}</span>
  </span>;
}

export function PanelFrame({ panelId, title, scopeLabel, state, actions, children }: {
  panelId: string; title: string; scopeLabel?: string; state?: PanelState; actions?: ReactNode; children: ReactNode;
}) {
  return <section className="q-card" data-panel-id={panelId} data-state={state?.kind}>
    <header>
      <div><h2>{title}</h2>{scopeLabel && <p className="q-kicker">{scopeLabel}</p>}</div>
      {(state || actions) && <div className="q-card-actions">{actions}{state && <StateGlyph state={state} />}</div>}
    </header>
    {children}
  </section>;
}

export function Tag({ lane }: { lane: 'paper' | 'live' }) {
  return <span className="q-tag" data-lane={lane}>{lane.toUpperCase()}</span>;
}

function missingValue(state?: PanelState) {
  return state?.kind === 'unavailable' || state?.kind === 'error' || state?.kind === 'unsupported';
}

function TileValue({ value, unit, basis, state, tone }: {
  value: string; unit?: string; basis?: string; state?: PanelState; tone?: 'positive' | 'negative';
}) {
  const missing = missingValue(state);
  const text = missing ? '—' : value;
  const reason = missing && state?.reason?.trim();
  return <>
    <strong className={!missing && state?.kind !== 'stale' && tone ? `q-${tone}` : undefined} title={`${text}${unit ? ` ${unit}` : ''}`}>{text}{unit && <small className="q-unit">{unit}</small>}</strong>
    {basis && <small className="q-basis">{basis}</small>}
    {state && reason && !panelStateText(state).text.endsWith(` · ${reason}`) && <small className="q-reason">{reason}</small>}
  </>;
}

export function MetricCard({ panelId, title, value, unit, basis, note, tone, sparkline, delta, state }: {
  panelId: string; title: string; value: string; unit?: string; basis?: string; note?: string;
  tone?: 'positive' | 'negative'; sparkline?: ReactNode;
  /** Signed change over the comparison window; omitted (never "+0.00%") when that window is incomplete. */
  delta?: { amount: string | number | null; percent?: number | null } | null;
  state?: PanelState;
}) {
  const deltaTone = delta ? metricTone(delta.amount) : undefined;
  const stale = state?.kind === 'stale';
  return <article className="q-card q-kpi" data-panel-id={panelId} data-state={state?.kind}>
    <div className="q-kpi-head"><span>{title}</span>{state && <StateGlyph state={state} />}</div>
    <TileValue {...{ value, unit, basis, state, tone }} />
    {!missingValue(state) && <div className="q-kpi-foot">
      {delta && delta.amount != null
        ? <span className={`q-kpi-delta${!stale && deltaTone ? ` q-${deltaTone}` : ''}`}>{deltaTone === 'positive' ? '▲' : deltaTone === 'negative' ? '▼' : '●'} {formatSigned(delta.amount)}{delta.percent != null ? ` (${formatSigned(delta.percent * 100)}%)` : ''}</span>
        : note ? <small className="q-muted" title={note}>{note}</small> : <span />}
      {sparkline}
    </div>}
    {(missingValue(state) || delta?.amount != null) && note && note !== state?.reason ? <small className="q-muted" title={note}>{note}</small> : null}
  </article>;
}

export type StatTileView = { id: string; label: string; value: string | null; unit?: string; basis?: string; state: PanelState; note?: string; /** Sign and gain/loss color for a value whose label does not say PnL. */ signed?: boolean };

/** C18 strip: compact stats, each with its own typed state. Percent tiles receive a ratio and print a percent. */
export function StatStrip({ tiles, panelId = 'C18', ariaLabel = 'Capital statistics', min = 150 }: { tiles: StatTileView[]; panelId?: string; ariaLabel?: string; min?: number }) {
  return <TileGrid className="q-stats" panelId={panelId} label={ariaLabel} min={min}>
    {tiles.map(tile => {
      const isPercent = tile.unit === '%';
      const parts = decimalParts(tile.value, isPercent ? 2 : 0);
      const amount = parts && `${parts.negative ? '-' : ''}${parts.whole}.${parts.fraction}`;
      const signed = tile.unit !== 'x' && (tile.signed || (!isPercent && /pnl/i.test(tile.label)));
      const text = amount == null ? '—' : signed ? formatSignedAmount(amount, 2, { compact: true }).text : formatDecimal(amount);
      const nonzero = parts && (parts.whole !== '0' || parts.fraction !== '');
      const tone = nonzero && (tile.signed || /pnl|drawdown/i.test(tile.label)) ? parts.negative ? 'negative' : 'positive' : undefined;
      const note = tile.note ?? (tile.state.reason && tile.value == null ? tile.state.reason : undefined);
      return <article key={tile.id} className="q-stat" data-panel-id={tile.id} data-state={tile.state.kind}>
        <span><span className="q-stat__label">{tile.label}</span><StateGlyph state={tile.state} /></span>
        <TileValue value={text} unit={tile.unit} basis={tile.basis} state={tile.state} tone={tone} />
        {note && !(missingValue(tile.state) && note === tile.state.reason) ? <small title={note}>{note}</small> : null}
      </article>;
    })}
  </TileGrid>;
}

type SeriesPoint = { time: number; value: number | null };
const pctTick = (value: number) => `${(value * 100).toFixed(1)}%`;

/** C19: drawdown from the running peak as a hoverable loss area. Values are ratios ≤ 0; the worst point is marked. */
export function DrawdownChart({ series, worst, height = 220 }: { series: SeriesPoint[]; worst: SeriesPoint | null; height?: number }) {
  const known = series.filter(point => point.value != null);
  if (known.length < 2) return <p className="q-empty">Drawdown needs two complete equity observations in the range.</p>;
  return <TimeSeriesChart ariaLabel={`Drawdown, worst ${worst?.value == null ? 'unavailable' : pctTick(worst.value)}`} height={height} includeZero leftFormat={pctTick} leftTickFormat={ratioPercentTick} signed
    series={[{ id: 'drawdown', label: 'Drawdown', color: CHART.negative, area: true, points: series }]}
    highlight={worst?.value == null ? null : { time: worst.time, value: worst.value, label: `Max DD ${pctTick(worst.value)}` }} />;
}

/** C20: daily realized (gain/loss colors) and unrealized change bars, cumulative net as a line on its own scale. */
export function PnlBars({ days, unit, height = 240 }: { days: { day: string; realized: number | null; unrealized: number | null; cumulative: number | null }[]; unit: string; height?: number }) {
  const valued = days.filter(day => day.realized != null || day.unrealized != null);
  if (!valued.length) return <p className="q-empty">Daily realized and unrealized changes need at least one day of saved native performance.</p>;
  return <figure>
    <BarsChart ariaLabel={`Daily realized and unrealized PnL · ${unit}`} unit={unit} height={height}
      rows={valued.map(day => ({ label: day.day.slice(5), realized: day.realized, unrealized: day.unrealized, cumulative: day.cumulative }))}
      bars={[{ id: 'realized', label: 'Realized', color: CHART.positive, signColors: true }, { id: 'unrealized', label: 'Unrealized change', color: CHART.violet }]}
      line={{ id: 'cumulative', label: 'Cumulative net', color: CHART.cyan }} />
    <div className="q-legend"><span><i className="q-swatch" style={{ background: 'var(--q-positive)' }} />Realized (daily)</span><span><i className="q-swatch" style={{ background: 'var(--q-violet)' }} />Unrealized (daily change)</span><span><i className="q-swatch" style={{ background: 'var(--q-cyan)' }} />Cumulative net</span><span className="q-muted">{valued[0].day} → {valued[valued.length - 1].day} UTC</span></div>
  </figure>;
}

/** B23: several bots on one time axis and one unit. Gaps break lines; each series keeps its own color. */
export function MultiLine({ series, unit, height = 220 }: { series: { label: string; color: string; points: SeriesPoint[] }[]; unit: string; height?: number }) {
  const drawable = series.filter(row => row.points.filter(point => point.value != null).length >= 2);
  if (!drawable.length) return <p className="q-empty">A comparison line needs two saved observations per bot in the same window and unit.</p>;
  return <figure>
    <TimeSeriesChart ariaLabel={`Bot PnL comparison · ${unit}`} height={height} zeroLine includeZero signed leftFormat={value => formatSigned(value)}
      series={drawable.map(row => ({ id: row.label, label: row.label, color: row.color, unit, points: row.points }))} />
    <div className="q-legend">{drawable.map(row => { const last = [...row.points].reverse().find(point => point.value != null); return <span key={row.label}><i className="q-swatch" style={{ background: row.color }} />{row.label} {last?.value == null ? '' : formatSigned(last.value)} {unit}</span>; })}</div>
  </figure>;
}

/** Independent lifetime event counts do not imply a shared conversion cohort. */
export function LifecycleCounts({ stages }: { stages: { stage: string; count: number }[] }) {
  if (!stages.length) return <p className="q-empty">No lifecycle event counts are available.</p>;
  return <ul className="q-diag" aria-label="Independent lifecycle event counts">
    {stages.map(stage => <li key={stage.stage}><span>{stage.stage.replaceAll('_', ' ')}</span><strong>{stage.count}</strong></li>)}
  </ul>;
}

/** Rail bar: used / limit with a five-segment scale. Absent rails render as absent, not zero. */
export function RailBar({ name, used, limit, unit, state, utilization }: { name: string; used: string | null; limit: string | null; unit: string | null; state: string; utilization: number | null }) {
  const filled = utilization == null ? 0 : Math.max(0, Math.min(1, utilization));
  return <div className="q-rail" data-state={state}>
    <div className="q-bar-meta"><span>{name.replaceAll('_', ' ')}</span><span className="q-muted">{limit == null ? state : used == null && utilization == null ? `Usage unavailable · limit ${formatDecimal(limit)} ${unit ?? ''}` : `${used == null ? 'Used unavailable' : formatDecimal(used)} / ${formatDecimal(limit)} ${unit ?? ''}${utilization == null ? '' : ` · ${(filled * 100).toFixed(1)}%`}`}</span></div>
    <div className="q-rail-segments" aria-hidden="true">{[0, 1, 2, 3, 4].map(index => <span key={index} data-on={filled > index / 5} data-hot={filled > 0.8} />)}</div>
  </div>;
}

export function Donut({ slices, center, unit, complete }: { slices: { label: string; value: number }[]; center: string; unit: string; complete: boolean }) {
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  if (total <= 0) return <p className="q-empty">Composition is unavailable until priced holdings exist.</p>;
  return <>
    <DonutChart slices={slices.map(slice => ({ ...slice, color: assetColor(slice.label) }))} center={center} sub={complete ? unit : 'priced'} unit={unit} />
    {!complete && <p className="q-empty">Unpriced assets are excluded. This donut is not 100% of the account.</p>}
  </>;
}

export function StackedBar({ rows, highlight }: { rows: { label: string; value: number }[]; highlight?: string | null }) {
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  if (total <= 0) return <p className="q-empty">Asset allocation is unavailable.</p>;
  return <figure>
    <div className="q-stacked" role="img" aria-label="Asset allocation">
      {rows.map(row => <span key={row.label} data-highlighted={highlight === row.label} style={{ width: `${(row.value / total) * 100}%`, background: assetColor(row.label), opacity: highlight && highlight !== row.label ? 0.4 : 1 }} title={`${row.label} ${((row.value / total) * 100).toFixed(1)}%`} />)}
    </div>
    <div className="q-legend">{rows.map(row => <span key={row.label}><i className="q-swatch" style={{ background: assetColor(row.label) }} />{row.label} {((row.value / total) * 100).toFixed(1)}%</span>)}</div>
  </figure>;
}

export function Histogram({ bins, unit, sampleCount, excludedCount }: { bins: { from: number | null; to: number | null; label?: string; count: number }[]; unit: string; sampleCount: number; excludedCount: number }) {
  if (!bins.length) return <p className="q-empty">Execution histogram unavailable. Missing fill benchmarks are excluded, not plotted as zero.</p>;
  return <figure>
    <BarsChart ariaLabel={`Execution quality histogram · ${sampleCount} samples`} height={110} format={value => String(Math.round(value))}
      rows={bins.map(bin => ({ label: bin.label ?? (bin.from !== null && bin.to !== null ? `${bin.from}–${bin.to}` : bin.from === null ? `< ${bin.to}` : `>= ${bin.from}`), count: bin.count }))} bars={[{ id: 'count', label: `Fills (${unit})`, color: CHART.blue }]} signed={false} integer />
    <p className="q-muted">{sampleCount} samples · {unit}. {excludedCount} excluded from histogram.</p>
    <div className="sr-only"><table><caption>Fill counts per {unit} bin</caption><tbody>{bins.map(bin => <tr key={`${bin.from}:${bin.to}`}><th scope="row">{bin.label ?? (bin.from !== null && bin.to !== null ? `${bin.from}–${bin.to}` : bin.from === null ? `< ${bin.to}` : `>= ${bin.from}`)}</th><td>{bin.count}</td></tr>)}</tbody></table></div>
  </figure>;
}

/** `signed` colours by sign and prints +/-; `magnitude` (exposure, inventory value) is neutral, unsigned and tinted by size. */
export function Heatmap({ rows, columns, cells, metricLabel, unitLabel, mode = 'signed' }: {
  rows: string[];
  columns: string[];
  cells: { row: string; column: string; value: number | null; state?: PanelState }[];
  metricLabel: string;
  unitLabel: string;
  mode?: 'signed' | 'magnitude';
}) {
  const show = (value: number) => mode === 'signed' ? formatSigned(value) : formatDecimal(value);
  const lookup = new Map(cells.map(cell => {
    const value = missingValue(cell.state) || !Number.isFinite(cell.value) ? null : cell.value;
    return [`${cell.row}:${cell.column}`, { value, state: cell.state }] as const;
  }));
  const numbers = Array.from(lookup.values(), cell => cell.state?.kind === 'stale' ? null : cell.value).filter((value): value is number => value != null);
  // Scale to the data itself: a floor of 1 would wash out every cell when all values are below 1 (e.g. +0.25 USDC).
  const peak = Math.max(0, ...numbers.map(Math.abs)) || 1;
  return <figure aria-label={`${metricLabel} by symbol heatmap`} style={{ margin: 0 }}>
    <div style={{ overflowX: 'auto' }}>
    <div className="q-heat-grid" style={{ gridTemplateColumns: `88px repeat(${columns.length}, minmax(36px, 1fr))` }}>
    <div />
    {columns.map(column => <div key={column} className="q-muted" style={{ textAlign: 'center', fontSize: 11 }}>{column}</div>)}
    {rows.map(row => {
      const strip = columns.map(column => {
        const cell = lookup.get(`${row}:${column}`);
        const value = cell?.value;
        const text = value == null ? '—' : show(value);
        const title = `${row} · ${column}`;
        const amount = value == null ? (cell?.state ? '—' : '— · Unavailable') : `${text} ${unitLabel}`;
        const tone = mode === 'magnitude' ? 'var(--q-blue)' : value != null && value < 0 ? 'var(--q-negative)' : 'var(--q-positive)';
        const color = value == null ? 'transparent' : `color-mix(in srgb, ${tone} ${Math.round(Math.abs(value) / peak * 25)}%, var(--q-surface-raised))`;
        return { key: column, title, amount, text, color, empty: value == null, state: cell?.state, label: `${title} · ${metricLabel}: ${amount}` };
      });
      return <div key={row} style={{ display: 'contents' }}>
        <div className="q-muted" style={{ fontSize: 11 }}>{row}</div>
        <HeatStrip matrix cells={strip} ariaLabel={row} renderTooltip={index => {
          const item = strip[index];
          return <TooltipCard title={item.title} rows={[{ key: item.key, label: metricLabel, value: item.amount, color: item.state?.kind === 'stale' ? 'transparent' : item.color }]} />;
        }} />
      </div>;
    })}
    </div>
    </div>
    <div className="sr-only"><table><caption>{metricLabel} by symbol, {unitLabel}</caption>
      <thead><tr><th scope="col">Bot</th>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row}><th scope="row">{row}</th>{columns.map(column => {
        const cell = lookup.get(`${row}:${column}`);
        return <td key={column}>{cell?.value == null ? '—' : show(cell.value)}{cell?.state ? ` · ${describePanelState(cell.state)}` : cell?.value == null && ' · Unavailable'}</td>;
      })}</tr>)}</tbody>
    </table></div>
  </figure>;
}

/** Hoverable trend line. Pass timed points to show the sample time in the tooltip. */
export function Sparkline({ points, positive, unit, height = 28 }: { points: number[] | SeriesPoint[]; positive?: boolean; unit?: string; height?: number }) {
  return <SparkChart points={points} positive={positive} unit={unit} height={height} />;
}

export function Gauge({ ratio, label }: { ratio: number | null; label: string }) {
  const pct = ratio == null ? 0 : Math.min(1.15, Math.max(0, ratio));
  const length = 157;
  return <figure className="q-gauge-wrap">
    <svg viewBox="0 0 120 74" className="q-gauge" role="img" aria-label={label}>
      <path d="M10 62 A50 50 0 0 1 110 62" fill="none" stroke="var(--q-border)" strokeWidth="10" strokeLinecap="round" />
      <path d="M10 62 A50 50 0 0 1 110 62" fill="none" stroke={ratio == null ? 'transparent' : 'var(--q-blue)'} strokeWidth="10" strokeLinecap="round" strokeDasharray={`${pct * length} ${length}`} />
    </svg>
    <p>{label}</p>
  </figure>;
}

export function BarList({ rows, max }: { rows: { label: string; value: number; note?: string }[]; max: number }) {
  const peak = max > 0 ? max : 1;
  return <ul className="q-bars">
    {rows.map(row => <li key={row.label}>
      <div className="q-bar-meta"><span>{row.label}</span><span className="q-muted">{row.note ?? `${((row.value / peak) * 100).toFixed(1)}%`}</span></div>
      <div className="q-bar"><span style={{ width: `${Math.min(100, (row.value / peak) * 100)}%`, background: assetColor(row.label) }} /></div>
    </li>)}
  </ul>;
}

export function EvidenceDrawer({ open, title, sourceRefs, onClose }: { open: boolean; title: string; sourceRefs: string[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    else if (!open && node.open) node.close();
  }, [open]);
  return <dialog ref={dialog} className="q-drawer" aria-label={title} onCancel={event => {event.preventDefault();onClose();}}>
    <header><h2>{title}</h2><button type="button" className="q-chip" onClick={onClose}>Close</button></header>
    <ul>{sourceRefs.length ? sourceRefs.map(ref => <li key={ref}>{ref}</li>) : <li>No incident evidence is attached to this snapshot.</li>}</ul>
  </dialog>;
}
