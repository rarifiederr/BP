/**
 * Upper bounds on everything in a document that can grow without bound (ADR 0002 "Document limits"). They are part of
 * what a valid document is, so they are not configurable. Every non-exact string or array `.max()` in the schema must
 * use this table. String lengths are what zod and JSON Schema count: Unicode code points.
 */
export const DOCUMENT_LIMITS = Object.freeze({
  /** Keys of `nodes`; also the longest list of node ids (`children`, `gaps`, `components`). */
  maxNodes: 500_000,
  /** Keys of `resources`. */
  maxResources: 10_000,
  maxPages: 1_000,
  /** Node, page, color asset, character-style asset, flow and symbol-state names. */
  maxNameLength: 4_096,
  /** A text node's `text`, and the `text` of symbol-state and repeat-grid cell overrides. */
  maxTextLength: 1_048_576,
  maxRuns: 100_000,
  /** Path `d`. About 68,000 cubic segments. */
  maxPathDataLength: 2_097_152,
  /** `fontFamily` and `fontStyle`. */
  maxFontLength: 256,
  maxMimeLength: 255,
  maxTriggerKeyLength: 64,
  maxUtteranceLength: 1_024,
  /** Gradient stops of one paint. */
  maxStops: 1_000,
  maxDash: 64,
  maxFills: 100,
  maxStrokes: 100,
  maxEffects: 100,
  /** Per node. */
  maxInteractions: 100,
  /** Per page or artboard. */
  maxGuides: 10_000,
  /** Per symbol master. */
  maxStates: 1_000,
  maxColorAssets: 10_000,
  maxCharacterStyleAssets: 10_000,
  maxFlows: 1_000,
  /** Provisional until #53: `pluginData` plugin ids and inner keys. */
  maxPluginKeyLength: 256,
  /** Provisional until #53. */
  maxPluginValueLength: 1_048_576,
});
export type DocumentLimit = keyof typeof DOCUMENT_LIMITS;

/** The argument of a schema's `.max()`: `abort` makes a failing length skip the checks after it (the regexes). */
export const atMost = (limit: DocumentLimit) => [DOCUMENT_LIMITS[limit], { abort: true }] as const;

/**
 * Ranges on number values (ADR 0002 "Numeric bounds"). Every number in the schema has a finite lower and upper bound
 * from this table (or 0, 1, 3 or `DOCUMENT_LIMITS.maxTextLength`), so no single value can make the renderer's math
 * overflow. Like {@link DOCUMENT_LIMITS} it is part of what a valid document is: frozen, and not configurable.
 */
export const NUMBER_LIMITS = Object.freeze({
  /** ±this for coordinates and offsets; 0..this for lengths. 10 km at 1 px = 1 mm. */
  maxCoordinate: 10_000_000,
  /** ±this for matrix entries `a`…`d` (scale, rotation, skew). */
  maxMatrixLinear: 10_000,
  /** ±this, in degrees: gradient `angle`, `transform3d.rotateX`/`rotateY`. */
  maxAngle: 360,
  /** 0..this: trigger `delay` and action `duration`. */
  maxSeconds: 3_600,
  /** 0..this: shadow `blur`, background and object blur `amount`. */
  maxBlur: 1_000,
  /** ±this, in percent: background blur `brightness`. */
  maxBrightness: 100,
  /** 0..this: stroke `miterLimit`. */
  maxMiterLimit: 100,
  /** Above 0..this: `fontSize`. */
  maxFontSize: 10_000,
  /** ±this, in 1/1000 em: `letterSpacing`. */
  maxLetterSpacing: 10_000,
  /** 1..this: layout grid `columns`. */
  maxGridColumns: 100,
  /** 1..this: repeat grid `columns` and `rows`. */
  maxGridCount: 1_000,
  /**
   * Most cells a repeat grid may have (`columns × rows`, checked by `grid_too_large`), and most cells a grid nested in
   * other grids' templates may draw (the product along its chain of grid ancestors, `nested_grid_too_large`).
   */
  maxGridCells: 10_000,
  /** 3..this: polygon `sides`. */
  maxPolygonSides: 100,
});
export type NumberLimit = keyof typeof NUMBER_LIMITS;

/** A closed (or, with `exclusiveMin`, half-open) range of numbers. */
export interface NumberRange {
  readonly min: number;
  readonly max: number;
  /** `min` itself is out of range. */
  readonly exclusiveMin?: boolean;
  /** Integers only (a fraction is zod's `invalid_type`, not out of range). */
  readonly int?: boolean;
}

/** `expected a number from <min> to <max>, got <value>`; "above <min>" for exclusive minimums. */
export function rangeMessage(range: NumberRange, got: string): string {
  return range.exclusiveMin === true
    ? `expected a number above ${range.min} and at most ${range.max}, got ${got}`
    : `expected a number from ${range.min} to ${range.max}, got ${got}`;
}

/** Whether `value` is in `range` (NaN never is). Integer-ness is not checked: that's the schema's `invalid_type`. */
export function inRange(value: number, range: NumberRange): boolean {
  return (range.exclusiveMin === true ? value > range.min : value >= range.min) && value <= range.max;
}

/** The smallest float64 above `x` (finite). */
function nextUp(x: number): number {
  if (x === 0) {
    return Number.MIN_VALUE;
  }
  const float = new Float64Array([x]);
  const bits = new BigInt64Array(float.buffer);
  bits[0] = (bits[0] as bigint) + (x > 0 ? 1n : -1n);
  return float[0] as number;
}

/**
 * The value in `range` closest to `value`, for commands that compute numbers (ADR 0002 "Numeric bounds").
 * The result always passes {@link inRange}:
 * - ±Infinity gives the bound on that side.
 * - NaN has no nearest value, so it is treated as 0 (then clamped like any other number).
 * - With `exclusiveMin`, a value at or below `min` gives the smallest value above it: the next float64, or with `int`
 *   the next integer. For a `min` of 0 that float is `Number.MIN_VALUE`, which is valid but invisible, so a command
 *   that wants a usable minimum (font size, say) applies its own first.
 * - With `int`, a fraction is rounded to the nearest integer (`Math.round`) inside the range.
 */
export function clampTo(range: NumberRange, value: number): number {
  const int = range.int === true;
  let min = int ? Math.ceil(range.min) : range.min;
  if (range.exclusiveMin === true) {
    min = int ? Math.floor(range.min) + 1 : nextUp(range.min);
  }
  const max = int ? Math.floor(range.max) : range.max;
  const n = Number.isNaN(value) ? 0 : value;
  return Math.min(max, Math.max(min, int ? Math.round(n) : n));
}

const C = NUMBER_LIMITS.maxCoordinate;
/** The named ranges of `primitives.ts`, shared by the schema and the limit walker (`check-limits.ts`). */
export const NUMBER_RANGES = Object.freeze({
  coordinate: { min: -C, max: C },
  length: { min: 0, max: C },
  positiveLength: { min: 0, max: C, exclusiveMin: true },
  matrixLinear: { min: -NUMBER_LIMITS.maxMatrixLinear, max: NUMBER_LIMITS.maxMatrixLinear },
  angle: { min: -NUMBER_LIMITS.maxAngle, max: NUMBER_LIMITS.maxAngle },
  seconds: { min: 0, max: NUMBER_LIMITS.maxSeconds },
  unit: { min: 0, max: 1 },
  squareGridSize: { min: 1, max: C },
  blur: { min: 0, max: NUMBER_LIMITS.maxBlur },
  brightness: { min: -NUMBER_LIMITS.maxBrightness, max: NUMBER_LIMITS.maxBrightness },
  miterLimit: { min: 0, max: NUMBER_LIMITS.maxMiterLimit },
  fontSize: { min: 0, max: NUMBER_LIMITS.maxFontSize, exclusiveMin: true },
  letterSpacing: { min: -NUMBER_LIMITS.maxLetterSpacing, max: NUMBER_LIMITS.maxLetterSpacing },
  gridColumns: { min: 1, max: NUMBER_LIMITS.maxGridColumns, int: true },
  gridCount: { min: 1, max: NUMBER_LIMITS.maxGridCount, int: true },
  polygonSides: { min: 3, max: NUMBER_LIMITS.maxPolygonSides, int: true },
  runLength: { min: 1, max: DOCUMENT_LIMITS.maxTextLength, int: true },
  byteLength: { min: 0, max: Number.MAX_SAFE_INTEGER, int: true },
} satisfies Record<string, NumberRange>);
export type NumberRangeName = keyof typeof NUMBER_RANGES;
