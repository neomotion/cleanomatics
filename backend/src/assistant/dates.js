const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?`;

/** "24 December", "Dec 24th", "December 24, 2026" as regular expression source. */
export const NAMED_DATE = String.raw`\b(?:${DAY}\s+(?:of\s+)?${MONTH}|${MONTH}\.?\s+${DAY})\b(?:,?\s+\d{4}\b)?`;

export function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function parseNamedDate(text) {
  const year = text.match(/\d{4}/)?.[0] ?? '';
  const day = text.match(/\d{1,2}/)[0].padStart(2, '0');
  const month = MONTHS.indexOf(text.match(/(?!of\b|st\b|nd\b|rd\b|th\b)[a-z]{3}/i)[0].toLowerCase()) + 1;
  return { year, monthDay: `-${String(month).padStart(2, '0')}-${day}` };
}

/** Every date in a text, as YYYY-MM-DD, or -MM-DD when no year is written. */
export function datesIn(text, { anyCase = false } = {}) {
  const iso = text.match(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g) ?? [];
  // Month names need a capital letter in answers, so that "task 3 may be closed" is not read as 3 May.
  const named = text.match(new RegExp(NAMED_DATE, anyCase ? 'gi' : 'g')) ?? [];
  return [...iso, ...named.map(parseNamedDate).map(({ year, monthDay }) => year + monthDay)];
}
