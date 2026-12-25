/**
 * @fileoverview Tests for word-start token matching: where a word starts, and
 * that the scan stays linear in the text on its worst shapes.
 * @module tests/utils/word-start-text.test
 */

import { describe, expect, it } from 'vitest';
import { foldText } from '@/utils/fold-text.js';
import { tokenizeSearchQuery, WordStartText } from '@/utils/word-start-text.js';

describe('WordStartText', () => {
  it.each([
    ['the start of the text', 'TiVA 2025 edition', 'tiva'],
    ['a space', 'Trade in Value Added', 'value'],
    ['a hyphen', 'Child well-being', 'being'],
    ['a parenthesis', 'Trade in Value Added (TiVA)', 'tiva'],
    ['an apostrophe', "Côte d'Ivoire", 'ivoire'],
    ['an ampersand', 'R&D expenditure', 'd'],
    ['a lowercase-to-uppercase step', 'RioMarkers: Aid (ODA) activities', 'markers'],
    ['a digit-led word', 'Inventory 2025 edition', '2025'],
  ])('matches a token after %s', (_boundary, text, token) => {
    expect(new WordStartText(text).matches(token)).toBe(true);
  });

  it.each([
    ['a letter', 'Strictness of activation requirements', 'tiva'],
    ['a letter, in a description', 'emissions of greenhouse gases', 'house'],
    ['an accented letter', 'Côte', 'te'],
    ['a digit', 'G20 economies', '20'],
    ['a letter before a digit', 'HS2017 classification', '2017'],
    ['an uppercase letter', 'ICT access', 'ct'],
    ['a folded sharp s', 'Straße', 'sse'],
  ])('does not match a token after %s', (_boundary, text, token) => {
    expect(new WordStartText(text).matches(token)).toBe(false);
  });

  it.each([
    ['an ampersand on its own', 'R&D expenditure', '&'],
    ['a hyphen-led token', 'Non-OECD economies', '-oecd'],
    ['an apostrophe-led token', 'People’s Republic of China', "'s"],
  ])('matches %s wherever it occurs, since a separator opens no word', (_shape, text, token) => {
    expect(new WordStartText(text).matches(token)).toBe(true);
  });

  it('reads the token as a prefix and ignores the case of the text', () => {
    const text = new WordStartText('Analytical HOUSE Prices indicators');

    expect(text.matches('price')).toBe(true);
    expect(text.matches('house')).toBe(true);
  });

  it('keeps scanning past mid-word occurrences to a later word start', () => {
    expect(new WordStartText('activation, cultivated, then (TiVA)').matches('tiva')).toBe(true);
  });

  it('preserves camelCase word starts across length-changing folds', () => {
    // U+0130 decomposes under NFD + mark strip, and ß expands to ss; camelCase
    // offsets must stay aligned in the folded string rather than shifting.
    const izmir = new WordStartText('İzmir RioMarkers');
    expect(izmir.matches('izmir')).toBe(true);
    expect(izmir.matches('rio')).toBe(true);
    expect(izmir.matches('markers')).toBe(true);
    expect(izmir.matches('omarkers')).toBe(false);

    const strasse = new WordStartText('Straße RioMarkers');
    expect(strasse.matches('strasse')).toBe(true);
    expect(strasse.matches('rio')).toBe(true);
    expect(strasse.matches('markers')).toBe(true);
    expect(strasse.matches('omarkers')).toBe(false);
  });

  it('preserves camelCase word starts across both NFC and NFD combining marks', () => {
    expect(new WordStartText('áB').matches('b')).toBe(true);
    expect(new WordStartText('a\u0301B').matches('b')).toBe(true);
    expect(new WordStartText('a\u0301\u0300B').matches('b')).toBe(true);
    expect(new WordStartText('AB').matches('b')).toBe(false);
    expect(new WordStartText('a1B').matches('b')).toBe(false);
  });

  it.each([
    ['accents', 'Türkiye GDP', 'turkiye'],
    ['special Latin letters (ı ł ø đ ß)', 'Kırklareli Łódź Trøndelag Đakovo Außerfern', 'lodz'],
    ['curly apostrophe', 'Côte d’Ivoire', "d'ivoire"],
    ['en dash', 'COVID–19 impact', 'covid-19'],
    ['non-breaking hyphen (U+2011)', 'COVID\u201119 impact', 'covid-19'],
    ['minus sign (U+2212)', '2030\u22122060 outlook', '2030-2060'],
    ['non-breaking space (U+00A0)', 'Green budgeting\u00A0indexes', 'indexes'],
  ])('folds %s before matching', (_case, text, token) => {
    expect(new WordStartText(text).matches(token)).toBe(true);
  });

  it('matches an internal hyphen between word characters against either a hyphen or a space adjacently', () => {
    expect(new WordStartText('Analytical house prices indicators').matches('house-prices')).toBe(
      true,
    );
    expect(new WordStartText('House-prices index').matches('house-prices')).toBe(true);
    expect(new WordStartText('House–prices index').matches('house-prices')).toBe(true);
    expect(new WordStartText('COVID 19 indicators').matches('covid-19')).toBe(true);
    expect(new WordStartText('Year on year inflation').matches('year-on-year')).toBe(true);
    expect(new WordStartText('Year-on year inflation').matches('year-on-year')).toBe(true);

    // Does not split across intervening words, double spaces, or match mid-word.
    expect(new WordStartText('House and other prices').matches('house-prices')).toBe(false);
    expect(new WordStartText('House  prices').matches('house-prices')).toBe(false);
    expect(new WordStartText('Greenhouse prices').matches('house-prices')).toBe(false);
    expect(new WordStartText('Non member OECD economies').matches('non-oecd')).toBe(false);
  });

  it('keeps non-internal hyphens exact', () => {
    expect(new WordStartText('Non-OECD economies').matches('-oecd')).toBe(true);
    expect(new WordStartText('Non OECD economies').matches('-oecd')).toBe(false);
    expect(new WordStartText('Non-OECD economies').matches('non-')).toBe(true);
    expect(new WordStartText('Non OECD economies').matches('non-')).toBe(false);
    expect(new WordStartText('a b').matches('a--b')).toBe(false);
    expect(new WordStartText('a--b').matches('a--b')).toBe(true);
  });
});

describe('tokenizeSearchQuery', () => {
  it('strips leading and trailing straight and curly double quotes and folds tokens', () => {
    expect(tokenizeSearchQuery('"house prices"')).toEqual(['house', 'prices']);
    expect(tokenizeSearchQuery('“house prices”')).toEqual(['house', 'prices']);
    expect(tokenizeSearchQuery('""Turkiye"" covid–19')).toEqual(['turkiye', 'covid-19']);
    expect(tokenizeSearchQuery('house\u00A0prices')).toEqual(['house', 'prices']);
    expect(tokenizeSearchQuery('’s & -oecd')).toEqual(["'s", '&', '-oecd']);
    expect(tokenizeSearchQuery('a"b')).toEqual(['a"b']);
  });

  it('drops tokens left empty after quote stripping or folding', () => {
    expect(tokenizeSearchQuery('')).toEqual([]);
    expect(tokenizeSearchQuery('   \t\n  ')).toEqual([]);
    expect(tokenizeSearchQuery('""')).toEqual([]);
    expect(tokenizeSearchQuery('"""')).toEqual([]);
    expect(tokenizeSearchQuery('“”')).toEqual([]);
    expect(tokenizeSearchQuery('\u0301')).toEqual([]);
    expect(tokenizeSearchQuery('"\u0301"')).toEqual([]);
    expect(tokenizeSearchQuery('"" house "\u0301" prices')).toEqual(['house', 'prices']);
  });
});

describe('WordStartText uncoveredWordCount', () => {
  it('counts words in the name not overlapped by any token match span', () => {
    expect(
      new WordStartText('Monthly unemployment rates').uncoveredWordCount(['unemployment', 'rate']),
    ).toBe(1);
    expect(
      new WordStartText('Unemployment rates of tertiary-educated adults').uncoveredWordCount([
        'unemployment',
        'rate',
      ]),
    ).toBe(4);
  });

  it('splits camelCase runs into separate words across length-changing folds', () => {
    expect(new WordStartText('RioMarkers').uncoveredWordCount(['rio'])).toBe(1);
    expect(new WordStartText('RioMarkers').uncoveredWordCount(['rio', 'markers'])).toBe(0);
    expect(new WordStartText('Straße RioMarkers').uncoveredWordCount(['strasse', 'markers'])).toBe(
      1,
    );
  });

  it('treats punctuation as non-words and covers every word a multi-word token spans', () => {
    expect(new WordStartText('R&D').uncoveredWordCount(['r&d'])).toBe(0);
    expect(new WordStartText('R&D expenditure').uncoveredWordCount(['r&d'])).toBe(1);
    expect(new WordStartText('R&D').uncoveredWordCount(['&'])).toBe(2);
    expect(new WordStartText('Child well-being').uncoveredWordCount(['well-being'])).toBe(1);
    expect(
      new WordStartText('Analytical house prices indicators').uncoveredWordCount(['house-prices']),
    ).toBe(2);
    expect(new WordStartText('Non-OECD economies').uncoveredWordCount(['-oecd'])).toBe(2);
    expect(new WordStartText('---').uncoveredWordCount(['-'])).toBe(0);
  });

  it('covers repeated occurrences and does not double-subtract duplicate or overlapping tokens', () => {
    expect(new WordStartText('Tax on tax revenue').uncoveredWordCount(['tax'])).toBe(2);
    expect(
      new WordStartText('Monthly unemployment rates').uncoveredWordCount([
        'unemp',
        'unemployment',
        'unemp',
      ]),
    ).toBe(2);
  });
});

/**
 * CPU growth of `foldText` and `WordStartText` across a 64-fold span of text,
 * on worst-case shapes (combining-mark text, long lines ending in a break,
 * breaks throughout, repeated hyphenated tokens, overlapping prefixes). Thread
 * CPU time, least of several trials, with the 5k baseline re-timed beside each
 * size.
 */
describe('WordStartText and foldText timing', () => {
  const BASE_CHARS = 5_000;
  const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const TRIALS = 5;
  /** Characters scanned per measurement, so the 5k input is timed over a batch of calls. */
  const CHARS_PER_MEASUREMENT = 640_000;
  /** Per-call ceiling at any size, in microseconds of thread CPU time. */
  const CPU_CEILING_US = 100_000;

  function cpuPerCallUs(text: string, run: (input: string) => void): number {
    const calls = Math.max(1, Math.round(CHARS_PER_MEASUREMENT / text.length));
    const start = process.threadCpuUsage();
    for (let i = 0; i < calls; i++) run(text);
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / calls;
  }

  function assertLinearGrowth(build: (n: number) => string, run: (input: string) => void): void {
    const base = build(BASE_CHARS);
    for (const size of SIZES) {
      const sample = build(size);
      let leastGrowth = Number.POSITIVE_INFINITY;
      let leastCpu = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < TRIALS; trial++) {
        const baseline = cpuPerCallUs(base, run);
        const cpu = cpuPerCallUs(sample, run);
        leastGrowth = Math.min(leastGrowth, cpu / baseline);
        leastCpu = Math.min(leastCpu, cpu);
      }
      expect(leastGrowth, `growth at ${size} characters`).toBeLessThan(4 * (size / BASE_CHARS));
      expect(leastCpu, `CPU per call at ${size} characters`).toBeLessThan(CPU_CEILING_US);
    }
  }

  it.each([
    ['combining-mark runs', (n: number) => `a${'\u0301\u0300'.repeat(n / 2)}`],
    ['one long line ending in a newline', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['repeated hyphenated tokens', (n: number) => 'a-'.repeat(n / 2)],
  ])(
    'foldText stays linear on %s',
    (_shape, build) => {
      assertLinearGrowth(build, (input) => {
        expect(foldText(input).length).toBeGreaterThanOrEqual(0);
      });
    },
    0,
  );

  it.each([
    ['one long line ending in a break', (n: number) => `x${'y1 x'.repeat(n / 4)}\ny`, '1'],
    ['one long non-ASCII line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`, '2'],
    ['breaks throughout', (n: number) => 'xa  \r\n'.repeat(n / 6), 'a'],
    ['pure breaks throughout', (n: number) => '  \r\n'.repeat(n / 4), 'a'],
    ['combining-mark runs', (n: number) => `a${'\u0301\u0300'.repeat(n / 2)}`, 'b'],
    ['repeated hyphenated tokens', (n: number) => 'a-'.repeat(n / 2), 'a-b'],
    ['overlapping occurrences', (n: number) => `x${'a'.repeat(n)}`, 'aaaaaaaa'],
    ['an uppercase run at every occurrence', (n: number) => 'XA'.repeat(n / 2), 'a'],
    ['a long digit run', (n: number) => `x${'1'.repeat(n)}`, '1'],
    ['a prefix that never completes', (n: number) => 'activ '.repeat(n / 6), 'activa'],
  ])(
    'WordStartText stays linear on %s',
    (_shape, build, token) => {
      assertLinearGrowth(build, (input) => {
        expect(new WordStartText(input).matches(token)).toBe(false);
      });
    },
    0,
  );
});
