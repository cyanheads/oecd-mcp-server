/**
 * @fileoverview Module-level DataCanvas accessor — wired from createApp setup().
 * @module services/canvas-accessor/canvas-accessor
 */

import { z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';

/**
 * Canvas ID input schema that trims surrounding whitespace before validating
 * the 10-character identifier pattern, while preserving the advertised
 * `{ type: "string", pattern: "^[A-Za-z0-9_-]{10}$" }` JSON Schema.
 */
export const trimmedCanvasIdSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim() : v),
  CanvasIdSchema,
);

let _canvas: DataCanvas | undefined;

/** Set the canvas instance from the setup() callback. */
export const setCanvas = (c: DataCanvas | undefined): void => {
  _canvas = c;
};

/** Get the canvas instance. Returns undefined when CANVAS_PROVIDER_TYPE is not duckdb. */
export const getCanvas = (): DataCanvas | undefined => _canvas;
