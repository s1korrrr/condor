import type { PanelState } from '../panel-state';
import { StateGlyph } from '../primitives';
import './kit.css';

export function TruthBar({ worst, owners, sentence }: {
  worst: PanelState; owners: { name: string; state: PanelState }[]; sentence: string;
}) {
  return <section className="q-truth" role="status" aria-live="polite">
    <StateGlyph state={worst} />
    <strong>{sentence}</strong>
    <ul>{owners.map(({ name, state }) => <li key={name}>{name} <StateGlyph state={state} /></li>)}</ul>
  </section>;
}
