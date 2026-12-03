import type { FieldSpec, StateInput } from '../types.js';

export const DEFAULT_MAX_STATE_CHARS = 120_000;

export function serializeState(
  state: StateInput,
  maxChars = DEFAULT_MAX_STATE_CHARS,
): { text: string; truncated: boolean } {
  const raw = typeof state === 'string' ? state : JSON.stringify(state, null, 2);
  if (raw.length <= maxChars) {
    return { text: raw, truncated: false };
  }
  return {
    text: raw.slice(0, maxChars),
    truncated: true,
  };
}

/**
 * Find a unique [start, end] character span for `needle` in `stateText`.
 * Matches Sift's grounding contract:
 * - Uniquely matched text evidence returns `[start, end]`.
 * - Missing or ambiguous (multiple occurrences) evidence returns `null`.
 */
export function findUniqueSpan(
  stateText: string,
  needle: string | null | undefined,
): [number, number] | null {
  if (!needle || !stateText) return null;
  const trimmed = needle.trim();
  if (!trimmed) return null;

  // 1. Exact case-sensitive unique match
  const firstExact = stateText.indexOf(trimmed);
  if (firstExact !== -1) {
    const secondExact = stateText.indexOf(trimmed, firstExact + 1);
    if (secondExact === -1) {
      return [firstExact, firstExact + trimmed.length];
    }
    return null; // Ambiguous exact match
  }

  // 2. Case-insensitive unique match
  const lowerState = stateText.toLowerCase();
  const lowerNeedle = trimmed.toLowerCase();
  const firstCI = lowerState.indexOf(lowerNeedle);
  if (firstCI !== -1) {
    const secondCI = lowerState.indexOf(lowerNeedle, firstCI + 1);
    if (secondCI === -1) {
      return [firstCI, firstCI + trimmed.length];
    }
    return null;
  }

  return null;
}

/**
 * Find any match (even if non-unique) for `source_only` verification.
 */
export function containsNormalizedLiteral(stateText: string, candidate: string): boolean {
  if (!candidate || !stateText) return false;
  const normState = stateText.toLowerCase().replace(/\s+/g, ' ');
  const normCand = candidate.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normCand) return false;
  return normState.includes(normCand);
}

/**
 * Check if a numeric value appears literally in `stateText` (allowing comma separators
 * and optional trailing zeros, e.g. 1080 matches "$1,080.00" or "1080.0").
 */
export function isNumberInSource(stateText: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const numberPattern = /-?\d[\d,]*(?:\.\d+)?/g;
  const matches = stateText.match(numberPattern);
  if (!matches) return false;
  for (const m of matches) {
    const parsed = Number(m.replace(/,/g, ''));
    if (Number.isFinite(parsed) && Math.abs(parsed - value) < 1e-6) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a YYYY-MM-DD date appears literally in `stateText` in ISO or common US/human formats.
 */
export function isDateInSource(stateText: string, isoDate: string): boolean {
  if (stateText.includes(isoDate)) return true;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return false;
  const year = m[1]!;
  const monthNum = Number(m[2]!);
  const dayNum = Number(m[3]!);
  const monthNames = [
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
  ];
  const shortMonths = monthNames.map((n) => n.slice(0, 3));
  const lower = stateText.toLowerCase();

  // Check slash/dash variants: MM/DD/YYYY, M/D/YYYY, DD/MM/YYYY, YYYY/MM/DD
  const numericVariants = [
    `${m[2]}/${m[3]}/${year}`,
    `${monthNum}/${dayNum}/${year}`,
    `${m[3]}/${m[2]}/${year}`,
    `${dayNum}/${monthNum}/${year}`,
    `${year}/${m[2]}/${m[3]}`,
    `${m[2]}-${m[3]}-${year}`,
    `${m[3]}-${m[2]}-${year}`,
  ];
  if (numericVariants.some((v) => lower.includes(v))) return true;

  // Check month name + day (and optionally year)
  const fullMonth = monthNames[monthNum - 1];
  const shortMonth = shortMonths[monthNum - 1];
  if (fullMonth && shortMonth) {
    const nameRegex = new RegExp(
      `\\b(?:${fullMonth}|${shortMonth}\\.?)\\s+0?${dayNum}(?:st|nd|rd|th)?(?:,?\\s+${year})?\\b`,
      'i',
    );
    const revRegex = new RegExp(
      `\\b0?${dayNum}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${fullMonth}|${shortMonth}\\.?)(?:,?\\s+${year})?\\b`,
      'i',
    );
    if (nameRegex.test(stateText) || revRegex.test(stateText)) return true;
  }

  return false;
}

/**
 * Verify whether an extracted scalar value is grounded in the source text,
 * returning `{ grounded, span }`.
 */
export function verifyGrounding(
  stateText: string,
  value: unknown,
  fieldType: FieldSpec['type'],
  sourceQuote?: string | null,
  hasImages = false,
): { grounded: boolean; span: [number, number] | null } {
  if (value === null || value === undefined) {
    return { grounded: true, span: null };
  }

  // First try exact span from model-supplied verbatim source_quote
  const quoteSpan = findUniqueSpan(stateText, sourceQuote);
  if (quoteSpan) {
    // Also verify the value matches the quote for numeric/date types
    if (fieldType === 'number' && typeof value === 'number') {
      const slice = stateText.slice(quoteSpan[0], quoteSpan[1]);
      if (isNumberInSource(slice, value)) {
        return { grounded: true, span: quoteSpan };
      }
    } else if (fieldType === 'text' && typeof value === 'string') {
      const valueSpan = findUniqueSpan(stateText, value);
      return { grounded: true, span: valueSpan ?? quoteSpan };
    } else {
      return { grounded: true, span: quoteSpan };
    }
  }

  if (fieldType === 'text' && typeof value === 'string') {
    const span = findUniqueSpan(stateText, value);
    if (span) return { grounded: true, span };
    const grounded = containsNormalizedLiteral(stateText, value) || hasImages;
    return { grounded, span: null };
  }

  if (fieldType === 'number' && typeof value === 'number') {
    const grounded = isNumberInSource(stateText, value) || hasImages;
    const span = findUniqueSpan(stateText, String(value));
    return { grounded, span };
  }

  if (fieldType === 'date' && typeof value === 'string') {
    const grounded = isDateInSource(stateText, value) || hasImages;
    const span = findUniqueSpan(stateText, value);
    return { grounded, span };
  }

  if ((fieldType === 'time' || fieldType === 'datetime') && typeof value === 'string') {
    const span = findUniqueSpan(stateText, value);
    const grounded = Boolean(span) || containsNormalizedLiteral(stateText, value) || hasImages;
    return { grounded, span };
  }

  if (fieldType === 'enum' && typeof value === 'string') {
    const span = findUniqueSpan(stateText, value);
    const grounded =
      Boolean(span) ||
      Boolean(sourceQuote && containsNormalizedLiteral(stateText, sourceQuote)) ||
      containsNormalizedLiteral(stateText, value) ||
      hasImages;
    return { grounded, span };
  }

  if (sourceQuote && containsNormalizedLiteral(stateText, sourceQuote)) {
    return { grounded: true, span: quoteSpan };
  }

  return { grounded: hasImages, span: null };
}

/**
 * Normalize simple ISO date/time strings safely.
 */
export function normalizeIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1000 && year <= 9999) {
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

export function normalizeIsoTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(trimmed);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] ? Number(m[3]) : 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return m[3] ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(hh)}:${pad(mm)}`;
}

export function normalizeIsoDateTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return trimmed.includes('T') ? trimmed : new Date(parsed).toISOString();
}
