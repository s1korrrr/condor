/**
 * One number and time formatter for the V5 pages (Fable UI review 2026-11-14, section 4 "Shared rules").
 * Pure functions. Unknown input (null, undefined, NaN, text that is not a decimal) is "—" for numbers and null for
 * times, so a caller can keep its own words ("unknown time") and nothing unknown ever turns into 0.
 * Decimal strings are rounded by string arithmetic, never through a float, so a 20-digit owner value stays exact.
 */

export const MINUS = '−';
const DASH = '—';
const MAX_DATE_MS = 8.64e15;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PLAIN = /^([+-]?)(\d*)\.?(\d*)$/;
const EXPONENT = /^([+-]?)(\d*)\.?(\d*)[eE]([+-]?\d+)$/;
const MAX_EXPONENT = 400;

/** Exact {neg, int, frac} for exponent text ("1.0049e0", "4.9e-19") by moving the decimal point in the digit string. */
function expand(match) {
  const [, sign, intDigits, fracDigits, exp] = match;
  if (intDigits === '' && fracDigits === '') return null;
  const shift = Number(exp);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > MAX_EXPONENT) return null;
  const digits = intDigits + fracDigits;
  const point = intDigits.length + shift;
  const int = point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0');
  const frac = point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point);
  return { neg: sign === '-', int: int.replace(/^0+(?=\d)/, '') || '0', frac };
}

/** {neg, int, frac} digit strings for a finite number or a decimal string, or null. */
function parse(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e21) return null;
    const abs = Math.abs(value);
    const text = String(abs);
    // A number printed in exponent form ("4.9e-21") is expanded as digits, exactly as the same string would be,
    // never rounded through toFixed() first (Sol R2 W1).
    if (text.includes('e')) {
      const parts = expand(EXPONENT.exec(text));
      return parts && { ...parts, neg: value < 0 };
    }
    return split(value < 0, text);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const exponent = EXPONENT.exec(text);
  if (exponent) return expand(exponent);
  const match = PLAIN.exec(text);
  if (!match || (match[2] === '' && match[3] === '')) return null;
  return { neg: match[1] === '-', int: match[2].replace(/^0+(?=\d)/, '') || '0', frac: match[3] };
}

function split(neg, text) {
  const [int, frac = ''] = text.split('.');
  return { neg, int: int.replace(/^0+(?=\d)/, '') || '0', frac };
}

export function decimalShift(value, places) {
  const parts = parse(value);
  if (!parts || !Number.isInteger(places) || Math.abs(places) > MAX_EXPONENT) return null;
  const digits = parts.int + parts.frac;
  const point = parts.int.length + places;
  const int = point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0');
  const frac = point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point);
  return `${parts.neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

export function decimalPercentRatio(value, base) {
  const end = parse(value), start = parse(base);
  if (!end || !start) return null;
  const places = Math.max(end.frac.length, start.frac.length);
  const integer = parts => {
    const magnitude = BigInt(parts.int + parts.frac.padEnd(places, '0'));
    return parts.neg ? -magnitude : magnitude;
  };
  const denominator = integer(start);
  if (denominator <= 0n) return null;
  const numerator = (integer(end) - denominator) * 100n;
  return { numerator, denominator };
}

export function rationalPercent(numerator, denominator, digits = 2) {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint' || denominator <= 0n || !Number.isInteger(digits) || digits < 0 || digits > 30) return null;
  const magnitude = numerator < 0n ? -numerator : numerator;
  const units = (magnitude * 2n * 10n ** BigInt(digits) + denominator) / (2n * denominator);
  const text = units.toString().padStart(digits + 1, '0');
  let left = magnitude, right = denominator;
  while (right) [left, right] = [right, left % right];
  const reducedNumerator = magnitude / left, reducedDenominator = denominator / left;
  let remainder = reducedDenominator, twos = 0, fives = 0;
  while (remainder % 2n === 0n) { remainder /= 2n; twos += 1; }
  while (remainder % 5n === 0n) { remainder /= 5n; fives += 1; }
  const sign = numerator < 0n ? MINUS : '';
  let exact;
  if (remainder === 1n) {
    const places = Math.max(twos, fives);
    const decimal = (reducedNumerator * 2n ** BigInt(places - twos) * 5n ** BigInt(places - fives)).toString().padStart(places + 1, '0');
    exact = `${sign}${places ? `${decimal.slice(0, -places)}.${decimal.slice(-places)}` : decimal}%`;
  } else {
    const roundedUnits = (magnitude * 20000n + denominator) / (2n * denominator);
    const roundedText = roundedUnits.toString().padStart(5, '0');
    const roundedSign = numerator < 0n && roundedUnits !== 0n ? MINUS : '';
    exact = `≈ ${roundedSign}${roundedUnits === 0n ? '0' : `${roundedText.slice(0, -4)}.${roundedText.slice(-4)}`} % (rounded)`;
  }
  return { value: `${numerator < 0n && units !== 0n ? '-' : ''}${digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}` : text}`, exact, direction: numerator < 0n ? -1 : numerator > 0n ? 1 : 0 };
}

export function decimalPercentChange(value, base, digits = 2) {
  const ratio = decimalPercentRatio(value, base);
  return ratio ? rationalPercent(ratio.numerator, ratio.denominator, digits) : null;
}

/** Add one unit in the last place to a string of digits. */
function increment(digits) {
  const out = digits.split('');
  for (let index = out.length - 1; index >= 0; index -= 1) {
    if (out[index] === '9') out[index] = '0';
    else { out[index] = String(Number(out[index]) + 1); return out.join(''); }
  }
  return `1${out.join('')}`;
}

/** Round half away from zero to exactly `digits` decimals; a result of zero is never negative. */
function round(parts, digits) {
  let { int, frac } = parts;
  let kept = frac.slice(0, digits).padEnd(digits, '0');
  if (frac.length > digits && frac[digits] >= '5') {
    const total = increment(int + kept);
    int = total.slice(0, total.length - digits);
    kept = digits ? total.slice(-digits) : '';
  }
  const zero = /^0*$/.test(int + kept);
  return { neg: parts.neg && !zero, int: int.replace(/^0+(?=\d)/, '') || '0', frac: kept, zero };
}

const group = int => int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const render = (parts, plus = false) =>
  `${parts.neg ? MINUS : plus && !parts.zero ? '+' : ''}${group(parts.int)}${parts.frac ? `.${parts.frac}` : ''}`;

function visible(parts, digits, plus = false) {
  const rounded = round(parts, digits);
  return { text: render(rounded, plus), zero: rounded.zero };
}

/** "1,234.50" with a true minus and no plus sign: `digits` decimals (default 2). */
export function fixed(value, digits = 2) {
  const parts = parse(value);
  return parts ? visible(parts, digits).text : DASH;
}

/** "+1,234.5" / "−1,234.5" / "0.0": sign for non-zero values only, no arrow. */
export function signed(value, digits = 2) {
  const parts = parse(value);
  return parts ? visible(parts, digits, true).text : DASH;
}

export function axis(value, digits = 2, plus = false) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  if (value === 0) return '0';
  return plus ? signed(value, digits) : fixed(value, digits);
}

/** "199,330.70 USDC". An empty unit leaves the unit off (an owner that did not publish one). */
export function usdc(value, unit = 'USDC') {
  const text = fixed(value, 2);
  return text === DASH || !unit ? text : `${text} ${unit}`;
}

/** Profit or loss: {text: "▲ +114.14" | "▼ −669.30" | "0.00" | "—", tone: "up" | "down" | "zero" | "none"}. */
export function pnl(value, digits = 2) {
  const parts = parse(value);
  if (!parts) return { text: DASH, tone: 'none' };
  const shown = visible(parts, digits, !parts.neg);
  if (shown.zero) return { text: shown.text, tone: 'zero' };
  return parts.neg ? { text: `▼ ${shown.text}`, tone: 'down' } : { text: `▲ ${shown.text}`, tone: 'up' };
}

/** Price: 0 decimals from 1,000, 2 decimals from 10, 4 decimals below 10. */
export function price(value) {
  const parts = parse(value);
  if (!parts) return DASH;
  // The bucket comes from the integer digits, exactly (999.99… stays below 1,000).
  const intDigits = parts.int === '0' ? 0 : parts.int.length;
  return visible(parts, intDigits >= 4 ? 0 : intDigits >= 2 ? 2 : 4).text;
}

/**
 * Coin amount, trailing zeros removed, never 18 decimals: from 1 up, 6 significant digits but every integer digit
 * (1,390.56; 1,234,567); below 1, 6 decimals (0.016246).
 * `asset` is appended when given ("0.016246 BTC").
 */
export function coin(value, asset) {
  return amount(value, asset, false);
}

/**
 * Coin quantity held, bought or sold (the Bots page): `coin()`, except that a non-zero value is never shown as "0".
 * Below 0.001 it keeps three significant digits, up to 8 decimals (0.00000049; 0.00000123), the most the dashboard
 * shows. Under 0.00000001 it reads "< 0.00000001" ("> −0.00000001" when negative): plain digits, never exponent
 * text. Zero is "0".
 *
 * Hover title (`ownerTitle`, shared by every owner value): the owner's exact text when it has at most 12 fractional
 * places after trailing zeros, which covers 18-decimal values such as 0.016245819000000000. Above 12 places it is
 * approximate: "≈ x (rounded)" to 12 places, and "≈ 0 (rounded)" for a non-zero amount below 0.0000000000005
 * (0.00000000000049). The cell text still reads "< 0.00000001"; only that hover is not exact.
 */
export function quantity(value, asset) {
  return amount(value, asset, true);
}

/**
 * -1, 0 or 1 for two decimal strings, compared exactly as digits (an 18-decimal value never goes through a float),
 * or null when either is not a decimal string. A table sorts a coin column by this, never by its display text.
 */
export function compareDecimal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return null;
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  const places = Math.max(a.frac.length, b.frac.length);
  const scaled = parts => {
    const magnitude = BigInt(parts.int + parts.frac.padEnd(places, '0'));
    return parts.neg ? -magnitude : magnitude;
  };
  const x = scaled(a), y = scaled(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

const SMALLEST_PLACES = 8;

function amount(value, asset, keepSmall) {
  const parts = parse(value);
  if (!parts) return DASH;
  let digits;
  if (parts.int !== '0') digits = Math.max(0, 6 - parts.int.length);
  else if (!keepSmall) digits = 6;
  else {
    const leading = /^0*/.exec(parts.frac)[0].length;
    if (leading >= SMALLEST_PLACES && /[1-9]/.test(parts.frac)) {
      const bound = `${parts.neg ? `> ${MINUS}` : '< '}0.${'0'.repeat(SMALLEST_PLACES - 1)}1`;
      return asset ? `${bound} ${asset}` : bound;
    }
    digits = Math.min(SMALLEST_PLACES, Math.max(6, leading + 3));
  }
  const rounded = round(parts, digits);
  const frac = rounded.frac.replace(/0+$/, '');
  const text = `${rounded.neg ? MINUS : ''}${group(rounded.int)}${frac ? `.${frac}` : ''}`;
  return asset ? `${text} ${asset}` : text;
}

/** Percent with a sign and one percent sign: "+1.45%" / "−1.45%" / "0.00%". */
export function pct(value, digits = 2) {
  const text = signed(value, digits);
  return text === DASH ? text : `${text}%`;
}

const TITLE_PLACES = 12;

/**
 * Hover title for an owner value: the owner's exact text, unless it carries more than 12 decimal places after
 * trailing zeros (a 28-digit Decimal quotient such as 34.41737209677040000000000001). Then it is the same
 * "≈ x (rounded)" form the dashboard uses for its own long quotients: "≈ 34.41737209677 (rounded)".
 */
export function ownerTitle(value) {
  const parts = parse(value);
  if (!parts) return null;
  if (parts.frac.replace(/0+$/, '').length <= TITLE_PLACES) return String(value);
  const rounded = round(parts, TITLE_PLACES);
  const frac = rounded.frac.replace(/0+$/, '');
  return `≈ ${rounded.neg ? MINUS : ''}${rounded.int}${frac ? `.${frac}` : ''} (rounded)`;
}

export function ownerTitleText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  const percent = text.endsWith('%');
  const title = ownerTitle((percent ? text.slice(0, -1) : text).replace(/^−/, '-'));
  if (title != null) return title.startsWith('≈') ? `${title}${percent ? '%' : ''}` : text;
  return text;
}

export function ownerDisplay(value, kind, { unit, digits = 2 } = {}) {
  if (!parse(value)) return { text: DASH, exact: null, tone: 'none' };
  const text = kind === 'usdc' ? usdc(value, unit)
    : kind === 'coin' ? coin(value, unit)
    : kind === 'quantity' ? quantity(value, unit)
    : kind === 'price' ? price(value)
    : kind === 'pct' ? pct(value, digits)
    : kind === 'bps' ? `${signed(value, digits)} ${unit ?? 'bps'}`
    : kind === 'pnl' ? pnl(value, digits).text
    : signed(value, digits);
  const number = text.match(/[−+]?\d[\d,]*(?:\.\d+)?/)?.[0];
  const tone = !number ? 'none' : !/[1-9]/.test(number) ? 'zero' : number.startsWith(MINUS) ? 'down' : 'up';
  if (tone === 'zero' && (kind === 'pnl' || kind === 'signed')) {
    const sign = compareDecimal(String(value), '0');
    if (sign) {
      const bound = number.slice(0, -1) + '1';
      return { text: `${sign < 0 ? MINUS : '+'}<${bound}`, exact: ownerTitle(value), tone: sign < 0 ? 'down' : 'up' };
    }
  }
  return { text, exact: ownerTitle(value), tone };
}

/** Whole number with separators ("200,000"); a fraction is rounded. */
export function count(value) {
  return fixed(value, 0);
}

const validMs = ms => typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
const two = number => String(number).padStart(2, '0');

function stamp(ms, nowMs, seconds, alwaysYear = false) {
  if (!validMs(ms)) return null;
  const at = new Date(ms);
  const now = alwaysYear ? null : validMs(nowMs) ? new Date(nowMs) : new Date();
  const year = at.getUTCFullYear() === now?.getUTCFullYear() ? '' : ` ${at.getUTCFullYear()}`;
  const clock = `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}${seconds ? `:${two(at.getUTCSeconds())}` : ''}`;
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}${year} ${clock} UTC`;
}

/** "14 Nov 11:34:22 UTC", or null when `ms` is not a representable time. The year appears only when it is not the current UTC year. */
export function utc(ms, nowMs = Date.now()) {
  return stamp(ms, nowMs, true);
}

/** "14 Nov 11:34 UTC" where seconds mean nothing, or null. */
export function utcMin(ms, nowMs = Date.now()) {
  return stamp(ms, nowMs, false);
}

/** "14 Nov 2026 11:34 UTC" for journal times that must display the year. */
export function utcMinWithYear(ms) {
  return stamp(ms, undefined, false, true);
}

/** "24 s" under 2 min, "3 min" under 2 h, "3 h 10 min" under 2 days, then "3 d 19 h"; whole units, rounded down. Unknown is "—". */
export function age(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return DASH;
  const total = Math.floor(Math.max(0, seconds));
  if (total < 120) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${Math.floor(hours / 24)} d`;
}

/** "14 Nov 11:34:22 UTC · 24 s ago", or null when `ms` is not a representable time. */
export function when(ms, nowMs = Date.now()) {
  const text = utc(ms, nowMs);
  return text == null || !validMs(nowMs) ? text : `${text} · ${age((nowMs - ms) / 1000)} ago`;
}
