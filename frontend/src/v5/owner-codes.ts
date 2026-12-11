/**
 * Plain words for the raw owner codes the V5 pages used to print as they came. The code stays visible in small print
 * (see OwnerCode.tsx); a code that is not listed here is shown exactly as published, never reworded by guesswork.
 */
const WORDS: Record<string, string> = {
  "journal.reader_capacity_near": "The owner's journal reader is close to its capacity limit",
  OWNER_JOURNAL_EXCEEDED: "The owner's paper journal has passed its size budget",
  OWNER_JOURNAL_SEGMENT_CAPACITY: "The owner's paper journal has reached its segment limit",
  OWNER_JOURNAL_INVENTORY_UNAVAILABLE: "The owner could not list its paper journal segments",
  observation_journal_exceeded: "The owner's paper journal has passed its size budget",
  observation_journal_segment_capacity: "The owner's paper journal has reached its segment limit",
  observation_journal_inventory_unavailable: "The owner could not list its paper journal segments",
  journal_evidence_held: "Journal evidence is held back",
  native_execution_continues: "Native execution continues",
  operator_entry_pause: "New entries are paused by the operator",
  "primary byte budget recent window": "The owner cut this read at its byte budget and published only the recent window",
  primary_byte_budget_recent_window: "The owner cut this read at its byte budget and published only the recent window",
  OWNER_SECTION_DEGRADED: "The owner reports a degraded section in this read",
  // The owner emits this when ANY accounting field has an unavailable reason; realized can be published while
  // unrealized is not, so the words claim nothing about which values are missing.
  native_accounting_partial: "The owner did not publish some accounting values at this sample",
};

const MARKS = /^missing_fresh_marks:([A-Z0-9]{2,12}(?:,[A-Z0-9]{2,12})*)$/;
/** Owner codes that carry a value: `missing_fresh_marks:BNB,SOL` names the coins whose price was not fresh. */
function parameterisedWords(text: string): string | null {
  const coins = MARKS.exec(text)?.[1];
  return coins ? `${coins.split(",").join(", ")} price not fresh at this sample, so equity is unknown` : null;
}

export interface OwnerCodeText { words: string | null; code: string; }

/** The plain-words sentence for a known owner code (words), or null when the code is not one we can explain. */
export function ownerCodeWords(code: unknown): OwnerCodeText | null {
  if (typeof code !== "string") return null;
  const text = code.trim();
  if (!text || text.length > 200) return null;
  return { words: Object.hasOwn(WORDS, text) ? WORDS[text] : parameterisedWords(text), code: text };
}

/**
 * Money record gap text ("wallet: degraded (missing_fresh_marks:BNB); accounting: degraded (native_accounting_partial)")
 * in plain words. Only a published reason code that is listed above is reworded; a state without a reason, and any
 * other code, stays exactly as published.
 */
export function ownerGapWords(gap: unknown): string {
  if (typeof gap !== "string") return "";
  return gap.split("; ").map(part => {
    const match = /^(wallet|accounting): ([a-z_]+) \(([^()]+)\)$/.exec(part);
    const words = match ? ownerCodeWords(match[3])?.words : null;
    return match && words ? words : part;
  }).join("; ");
}
