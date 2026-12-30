import { z } from 'zod';
import { atMost, rangeMessage, NUMBER_RANGES, type NumberRange, type NumberRangeName } from './limits';

/** Version of the document schema. Bumped with a migration whenever the schema changes (ADR 0002 §5). */
export const SCHEMA_VERSION = 1;
export type SchemaVersion = typeof SCHEMA_VERSION;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Ids no document may use (#243): Immer refuses them as patch path segments, so an edit inside such a node couldn't be
 * undone. Matched whole and case-sensitively.
 */
export const RESERVED_IDS = Object.freeze(['__proto__', 'constructor', 'prototype'] as const);
/** Matches any string that is not one of {@link RESERVED_IDS}. */
export const RESERVED_ID_PATTERN = /^(?!(?:__proto__|constructor|prototype)$)/;

/** Opaque id shared by nodes, pages, interactions and documents. Nothing parses ids. */
export const IdSchema = z
  .string()
  .regex(ID_PATTERN, { error: (iss) => `expected an id matching [A-Za-z0-9_-]{1,64}, got ${describe(iss.input)}` })
  .regex(RESERVED_ID_PATTERN, { error: (iss) => `the id ${describe(iss.input)} is reserved` })
  .meta({ id: 'Id' });
export type Id = z.infer<typeof IdSchema>;
export const NodeIdSchema = IdSchema;
export type NodeId = Id;

/** Resource ids are the lowercase hex SHA-256 of the bytes (dedup). */
export const ResourceIdSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, {
    error: (iss) => `expected a resource id (64 lowercase hex chars), got ${describe(iss.input)}`,
  })
  .meta({ id: 'ResourceId' });
export type ResourceId = z.infer<typeof ResourceIdSchema>;

/** '#rrggbbaa', lowercase, so documents are canonical and diffable. */
export const ColorSchema = z
  .string()
  .regex(/^#[0-9a-f]{8}$/, { error: (iss) => `expected '#rrggbbaa' color, got ${describe(iss.input)}` })
  .meta({ id: 'Color' });
export type Color = z.infer<typeof ColorSchema>;

/**
 * A number schema for `range` (zod 4 also rejects NaN and ±Infinity). Every number in the schema is built here, so a
 * value out of range always gets the same message (and becomes `out_of_range` in `validateDocument`).
 */
export function numberIn(range: NumberRange): z.ZodNumber {
  const error = (iss: { input?: unknown }) => rangeMessage(range, describe(iss.input));
  // `z.int()` also checks the safe-integer range; it aborts, so a huge value gets one issue, with this message. A
  // fraction keeps zod's own `invalid_type` message.
  const base =
    range.int === true
      ? z.int({ abort: true, error: (iss) => (iss.code === 'invalid_type' ? undefined : error(iss)) })
      : z.number();
  const low = range.exclusiveMin === true ? base.gt(range.min, { error }) : base.min(range.min, { error });
  return low.max(range.max, { error });
}
const named = (name: NumberRangeName) => numberIn(NUMBER_RANGES[name]);

/** ±`maxCoordinate`: positions, offsets, matrix `e`/`f`, gradient points, padding, spacing. */
export const CoordinateSchema = named('coordinate');
/** 0..`maxCoordinate`: widths, heights, radii, gaps, stroke widths, dash entries, line heights. */
export const LengthSchema = named('length');
/** Above 0..`maxCoordinate`. */
export const PositiveLengthSchema = named('positiveLength');
/** ±`maxMatrixLinear`: matrix `a`…`d`. */
export const MatrixLinearSchema = named('matrixLinear');
/** ±`maxAngle` degrees. */
export const AngleSchema = named('angle');
/** 0..`maxSeconds`. */
export const SecondsSchema = named('seconds');
/** 0..1: opacity, gradient stop offsets. */
export const UnitSchema = named('unit');

/** Affine matrix [a, b, c, d, e, f]: x' = a·x + c·y + e, y' = b·x + d·y + f. */
export const MatrixSchema = z
  .tuple([
    MatrixLinearSchema,
    MatrixLinearSchema,
    MatrixLinearSchema,
    MatrixLinearSchema,
    CoordinateSchema,
    CoordinateSchema,
  ])
  .meta({
    id: 'Matrix',
  });
export type Matrix = z.infer<typeof MatrixSchema>;

export const PointSchema = z.tuple([CoordinateSchema, CoordinateSchema]).meta({ id: 'Point' });
export type Point = z.infer<typeof PointSchema>;

const BLEND_MODES = [
  'normal',
  'darken',
  'multiply',
  'colorBurn',
  'lighten',
  'screen',
  'colorDodge',
  'overlay',
  'softLight',
  'hardLight',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
] as const;
/** Blend modes valid on every node. */
export const BlendModeSchema = z.enum(BLEND_MODES).meta({ id: 'BlendMode' });
export type BlendMode = z.infer<typeof BlendModeSchema>;
/** Groups additionally allow 'passThrough'. */
export const GroupBlendModeSchema = z.enum([...BLEND_MODES, 'passThrough']).meta({ id: 'GroupBlendMode' });
export type GroupBlendMode = z.infer<typeof GroupBlendModeSchema>;

/** Plugin-owned data, keyed by plugin id (reserved for #53). */
const PluginKeySchema = z.string().max(...atMost('maxPluginKeyLength'));
export const PluginDataSchema = z
  .record(PluginKeySchema, z.record(PluginKeySchema, z.string().max(...atMost('maxPluginValueLength'))))
  .meta({ id: 'PluginData' });
export type PluginData = z.infer<typeof PluginDataSchema>;

/** Short, readable rendering of an unexpected input for error messages. */
export function describe(input: unknown): string {
  if (input === undefined) {
    return 'nothing';
  }
  if (typeof input === 'string') {
    // JSON.stringify escapes C0 controls; also escape DEL, C1 and the line/paragraph separators.
    return JSON.stringify(input.length > 40 ? `${input.slice(0, 40)}…` : input).replace(
      /[\u007f-\u009f\u2028\u2029]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    );
  }
  if (typeof input === 'number' || typeof input === 'boolean' || input === null) {
    return String(input);
  }
  return Array.isArray(input) ? 'an array' : `a ${typeof input}`;
}
