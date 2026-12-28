/**
 * @fileoverview Shared CommonMark inline code-span helpers for SDMX keys, codes,
 * canvas IDs, table/column identifiers, notices, and error literals.
 * @module utils/code-span
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { SDMX_KEY_SAFE } from '@/services/oecd-data/oecd-data-service.js';

export { SDMX_KEY_SAFE };

/**
 * Leading sentence emitted by `applyCountLimit` (`count-limit.ts`). Anchored at
 * start-of-string so untrusted caller text later in a notice cannot forge an
 * unescaped code span.
 */
const COUNT_LIMIT_LEAD =
  /^`[a-z][a-z0-9_]*` \d+ is above the per-call maximum of \d+; served \d+\.(?: |$)/;

/**
 * Wrap a non-empty single-line string in a CommonMark code span delimited past
 * its longest internal backtick run, padding with a space when backticks touch
 * either edge or spaces touch both edges of a non-blank value. Returns `''` for `''`.
 */
export function wrapCodeSpan(value: string): string {
  if (value.length === 0) return '';
  let longest = 0;
  let current = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 96) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(longest + 1);
  const pad =
    value.startsWith('`') ||
    value.endsWith('`') ||
    (value.startsWith(' ') && value.endsWith(' ') && /[^ ]/.test(value))
      ? ' '
      : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

/**
 * Render an SDMX key, code, canvas ID, or table/column identifier as an inline
 * code span when non-empty and within `SDMX_KEY_SAFE`; otherwise escape it with
 * `escapeMarkdownInline` so untrusted text round-trips literally and `""` never
 * emits an empty backtick pair.
 */
export function codeSpan(value: string): string {
  if (value.length === 0 || !SDMX_KEY_SAFE.test(value)) {
    return escapeMarkdownInline(value);
  }
  return wrapCodeSpan(value);
}

/**
 * Render a Markdown table cell, table header, or empty-result column name: wrap
 * non-empty `SDMX_KEY_SAFE` values as an inline code span only when
 * `escapeMarkdownInline` would alter them (e.g. `_T`, `_Z`, `A__B`, `FOO_`,
 * `_col`), leaving plain codes, numbers, empty strings, and prose labels unquoted.
 */
export function formatTableCell(value: string): string {
  const escaped = escapeMarkdownInline(value);
  if (value.length > 0 && escaped !== value && SDMX_KEY_SAFE.test(value)) {
    return wrapCodeSpan(value);
  }
  return escaped;
}

/**
 * Filter candidate error literals to unique non-empty values that
 * `escapeMarkdownInline` would alter, so plain codes (`a`, `no`, `in`, `KOR`)
 * never backtick matching words in error prose or recovery hints.
 */
export function filteredLiterals(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    if (escapeMarkdownInline(value) !== value) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/**
 * Build the 4th (`options`) argument for `ctx.fail(...)`, combining an optional
 * `cause` with `filteredLiterals(values)` when non-empty.
 */
export function literalOptions(
  values: readonly (string | undefined)[],
  cause?: unknown,
): { cause?: unknown; literals?: string[] } | undefined {
  const literals = filteredLiterals(values);
  if (cause === undefined && literals.length === 0) return undefined;
  return {
    ...(cause !== undefined ? { cause } : {}),
    ...(literals.length > 0 ? { literals } : {}),
  };
}

/**
 * Render a raw notice string for `content[]` Markdown:
 * - Preserves a leading `count-limit.ts` clamp sentence's backticked parameter
 *   name (e.g. `` `limit` ``) as an inline code span instead of escaping it.
 * - Renders double-quoted `SDMX_KEY_SAFE` codes that Markdown escaping would
 *   alter (e.g. `"_t"`, `"_T"`, `"A__B"`, `"FOO_"`) as `` "`_T`" `` so callers
 *   can copy them without `\_` backslashes.
 * - Escapes everything else (including untrusted caller text such as
 *   `*rate* [x](y) #` or literal backticks) through `escapeMarkdownInline`.
 *
 * Linear time in `notice.length`: one forward pass over adjacent `"` pairs.
 */
export function renderNoticeMarkdown(notice: string): string {
  if (notice.length === 0) return '';
  const lead = COUNT_LIMIT_LEAD.exec(notice)?.[0] ?? '';
  const rest = lead.length > 0 ? notice.slice(lead.length) : notice;
  if (rest.length === 0) return lead;

  const parts: string[] = lead.length > 0 ? [lead] : [];
  let written = 0;
  let pos = 0;
  while (pos < rest.length) {
    const open = rest.indexOf('"', pos);
    if (open === -1) break;
    const close = rest.indexOf('"', open + 1);
    if (close === -1) break;
    const inner = rest.slice(open + 1, close);
    if (
      inner.length > 0 &&
      inner.includes('_') &&
      SDMX_KEY_SAFE.test(inner) &&
      escapeMarkdownInline(`"${inner}"`) !== `"${inner}"`
    ) {
      parts.push(escapeMarkdownInline(rest.slice(written, open + 1)));
      parts.push(wrapCodeSpan(inner));
      written = close;
      pos = close + 1;
    } else {
      pos = close;
    }
  }
  if (written < rest.length) {
    parts.push(escapeMarkdownInline(rest.slice(written)));
  }
  return parts.join('');
}

/**
 * Render a raw notice string as a CommonMark blockquote for `enrichmentTrailer.notice.render`,
 * preserving count-limit leads and quoted underscore codes via {@link renderNoticeMarkdown}.
 */
export function renderNoticeBlockquote(notice: string | undefined): string {
  return renderNoticeMarkdown(notice ?? '')
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}
