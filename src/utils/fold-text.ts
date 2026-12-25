/**
 * @fileoverview Linear-time Unicode folding for case-, accent-, apostrophe-, dash-, and NBSP-insensitive matching.
 * @module utils/fold-text
 */

const COMBINING_MARKS = /\p{M}+/gu;
const FOLD_CHARS = /[\u0131\u0142\u00F8\u0111\u00DF\u2019\u2018\p{Pd}\u2212\u00A0]/gu;

const CHAR_MAP: Readonly<Record<string, string>> = {
  '\u0131': 'i', // ı
  '\u0142': 'l', // ł
  '\u00F8': 'o', // ø
  '\u0111': 'd', // đ
  '\u00DF': 'ss', // ß
  '\u2019': "'", // ’
  '\u2018': "'", // ‘
  '\u00A0': ' ',
};

/**
 * Fold text for OECD search and codelist matching: case, diacritics,
 * curly apostrophes (`’`/`‘` → `'`), Unicode dashes (`\p{Pd}`, `−` → `-`),
 * non-breaking space (`U+00A0` → `' '`), and folded Latin letters
 * (`ı→i`, `ł→l`, `ø→o`, `đ→d`, `ß→ss`).
 */
export function foldText(text: string): string {
  const stripped = text
    .toLowerCase()
    .replace(COMBINING_MARKS, '')
    .normalize('NFD')
    .replace(COMBINING_MARKS, '');
  return stripped.replace(FOLD_CHARS, (ch) => CHAR_MAP[ch] ?? '-');
}
