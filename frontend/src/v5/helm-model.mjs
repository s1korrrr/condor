/** Helm page headline from the read state alone: what the runtime itself published, never inferred. */
import { MINUS, age, coin, compareDecimal, count, ownerDisplay, ownerTitleText, price, quantity, utcMin } from './format.mjs';
import { tri } from './shown.mjs';

const SCALE = 10n ** 30n;
const words = value => typeof value === 'string' && value ? value.replaceAll('_', ' ') : 'not published';

function decimal(value) {
  if (typeof value !== 'string' || !/^(?:\d{1,18}(?:\.\d{1,30})?|\.\d{1,30})$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole || '0') * SCALE + BigInt(fraction.padEnd(30, '0'));
}

function points(value) {
  const fraction = (value % SCALE).toString().padStart(30, '0').replace(/0+$/, '');
  return `${value / SCALE}${fraction ? `.${fraction}` : ''}`;
}

/**
 * The server's own time at the read, moved on by the seconds since the response arrived: the one clock every age on
 * the Helm surfaces is judged against. Undated reads give undefined, and no age is then claimed.
 */
export function helmReadTimeS(read, elapsedS) {
  const readAt = read?.observed_at, now = typeof readAt === 'number' ? readAt + elapsedS : NaN;
  return Number.isFinite(now) ? now : undefined;
}

function adaptiveAmount(value, { priceValue = false, unit } = {}) {
  const exact = String(value);
  // Use the quantity formatter below the standard price precision so a tiny
  // positive price keeps its significant digits or a positive display bound.
  const text = priceValue && compareDecimal(exact, '0.0001') !== -1 ? price(value) : quantity(value);
  const label = unit ? `${text} ${unit}` : text;
  if (/^[<>]/.test(text)) return { text: label, title: exact };
  if (compareDecimal(exact, text.replaceAll(',', '').replace(MINUS, '-')) !== 0) return { text: `≈ ${label}`, title: exact };
  return { text: label, title: undefined };
}

export function helmRiskAmount(value, unit = '') {
  const shown = ownerDisplay(value, 'usdc', { unit });
  const exact = String(value);
  const sign = compareDecimal(exact, '0');
  if (shown.tone !== 'zero' || !sign) return shown;
  return { text: adaptiveAmount(value, { unit }).text, exact, tone: sign > 0 ? 'up' : 'down' };
}

function signalRule(signal, lineKnown) {
  if (signal.policy === 'breakout') {
    const trend = tri(signal.require_uptrend, 'uptrend required', 'uptrend optional', 'trend requirement unknown');
    return `Breakout: ${tri(signal.breakout, 'yes', 'no')} · ${trend} · trend up: ${tri(signal.trend_up, 'yes', 'no')}`;
  }
  if (signal.policy === 'rsi_turn') {
    return `RSI turn: ${tri(signal.turn, 'yes', 'no')} · score ${count(signal.score)} · minimum ${count(signal.minimum_score)}`;
  }
  if (signal.policy !== 'rsi_rebound') return 'Signal policy unknown';
  if (!Number.isSafeInteger(signal.rsi_length) || signal.rsi_length <= 0 || !lineKnown) return 'Rule not published by Helm';
  return `RSI rebound: RSI(${count(signal.rsi_length)}) crosses up through ${coin(signal.oversold)}`;
}

export function helmCoinRow(row, { fresh, nowS }) {
  const signal = row.signal;
  const known = typeof nowS === 'number';
  const time = utcMin(signal?.at == null ? null : signal.at * 1000, known ? nowS * 1000 : undefined);
  const ageS = time == null || !known ? null : nowS - signal.at;
  const problem = !fresh ? 'Helm status is stale'
    : ageS == null ? 'Signal time not published' : ageS < 0 ? 'Signal time is in the future'
    : ageS > 30 ? 'Signal is stale' : null;
  const line = decimal(signal?.oversold), rsi = decimal(signal?.rsi);
  const lineKnown = line != null && line <= 100n * SCALE;
  const bagFields = {
    active: !fresh ? 'Helm status is stale' : !Array.isArray(row.active_amounts) ? 'Not published'
      : row.active_amounts.map(value => value == null ? 'Amount unknown' : quantity(value, row.pair.split('-')[0])).join(' · ') || 'No active tranches',
    held: '—', heldTitle: undefined, breakeven: '—', breakevenTitle: undefined,
    bagNote: !fresh ? 'Helm status is stale' : row.bag == null ? 'Bag not published by Helm'
      : Array.isArray(row.bag) && row.bag.length === 0 ? 'Helm published no bags' : 'Bag values unavailable',
  };
  // A null signal gets plain dashes and one explanation above the table.
  const result = !signal ? {
    pair: row.pair, signalPublished: false, rule: '—', rsi: '—', atr: '—', decision: '—', sample: '—', rsiTitle: undefined,
    showsStateAndHold: Boolean(fresh && row.status && row.candidate_hold),
    owner: fresh ? `State: ${words(row.status)} · entry hold: ${words(row.candidate_hold)}` : '— · Helm status is stale',
    ...bagFields,
  } : {
    pair: row.pair, signalPublished: true,
    rule: problem ? `Rule unavailable · ${problem}` : signalRule(signal, lineKnown),
    rsi: `— · ${problem ?? 'RSI or line not published by Helm'}`, rsiTitle: undefined,
    atr: `— · ${problem ?? 'ATR not published by Helm'}`,
    decision: `— · ${problem ?? 'Entry decision not published'}`,
    sample: !time ? 'Signal time not published' : ageS == null ? `${time} · age unknown` : `${time} · ${ageS < 0 ? 'ahead of this read' : `${age(ageS)} ago`}${!fresh || ageS > 30 ? ' · stale' : ''}`,
    owner: fresh ? `State: ${words(row.status)} · entry hold: ${words(row.candidate_hold)}` : '— · Helm status is stale',
    ...bagFields,
  };
  if (signal && !problem) {
    if (signal.policy !== 'rsi_rebound') {
      result.rsi = rsi != null && rsi <= 100n * SCALE ? `RSI ${coin(signal.rsi)}` : '— · RSI not published by Helm';
    } else if (rsi != null && rsi <= 100n * SCALE && lineKnown) {
      const distance = rsi - line;
      result.rsiTitle = `RSI ${ownerTitleText(signal.rsi)} − line ${ownerTitleText(signal.oversold)} = ${ownerTitleText(`${distance < 0n ? '−' : ''}${points(distance < 0n ? -distance : distance)}`)}`;
      result.rsi = `RSI ${coin(signal.rsi)}, ${distance === 0n ? 'on the line' : `${coin(points(distance < 0n ? -distance : distance))} points ${distance < 0n ? 'below' : 'above'} the line`}`;
      if (distance <= 0n) result.rsi += `: a buy needs RSI to rise above ${coin(signal.oversold)}`;
    }
    const atr = decimal(signal.atr_fraction), min = decimal(signal.min_atr_fraction), max = decimal(signal.max_atr_fraction);
    if (atr != null) {
      if (min == null || max == null) result.atr = '— · ATR band not published by Helm';
      else if (min > max) result.atr = '— · ATR band is invalid';
      else if (!Number.isSafeInteger(signal.atr_length) || signal.atr_length <= 0) result.atr = '— · ATR length not published by Helm';
      else result.atr = `ATR(${count(signal.atr_length)})/close ${coin(signal.atr_fraction)}, ${atr < min ? 'below' : atr > max ? 'above' : 'inside'} the ${coin(signal.min_atr_fraction)}–${coin(signal.max_atr_fraction)} band`;
    }
    if (typeof signal.decision?.enter === 'boolean' && signal.decision.reason) {
      result.decision = `Entry signal: ${signal.decision.enter ? 'yes' : 'no'} · Helm: ${words(signal.decision.reason)}`;
    }
  }
  if (fresh && row.bag && !Array.isArray(row.bag)) {
    const { held_amount: held, breakeven_price: breakeven } = row.bag;
    const heldSign = compareDecimal(String(held), '0');
    const priceSign = compareDecimal(String(breakeven), '0');
    const asset = row.pair.split('-')[0];
    if (heldSign === 0 && priceSign === 0) {
      result.held = quantity(held, asset);
      result.bagNote = 'No bag';
    } else if (heldSign === 1 && priceSign === 1) {
      const quantityDisplay = adaptiveAmount(held, { unit: asset });
      result.held = quantityDisplay.text;
      result.heldTitle = quantityDisplay.title;
      const priceDisplay = adaptiveAmount(breakeven, { priceValue: true });
      result.breakeven = priceDisplay.text;
      result.breakevenTitle = priceDisplay.title;
      result.bagNote = '';
    } else if (heldSign === 1 && breakeven == null) {
      result.bagNote = 'Breakeven unavailable';
    }
  }
  return result;
}

/** The one note above the coins table when some or all coins have no published buy rule or signal. */
export function helmCoinsNote(rows, withheld) {
  const missing = rows.filter(row => !row.signalPublished).length;
  if (!missing) return null;
  // The withheld count covers the whole read. Only zero rules out an invalid signal.
  const reason = withheld === 0 ? 'Helm did not publish them.' : 'Helm did not publish them, or Condor withheld them as invalid.';
  if (missing < rows.length) return `A dash in place of a coin’s buy rule and signal means its signal values are unavailable. ${reason}`;
  const owner = rows.every(row => row.showsStateAndHold) ? ' The state and hold reason below come from Helm.' : '';
  return `No signal values are shown. ${reason}${owner}`;
}

/** Time, age and reason of a published point in time; "not published" when the owner gives nothing, never a guess. */
function whenAndWhy(atS, reason, nowS) {
  const time = utcMin(typeof atS === 'number' ? atS * 1000 : null, typeof nowS === 'number' ? nowS * 1000 : undefined);
  const why = typeof reason === 'string' && reason ? words(reason) : null;
  if (!time) return why ? `time not published · ${why}` : 'not published';
  const ago = typeof nowS !== 'number' ? '' : nowS < atS ? ' · ahead of this read' : ` · ${age(nowS - atS)} ago`;
  return `${time}${ago} · ${why ?? 'reason not published'}`;
}

/** One coin's last decision as Helm published it (condor's `last_decision {at, reason}`). */
export function helmLastDecision(row, { nowS } = {}) {
  return whenAndWhy(row?.last_decision?.at, row?.last_decision?.reason, nowS);
}

/** What Helm itself says it has been doing: the newest published decision, or that no decision time is published. */
function helmActivity(status, nowS) {
  const decided = (Array.isArray(status.symbols) ? status.symbols : []).filter(row => typeof row?.last_decision?.at === 'number');
  const newest = decided.reduce((best, row) => (best && best.last_decision.at >= row.last_decision.at ? best : row), null);
  return newest ? `Latest decision: ${newest.pair ?? 'a coin'} ${helmLastDecision(newest, { nowS })}.` : 'No decision time published.';
}

/**
 * Entry-check results that mean "no entry signal yet" in the engine's signal policies (modular_spot_core/signals.py).
 * Only these upgrade a ready gate to "waiting for a signal"; any other coin hold (planner codes such as bag_gap_not_met,
 * same_candle, cooldown; atr_unavailable; unknown) leaves the headline neutral with the coin named.
 */
const SIGNAL_WAIT = new Set(['no_rebound', 'low_volatility', 'high_volatility', 'no_turn', 'score_below_minimum', 'no_breakout']);

export function helmHeadline(read, { nowS } = {}) {
  if (!read) return { text: '', good: false };
  if (read.state === 'UNBOUND') return { text: 'Not connected to this dashboard', good: false };
  // No status file: only absence is known. The runtime may be stopped or still starting; neither is claimed.
  if (read.state === 'UNAVAILABLE' && read.reason === 'HELM_STATUS_MISSING') return { text: 'No status file published; current state unknown', good: false };
  if (read.state === 'UNAVAILABLE') return { text: `Status file unreadable (${words(read.reason ?? 'unknown')})`, good: false };
  const status = read.status;
  const lastAt = utcMin(status ? status.generated_at * 1000 : null) ?? 'unknown time';
  const stopped = !!status?.reasons?.includes('runtime_stopped');
  if (stopped) return { text: `Stopped (last status ${lastAt})`, good: false };
  if (read.state !== 'FRESH') return { text: `No status update since ${lastAt}; current state unknown`, good: false };
  if (status?.ready === true) {
    if (status.operator_entry_paused === true) return { text: 'Running, not buying: new entries paused by the operator', good: false };
    if (status.entries_held) return { text: `Running, not buying: ${words(status.entries_held)}`, good: false };
    // Red comes only from owner gate fields: a controller gate other than 'ready' holds new buys (e.g. symbol_fault
    // with the faulted pairs in its note). Coin holds are the first "no" of a per-coin preview, not a gate: they can
    // only upgrade the text to "waiting for a signal", never turn it red.
    const gates = Array.isArray(status.gates) ? status.gates : [];
    // A published gate other than 'ready' is closed (red); a missing or withheld gate is unknown (neutral), never closed.
    const previous = gates.filter(row => row?.gate === 'ENTRY_HOLD' && status.entries_held === null && status.operator_entry_paused === false);
    const closed = gates.filter(row => typeof row?.gate === 'string' && row.gate !== 'ready' && !previous.includes(row));
    if (closed.length) {
      const named = closed.map(row => `${words(row.gate)}${row?.note ? ` (${row.note})` : ''}`).join('; ');
      return { text: `Running, not buying: ${named}`, good: false };
    }
    if (previous.length) return { text: 'Running; current gate unknown', good: null,
      detail: `Previous entry hold: ${previous.map(row => words(row.note)).join('; ')}. No current entry hold reported by the runtime.` };
    if (!gates.length || gates.some(row => typeof row?.gate !== 'string')) return { text: 'Running; entry gate not published', good: null };
    const symbols = Array.isArray(status.symbols) ? status.symbols : [];
    const other = symbols.filter(row => !SIGNAL_WAIT.has(row?.candidate_hold));
    if (symbols.length && !other.length) {
      // "No entry signal" is all the holds say. The latest published decision is added so the page never reads as idle.
      return { text: 'Running, waiting for a signal', good: true,
        detail: `No coin has an entry signal: ${[...new Set(symbols.map(row => row.candidate_hold))].map(words).join(', ')}. ${helmActivity(status, nowS)}` };
    }
    const holds = other.map(row => `${row?.pair ?? 'a coin'}: ${row?.candidate_hold ? words(row.candidate_hold) : 'no entry check published this tick'}`).join(' · ');
    return { text: 'Running, entry gate ready', good: null, detail: `${holds ? `${holds}. ` : ''}${helmActivity(status, nowS)}` };
  }
  return { text: `Publishing status, ready: ${tri(status?.ready, 'yes', 'no')}`, good: false };
}
