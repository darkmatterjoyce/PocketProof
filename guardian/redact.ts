// Redaction gateway: personal details are replaced with placeholders BEFORE any text leaves
// the family computer for the AI. Prices, product names and shop names are kept, because the
// AI needs those to do its job. Runs on visible text, hidden text and the URL.

export type RedactionKind = 'name' | 'email' | 'phone' | 'postcode' | 'address' | 'card' | 'date of birth' | 'account number';

export interface Redacted {
  text: string;
  counts: Partial<Record<RedactionKind, number>>;
}

const STREET = '(?:street|st|road|rd|lane|ln|avenue|ave|close|drive|dr|way|court|ct|crescent|place|pl|gardens|grove|terrace|hill|park|square|mews|row|walk)';

/** Order matters: the most specific patterns run first so they aren't half-eaten by broader ones. */
const RULES: [RedactionKind, RegExp, string][] = [
  ['email', /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]'],
  // Card numbers: 13-19 digits with optional spaces or dashes
  ['card', /\b(?:\d[ -]?){12,18}\d\b/g, '[CARD]'],
  // "card ending 4417", "•••• 4417", "**** 4417"
  ['card', /((?:ending(?: in)?|ends with|[•*xX]{4}[ -]?)\s*)\d{4}\b/gi, '$1[CARD]'],
  ['date of birth', /\b(?:date of birth|dob|birthday)\b[:\s]*\d{1,2}[\/.\- ]\d{1,2}[\/.\- ]\d{2,4}/gi, '[DATE OF BIRTH]'],
  // UK phone numbers (07..., +44..., 020 ...)
  ['phone', /(?:\+44 ?\(?0?\)?|\b0)(?:\d[ -]?){8,9}\d\b/g, '[PHONE]'],
  // UK postcodes, e.g. SW1A 1AA, M1 1AE
  ['postcode', /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, '[POSTCODE]'],
  // "12 Oak Road", "Flat 3, 45 High Street"
  ['address', new RegExp(`\\b(?:(?:flat|apartment|apt|unit)[ \\t]+\\d{1,4}[a-z]?,?[ \\t]+)?\\d{1,4}[a-z]?,?[ \\t]+(?:[a-z']+[ \\t]+){0,3}${STREET}\\b`, 'gi'), '[ADDRESS]'],
  ['account number', /\b(?:account|acct|sort code|order|customer)\s*(?:no\.?|number|#|id)?[:\s#]*(?=[A-Z-]*\d)[A-Z0-9-]{6,}\b/gi, '[ACCOUNT NUMBER]'],
];

/** Labelled fields, e.g. "Name: Sam Lee", "Deliver to: Sam Lee". */
const NAME_LABEL = /\b((?:full )?name|deliver(?:y)? to|ship(?:ping)? to|recipient|cardholder|account holder|billing name|hi|hello|welcome back)\b([:,]?\s+)([a-z'’-]+(?:\s+[a-z'’-]+){0,2})(?=\s*(?:[,.\n]|$))/gi;

export function redact(input: string, knownNames: string[] = []): Redacted {
  const counts: Partial<Record<RedactionKind, number>> = {};
  const bump = (k: RedactionKind, n = 1) => (counts[k] = (counts[k] ?? 0) + n);
  let text = input;

  for (const [kind, re, replacement] of RULES) {
    text = text.replace(re, (...args) => {
      bump(kind);
      // support "$1[CARD]" style replacements
      return replacement.replace('$1', typeof args[1] === 'string' ? args[1] : '');
    });
  }
  text = text.replace(NAME_LABEL, (_m, label: string, sep: string) => {
    bump('name');
    return `${label}${sep}[NAME]`;
  });
  for (const name of knownNames.filter((n) => n.trim().length >= 2)) {
    const re = new RegExp(`\\b${name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
    text = text.replace(re, () => {
      bump('name');
      return '[NAME]';
    });
  }
  return { text, counts };
}

/** Only the shop's address and page path go to the AI, never query strings (they can hold emails or tokens). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

export function mergeCounts(...all: Partial<Record<RedactionKind, number>>[]) {
  const out: Partial<Record<RedactionKind, number>> = {};
  for (const c of all) for (const [k, v] of Object.entries(c)) out[k as RedactionKind] = (out[k as RedactionKind] ?? 0) + (v ?? 0);
  return out;
}
