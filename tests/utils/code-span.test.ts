/**
 * @fileoverview Unit and linear-time timing tests for shared CommonMark code-span,
 * table-cell, error-literal, and notice-rendering helpers.
 * @module tests/utils/code-span.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import {
  codeSpan,
  filteredLiterals,
  formatTableCell,
  literalOptions,
  renderNoticeMarkdown,
  wrapCodeSpan,
} from '@/utils/code-span.js';

const md = new MarkdownIt({ html: true });

function renderPlain(source: string): string {
  return md
    .parse(source, {})
    .flatMap((token) => token.children ?? [token])
    .map((token) => {
      if (token.type === 'hardbreak' || token.type === 'softbreak') return '\n';
      return token.type === 'text' || token.type === 'code_inline' ? token.content : '';
    })
    .join('');
}

describe('code-span helpers (#91)', () => {
  it('wrapCodeSpan guards empty strings and handles backticks and edge spaces per CommonMark', () => {
    expect(wrapCodeSpan('')).toBe('');
    expect(wrapCodeSpan('_T')).toBe('`_T`');
    expect(wrapCodeSpan('a`b')).toBe('``a`b``');
    expect(wrapCodeSpan('`a`')).toBe('`` `a` ``');
    expect(wrapCodeSpan(' a ')).toBe('`  a  `');
    expect(wrapCodeSpan('   ')).toBe('`   `');
    for (const sample of ['_T', 'a`b', '`a`', '``a``', ' a ', '   ']) {
      expect(renderPlain(wrapCodeSpan(sample))).toBe(sample);
    }
  });

  it('codeSpan wraps non-empty SDMX_KEY_SAFE values and falls back to escapeMarkdownInline otherwise', () => {
    expect(codeSpan('')).toBe('');
    expect(codeSpan('...........')).toBe('`...........`');
    expect(codeSpan('..EXP_HEALTH.PT_B1GQ._T.._T.._T...')).toBe(
      '`..EXP_HEALTH.PT_B1GQ._T.._T.._T...`',
    );
    expect(codeSpan('kyGizjwz4_')).toBe('`kyGizjwz4_`');
    expect(codeSpan('a_-bcdefgh')).toBe('`a_-bcdefgh`');
    expect(codeSpan('a__bcdefgh')).toBe('`a__bcdefgh`');
    expect(codeSpan('_tbl')).toBe('`_tbl`');
    expect(codeSpan('A*B* [x](y)')).toBe('A\\*B\\* \\[x\\](y)');
    expect(renderPlain(codeSpan('A*B* [x](y)'))).toBe('A*B* [x](y)');
  });

  it('formatTableCell wraps only SDMX_KEY_SAFE values that escaping would alter', () => {
    expect(formatTableCell('_T')).toBe('`_T`');
    expect(formatTableCell('_Z')).toBe('`_Z`');
    expect(formatTableCell('A__B')).toBe('`A__B`');
    expect(formatTableCell('FOO_')).toBe('`FOO_`');
    expect(formatTableCell('_col')).toBe('`_col`');

    expect(formatTableCell('KOR')).toBe('KOR');
    expect(formatTableCell('Y_GE15')).toBe('Y_GE15');
    expect(formatTableCell('2026-11')).toBe('2026-11');
    expect(formatTableCell('4')).toBe('4');
    expect(formatTableCell('')).toBe('');
    expect(formatTableCell('—')).toBe('—');
    expect(formatTableCell('United States')).toBe('United States');
    expect(formatTableCell('A*B*')).toBe('A\\*B\\*');
  });

  it('filteredLiterals and literalOptions retain only unique values altered by escaping', () => {
    expect(
      filteredLiterals([
        undefined,
        '',
        'a',
        'no',
        'in',
        'KOR',
        'Y_GE15',
        'kyGizjwz4_',
        'a_-bcdefgh',
        'a__bcdefgh',
        '_tbl',
        '_t',
        '_T',
        '.._t..',
        '_T',
      ]),
    ).toEqual(['kyGizjwz4_', 'a_-bcdefgh', 'a__bcdefgh', '_tbl', '_t', '_T', '.._t..']);

    expect(literalOptions(['a', 'no', 'in'])).toBeUndefined();
    const cause = new Error('boom');
    expect(literalOptions(['a'], cause)).toEqual({ cause });
    expect(literalOptions(['_T', 'a'])).toEqual({ literals: ['_T'] });
    expect(literalOptions(['_T', 'a'], cause)).toEqual({ cause, literals: ['_T'] });
  });

  it('renderNoticeMarkdown preserves leading count-limit backticks and quoted edge-underscore codes while escaping untrusted text', () => {
    const combined =
      '`limit` 20000 is above the per-call maximum of 10000; served 10000. In the key, SEX "_t" matches "_T" only by case, and codes are case-sensitive.';
    const rendered = renderNoticeMarkdown(combined);
    expect(rendered).toBe(
      '`limit` 20000 is above the per-call maximum of 10000; served 10000. In the key, SEX "`_t`" matches "`_T`" only by case, and codes are case-sensitive.',
    );
    expect(renderPlain(rendered)).toBe(
      'limit 20000 is above the per-call maximum of 10000; served 10000. In the key, SEX "_t" matches "_T" only by case, and codes are case-sensitive.',
    );

    // Plain codes stay unbackticked; untrusted query text and non-leading backticks stay escaped.
    const untrusted =
      'No code in SEX with parent "_T" matches "*rate* [x](y) # `limit`". Omit parent for "q" or "Y_GE15".';
    const untrustedRendered = renderNoticeMarkdown(untrusted);
    expect(untrustedRendered).toContain('parent "`_T`"');
    expect(untrustedRendered).toContain('\\*rate\\* \\[x\\](y) # \\`limit\\`');
    expect(untrustedRendered).toContain('"q" or "Y_GE15"');
    expect(renderPlain(untrustedRendered)).toBe(untrusted);

    // Adjacent quotes and escaped quotes round-trip verbatim.
    for (const edge of [
      'No code in SEX matches ""_T"".',
      'No code in SEX matches "\\"_T"".',
      'No code in SEX matches "foo\n- bar".',
      '`last_n_observations` 200000 is above the per-call maximum of 100000; served 100000.',
    ]) {
      const out = renderNoticeMarkdown(edge);
      if (edge.startsWith('`last_n_observations`')) {
        expect(out).toBe(edge);
      } else {
        expect(renderPlain(out)).toBe(edge);
      }
    }
  });

  it('renderNoticeMarkdown scales linearly across 64x worst-case inputs', () => {
    const shapes: Array<(n: number) => string> = [
      (n) => `"${'a'.repeat(n)}`,
      (n) => `${'"'.repeat(Math.floor(n / 2))}_T${'"'.repeat(Math.floor(n / 2))}`,
      (n) =>
        '`limit` 1 is above the per-call maximum of 1; served '.repeat(
          Math.max(1, Math.floor(n / 52)),
        ),
      (n) => `"${'_T'.repeat(Math.floor(n / 2))}`,
      (n) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
      (n) => '  \r\n'.repeat(Math.floor(n / 4)),
    ];

    const measureCpuUs = (input: string, reps: number): number => {
      const start = process.threadCpuUsage();
      let len = 0;
      for (let i = 0; i < reps; i++) {
        len += renderNoticeMarkdown(input).length;
      }
      const delta = process.threadCpuUsage(start);
      expect(len).toBeGreaterThan(0);
      return delta.user + delta.system;
    };

    // Warm up JIT before timing.
    for (const make of shapes) renderNoticeMarkdown(make(1000));

    const smallN = 5_000;
    const largeN = 320_000; // 64x
    for (const make of shapes) {
      const smallInput = make(smallN);
      const largeInput = make(largeN);
      // Compare equal total work (64 reps of 5k vs 1 rep of 320k): linear scaling stays near ~1x.
      const smallTotalUs = measureCpuUs(smallInput, 64);
      const largeTotalUs = measureCpuUs(largeInput, 1);
      // Generous floor to avoid sub-millisecond timer noise while catching any quadratic blowup (64x+).
      const baselineUs = Math.max(smallTotalUs, 2_000);
      expect(largeTotalUs).toBeLessThan(baselineUs * 12);
    }
  }, 0);
});
