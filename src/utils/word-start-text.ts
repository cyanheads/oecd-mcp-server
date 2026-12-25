/**
 * @fileoverview Unicode-folded, word-start token matching and uncovered-word scoring for search.
 * @module utils/word-start-text
 */

import { foldText } from '@/utils/fold-text.js';

/** A letter or digit continues a word; any other character ends one. */
const WORD_CHAR = /[\p{L}\p{N}]/u;
const WORD_RUN = /[\p{L}\p{N}]+/gu;
const LOWERCASE_LETTER = /\p{Ll}/u;
const UPPERCASE_LETTER = /\p{Lu}/u;
const COMBINING_MARK = /\p{M}/u;
const INTERNAL_HYPHEN = /(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/u;
const INTERNAL_HYPHEN_GLOBAL = /(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/gu;

const EMPTY_STARTS: ReadonlySet<number> = new Set();
const EMPTY_LIST: readonly number[] = [];

function isDoubleQuote(code: number): boolean {
  return code === 0x22 || code === 0x201c || code === 0x201d;
}

/** Strip leading and trailing straight (`"`) or curly (`“`, `”`) double quotes in O(n). */
function stripOuterDoubleQuotes(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && isDoubleQuote(token.charCodeAt(start))) start++;
  while (end > start && isDoubleQuote(token.charCodeAt(end - 1))) end--;
  return start === 0 && end === token.length ? token : token.slice(start, end);
}

/**
 * Prepare a search query into folded tokens: split on whitespace, fold each
 * token with {@link foldText}, strip leading/trailing straight and curly double
 * quotes, and drop any tokens left empty.
 */
export function tokenizeSearchQuery(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const tokens: string[] = [];
  for (const raw of trimmed.split(/\s+/)) {
    const token = stripOuterDoubleQuotes(foldText(raw));
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
}

/** Read the first full Unicode code point of a non-empty string. */
function firstChar(text: string): string {
  const code = text.charCodeAt(0);
  return code >= 0xd800 && code <= 0xdbff && text.length > 1 ? text.slice(0, 2) : text.charAt(0);
}

/** Read the full Unicode code point immediately preceding UTF-16 offset `at` (> 0). */
function prevChar(text: string, at: number): string {
  const code = text.charCodeAt(at - 1);
  return code >= 0xdc00 && code <= 0xdfff && at >= 2 ? text.slice(at - 2, at) : text.charAt(at - 1);
}

/**
 * Fold `text` identically to {@link foldText} while recording every UTF-16
 * offset in the folded string that began at a lowercase-to-uppercase camelCase
 * step (`\p{Ll}` → `\p{Lu}`, ignoring intervening `\p{M}` combining marks so
 * NFC `áB` and NFD `a\u0301B` behave identically).
 */
function foldWithCamelStarts(text: string): {
  folded: string;
  camelList: readonly number[];
  camelStarts: ReadonlySet<number>;
} {
  if (!LOWERCASE_LETTER.test(text) || !UPPERCASE_LETTER.test(text)) {
    return { folded: foldText(text), camelList: EMPTY_LIST, camelStarts: EMPTY_STARTS };
  }

  const rawCamelStarts: number[] = [];
  let prevWasLower = false;
  let hasNonAscii = false;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    if (cp < 0x80) {
      if (cp >= 65 && cp <= 90) {
        if (prevWasLower) rawCamelStarts.push(i);
        prevWasLower = false;
      } else if (cp >= 97 && cp <= 122) {
        prevWasLower = true;
      } else {
        prevWasLower = false;
      }
    } else {
      hasNonAscii = true;
      const ch = step === 2 ? text.slice(i, i + 2) : text.charAt(i);
      if (COMBINING_MARK.test(ch)) {
        i += step;
        continue;
      }
      if (UPPERCASE_LETTER.test(ch)) {
        if (prevWasLower) rawCamelStarts.push(i);
        prevWasLower = false;
      } else if (LOWERCASE_LETTER.test(ch)) {
        prevWasLower = true;
      } else {
        prevWasLower = false;
      }
    }
    i += step;
  }

  if (rawCamelStarts.length === 0) {
    return { folded: foldText(text), camelList: EMPTY_LIST, camelStarts: EMPTY_STARTS };
  }
  if (!hasNonAscii) {
    return {
      folded: text.toLowerCase(),
      camelList: rawCamelStarts,
      camelStarts: new Set(rawCamelStarts),
    };
  }

  const parts: string[] = [];
  const camelList: number[] = [];
  let prev = 0;
  let foldedLength = 0;
  for (const boundary of rawCamelStarts) {
    const piece = foldText(text.slice(prev, boundary));
    parts.push(piece);
    foldedLength += piece.length;
    camelList.push(foldedLength);
    prev = boundary;
  }
  parts.push(foldText(text.slice(prev)));

  return {
    folded: parts.join(''),
    camelList,
    camelStarts: new Set(camelList),
  };
}

function internalHyphenPositions(token: string): Set<number> {
  const positions = new Set<number>();
  for (const match of token.matchAll(INTERNAL_HYPHEN_GLOBAL)) {
    positions.add(match.index);
  }
  return positions;
}

function matchesWithInternalHyphens(
  folded: string,
  at: number,
  token: string,
  internalPositions: ReadonlySet<number>,
): boolean {
  for (let i = 0; i < token.length; i++) {
    const actual = folded.charAt(at + i);
    if (internalPositions.has(i)) {
      if (actual !== '-' && actual !== ' ') return false;
    } else if (actual !== token.charAt(i)) {
      return false;
    }
  }
  return true;
}

/**
 * Text prepared once for testing many folded tokens against it. A token matches
 * where it starts a word: at the start of the text, after a character that is
 * neither a letter nor a digit (space, hyphen, parenthesis, apostrophe, `&`),
 * or at a lowercase-to-uppercase step in the text as published (`RioMarkers`),
 * even across length-changing Unicode folds (`ß→ss`, `İ→i`, combining marks).
 * Matching ignores case, accents, curly apostrophes, dash variants, and NBSP,
 * and reads the token as a prefix (`price` matches `Prices`, `tiva` matches
 * `(TiVA)` but not `activation`). An internal hyphen between word characters
 * (`house-prices`, `covid-19`) matches either `-` or a space adjacently without
 * splitting the token across the text. A token that opens on a separator (`&`,
 * `-oecd`) matches wherever it occurs.
 */
export class WordStartText {
  /** Text folded via {@link foldText}, which tokens are searched in. */
  readonly #folded: string;
  /** Strictly ascending camelCase start offsets in `#folded`. */
  readonly #camelList: readonly number[];
  /** Lookup set for `#camelList`. */
  readonly #camelStarts: ReadonlySet<number>;
  /** Lazily computed `#folded` with internal hyphens normalized to spaces. */
  #hyphenNormalized: string | undefined;
  /** Lazily extracted `[start, end)` word spans in `#folded`. */
  #wordSpans: ReadonlyArray<readonly [number, number]> | undefined;

  constructor(text: string) {
    const { folded, camelList, camelStarts } = foldWithCamelStarts(text);
    this.#folded = folded;
    this.#camelList = camelList;
    this.#camelStarts = camelStarts;
  }

  #getHyphenNormalized(): string {
    this.#hyphenNormalized ??= this.#folded.replace(INTERNAL_HYPHEN_GLOBAL, ' ');
    return this.#hyphenNormalized;
  }

  #isWordStart(at: number): boolean {
    if (at === 0) return true;
    if (!WORD_CHAR.test(prevChar(this.#folded, at))) return true;
    return this.#camelStarts.has(at);
  }

  #getWordSpans(): ReadonlyArray<readonly [number, number]> {
    if (this.#wordSpans !== undefined) return this.#wordSpans;
    const spans: Array<readonly [number, number]> = [];
    const camelList = this.#camelList;
    let camelIdx = 0;
    for (const match of this.#folded.matchAll(WORD_RUN)) {
      let cur = match.index;
      const end = cur + match[0].length;
      while (camelIdx < camelList.length) {
        const cut = camelList[camelIdx];
        if (cut === undefined || cut > cur) break;
        camelIdx++;
      }
      while (camelIdx < camelList.length) {
        const cut = camelList[camelIdx];
        if (cut === undefined || cut >= end) break;
        spans.push([cur, cut]);
        cur = cut;
        camelIdx++;
      }
      spans.push([cur, end]);
    }
    this.#wordSpans = spans;
    return spans;
  }

  #forEachMatch(token: string, visit: (at: number) => boolean | undefined): void {
    if (token.length === 0) return;
    const wordLed = WORD_CHAR.test(firstChar(token));
    const folded = this.#folded;

    if (!token.includes('-') || !INTERNAL_HYPHEN.test(token)) {
      for (let at = folded.indexOf(token); at !== -1; at = folded.indexOf(token, at + 1)) {
        if (!wordLed || this.#isWordStart(at)) {
          if (visit(at)) return;
        }
      }
      return;
    }

    if (!token.includes(' ') && !token.startsWith('-') && !token.endsWith('-')) {
      const haystack = this.#getHyphenNormalized();
      const needle = token.replace(INTERNAL_HYPHEN_GLOBAL, ' ');
      for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
        if (!wordLed || this.#isWordStart(at)) {
          if (visit(at)) return;
        }
      }
      return;
    }

    const internalPositions = internalHyphenPositions(token);
    const firstHyphen = internalPositions.values().next().value;
    if (firstHyphen === undefined) return;
    const prefix = token.slice(0, firstHyphen);
    const limit = folded.length - token.length;
    for (
      let at = folded.indexOf(prefix);
      at !== -1 && at <= limit;
      at = folded.indexOf(prefix, at + 1)
    ) {
      if (wordLed && !this.#isWordStart(at)) continue;
      if (matchesWithInternalHyphens(folded, at, token, internalPositions)) {
        if (visit(at)) return;
      }
    }
  }

  /**
   * True when `token`, already folded via {@link foldText}, starts a word
   * somewhere in the text, or, when it opens on a separator, occurs anywhere in
   * it.
   */
  matches(token: string): boolean {
    let found = false;
    this.#forEachMatch(token, () => {
      found = true;
      return true;
    });
    return found;
  }

  /**
   * Count of words in the text not overlapped by any valid match span of any
   * folded token in `tokens`. Words are maximal `[\p{L}\p{N}]+` runs in the
   * folded text split at camelCase boundaries (`RioMarkers` → 2, `R&D` → 2,
   * `well-being` → 2; punctuation is not a word).
   */
  uncoveredWordCount(tokens: readonly string[]): number {
    const spans = this.#getWordSpans();
    if (spans.length === 0) return 0;
    const covered = new Uint8Array(spans.length);
    let coveredCount = 0;

    for (const token of tokens) {
      if (token.length === 0) continue;
      let wIdx = 0;
      this.#forEachMatch(token, (at) => {
        const matchEnd = at + token.length;
        while (wIdx < spans.length) {
          const span = spans[wIdx];
          if (span === undefined || span[1] > at) break;
          wIdx++;
        }
        while (wIdx < spans.length) {
          const span = spans[wIdx];
          if (span === undefined || span[0] >= matchEnd) break;
          if (covered[wIdx] === 0) {
            covered[wIdx] = 1;
            coveredCount++;
          }
          wIdx++;
        }
        return coveredCount === spans.length ? true : undefined;
      });
      if (coveredCount === spans.length) return 0;
    }

    return spans.length - coveredCount;
  }
}
