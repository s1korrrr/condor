import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { describePanelState, type PanelState } from '../panel-state';
import { stepIndex, tooltipPlacement } from './heat-strip';
import './heat-strip.css';

export type HeatCell = {
  key: string;
  /** Any CSS color or token expression. Empty cells use the neutral track color instead. */
  color: string;
  empty?: boolean;
  state?: PanelState;
  text?: string;
  /** Plain-text description announced for the active cell (screen readers and keyboard users). */
  label: string;
};

/**
 * One row of equal cells, index 0 at the LEFT edge. Hover, keyboard focus (arrow keys, Home/End) and touch
 * (tap or drag across the strip) show the same tooltip, so the strip is inspectable on every input type.
 * `onSelect` fires on click, tap or Enter/Space with the cell index.
 */
export function HeatStrip({ cells, ariaLabel, renderTooltip, onSelect, height = 22, maxCellWidth = 28, matrix = false }: {
  cells: HeatCell[]; ariaLabel: string; renderTooltip: (index: number) => ReactNode; onSelect?: (index: number) => void; height?: number; maxCellWidth?: number;
  matrix?: boolean;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number; side: 'top' | 'bottom' } | null>(null);
  const [tabKey, setTabKey] = useState<string | null>(null);
  const [portal, setPortal] = useState<Element | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    stripRef.current = node;
    setPortal(node?.closest('[data-quant-ops]') ?? null);
  }, []);
  const count = cells.length;
  const activeIndex = activeKey === null ? -1 : cells.findIndex(cell => cell.key === activeKey);
  const shown = activeIndex < 0 ? null : activeIndex;
  const tabIndex = tabKey === null ? 0 : cells.findIndex(cell => cell.key === tabKey);
  if (activeKey !== null && shown === null) setActiveKey(null);
  if (tabIndex < 0) setTabKey(null);

  const indexAt = (target: EventTarget | null) => {
    const node = (target as HTMLElement | null)?.closest?.('[data-i]') as HTMLElement | null;
    return node && stripRef.current?.contains(node) ? Number(node.dataset.i) : null;
  };
  const move = (event: PointerEvent) => {
    const index = indexAt(document.elementFromPoint(event.clientX, event.clientY) ?? event.target);
    if (index !== null) setActiveKey(cells[index].key);
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || shown === null) return;
    const focused = indexAt(document.activeElement);
    setActiveKey(focused === null ? null : cells[focused].key);
  };
  const key = (event: KeyboardEvent) => {
    const next = stepIndex(event.key, indexAt(event.target) ?? 0, count);
    if (next !== null) {
      event.preventDefault();
      (stripRef.current?.children[next] as HTMLButtonElement)?.focus();
      setActiveKey(cells[next].key);
    }
  };

  const reposition = useCallback(() => {
    const strip = stripRef.current, tip = tipRef.current;
    if (!strip || !tip || shown === null) return;
    const cell = strip.children[shown] as HTMLElement | undefined;
    if (!cell) return;
    const rect = cell.getBoundingClientRect(), size = tip.getBoundingClientRect();
    setPlace(tooltipPlacement(rect, { width: size.width, height: size.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [shown]);
  useLayoutEffect(() => { reposition(); }, [reposition, renderTooltip, count]);
  useEffect(() => {
    if (shown === null) return;
    window.addEventListener('scroll', reposition, true); window.addEventListener('resize', reposition);
    // A touch has no pointerleave: a tap elsewhere dismisses the tooltip.
    const outside = (event: globalThis.PointerEvent) => { if (!stripRef.current?.contains(event.target as Node)) setActiveKey(null); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setActiveKey(null); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('scroll', reposition, true); window.removeEventListener('resize', reposition);
      document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape);
    };
  }, [shown, reposition]);

  return <>
    <div ref={attach} className="q-heat" role="group" aria-roledescription={matrix ? undefined : 'timeline'} aria-label={`${ariaLabel}.${matrix ? '' : ' Newest on the left.'} Arrow keys move between cells.`}
      data-count={count} data-matrix={matrix || undefined}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`, height: matrix ? undefined : height, maxWidth: matrix ? undefined : count * maxCellWidth }}
      onPointerDown={move}
      onPointerMove={event => { if (event.pointerType === 'touch') move(event); }} onPointerLeave={leave}
      onBlur={() => setActiveKey(null)} onKeyDown={key}>
      {cells.map((cell, index) => <button key={cell.key} type="button" className={matrix ? 'q-heat-cell' : undefined}
        data-i={index} data-state={cell.state?.kind} data-empty={cell.empty ? '' : undefined} data-active={index === shown ? '' : undefined}
        tabIndex={index === tabIndex ? 0 : -1}
        aria-label={cell.state ? `${cell.label} · ${describePanelState(cell.state)}` : cell.label}
        onFocus={() => { setTabKey(cell.key); setActiveKey(cell.key); }} onPointerEnter={() => setActiveKey(cell.key)}
        onClick={() => { setActiveKey(cell.key); onSelect?.(index); }}
        style={cell.empty || cell.state?.kind === 'stale' ? undefined : { background: cell.color }}>
        {!cell.empty && cell.state?.kind === 'stale' ? <svg data-shape="stale" aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></svg> : cell.text}
      </button>)}
    </div>
    {shown !== null && createPortal(
      <div role="tooltip" ref={tipRef} className="q-heat-tip" data-side={place?.side} style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}>
        {renderTooltip(shown)}
        {cells[shown].state && <div>{describePanelState(cells[shown].state)}</div>}
      </div>, portal ?? document.body)}
  </>;
}
