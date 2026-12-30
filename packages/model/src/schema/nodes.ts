import { z } from 'zod';
import { GridSettingsSchema, GuideSchema } from './grid';
import { EffectSchema, PaintSchema, ScaleModeSchema, StrokeSchema } from './paint';
import { atMost, NUMBER_LIMITS, rangeMessage, NUMBER_RANGES } from './limits';
import {
  BlendModeSchema,
  ColorSchema,
  describe,
  GroupBlendModeSchema,
  IdSchema,
  AngleSchema,
  CoordinateSchema,
  LengthSchema,
  MatrixSchema,
  NodeIdSchema,
  numberIn,
  PluginDataSchema,
  PositiveLengthSchema,
  ResourceIdSchema,
  SecondsSchema,
  UnitSchema,
} from './primitives';

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

export const ConstraintsSchema = z
  .strictObject({
    left: z.boolean(),
    right: z.boolean(),
    top: z.boolean(),
    bottom: z.boolean(),
    fixWidth: z.boolean(),
    fixHeight: z.boolean(),
  })
  .meta({ id: 'Constraints' });
export type Constraints = z.infer<typeof ConstraintsSchema>;

export const Transform3dSchema = z
  .strictObject({ rotateX: AngleSchema, rotateY: AngleSchema, z: CoordinateSchema })
  .meta({ id: 'Transform3d' });
export type Transform3d = z.infer<typeof Transform3dSchema>;

export const LayoutSchema = z
  .strictObject({
    padding: z
      .strictObject({
        enabled: z.boolean(),
        top: CoordinateSchema,
        right: CoordinateSchema,
        bottom: CoordinateSchema,
        left: CoordinateSchema,
      })
      .optional(),
    stack: z
      .strictObject({
        axis: z.enum(['horizontal', 'vertical']),
        spacing: CoordinateSchema,
        /** Per-gap override, length = children − 1. */
        gaps: z
          .array(CoordinateSchema)
          .max(...atMost('maxNodes'))
          .optional(),
      })
      .optional(),
  })
  .meta({ id: 'Layout' });
export type Layout = z.infer<typeof LayoutSchema>;

export const ANIMATIONS = [
  'none',
  'dissolve',
  'slideLeft',
  'slideRight',
  'slideUp',
  'slideDown',
  'pushLeft',
  'pushRight',
  'pushUp',
  'pushDown',
] as const;
export const EASINGS = ['linear', 'easeIn', 'easeOut', 'easeInOut', 'snap', 'bounce', 'wind'] as const;

export const InteractionSchema = z
  .strictObject({
    id: IdSchema,
    /** Each type has exactly its own parameter, which is required; `tap`, `drag` and `hover` have none. */
    trigger: z.discriminatedUnion('type', [
      z.strictObject({ type: z.enum(['tap', 'drag', 'hover']) }),
      z.strictObject({ type: z.literal('time'), delay: SecondsSchema }),
      z.strictObject({
        type: z.literal('keypress'),
        key: z.string().max(...atMost('maxTriggerKeyLength')),
      }),
      z.strictObject({
        type: z.literal('voice'),
        utterance: z.string().max(...atMost('maxUtteranceLength')),
      }),
    ]),
    action: z.discriminatedUnion('type', [
      z.strictObject({
        type: z.enum(['transition', 'autoAnimate', 'overlay']),
        destinationId: NodeIdSchema,
        animation: z.enum(ANIMATIONS),
        easing: z.enum(EASINGS),
        /** Seconds. */
        duration: SecondsSchema,
      }),
      z.strictObject({ type: z.literal('previous') }),
      z.strictObject({ type: z.literal('scrollTo'), destinationId: NodeIdSchema }),
    ]),
  })
  .meta({ id: 'Interaction' });
export type Interaction = z.infer<typeof InteractionSchema>;

// ---------------------------------------------------------------------------
// Shared prop groups
// ---------------------------------------------------------------------------

const baseShape = {
  id: NodeIdSchema,
  name: z.string().max(...atMost('maxNameLength')),
  visible: z.boolean(),
  locked: z.boolean(),
  /** Maps the node's local space to its parent's (the page for roots). */
  transform: MatrixSchema,
  transform3d: Transform3dSchema.optional(),
  opacity: UnitSchema,
  blendMode: BlendModeSchema,
  effects: z.array(EffectSchema).max(...atMost('maxEffects')),
  /** Absent = auto. */
  constraints: ConstraintsSchema.optional(),
  /** "Mark for Export". */
  exportMark: z.boolean().optional(),
  interactions: z
    .array(InteractionSchema)
    .max(...atMost('maxInteractions'))
    .optional(),
  pluginData: PluginDataSchema.optional(),
  /** Only on nodes inside a symbolInstance: the master node this copy mirrors (ADR 0002, slice 2a). */
  sourceId: NodeIdSchema.optional(),
};

const styledShape = {
  fills: z.array(PaintSchema).max(...atMost('maxFills')),
  strokes: z.array(StrokeSchema).max(...atMost('maxStrokes')),
};

const containerShape = {
  children: z.array(NodeIdSchema).max(...atMost('maxNodes')),
  layout: LayoutSchema.optional(),
};

const sizeShape = { width: LengthSchema, height: LengthSchema };

/** [top-left, top-right, bottom-right, bottom-left]. */
export const CornerRadiusSchema = z.tuple([LengthSchema, LengthSchema, LengthSchema, LengthSchema]).meta({
  id: 'CornerRadius',
});

// ---------------------------------------------------------------------------
// Node types (slice 1)
// ---------------------------------------------------------------------------

export const ArtboardSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    ...containerShape,
    ...sizeShape,
    type: z.literal('artboard'),
    clipContent: z.boolean(),
    /** Preview scroll viewport; scrolls when smaller than `height` (checked: `viewport_height_out_of_range`). */
    viewportHeight: PositiveLengthSchema.optional(),
    grid: GridSettingsSchema.optional(),
    /** In the artboard's local coordinates. */
    guides: z
      .array(GuideSchema)
      .max(...atMost('maxGuides'))
      .optional(),
  })
  .meta({ id: 'Artboard' });

export const GroupSchema = z
  .strictObject({
    ...baseShape,
    ...containerShape,
    type: z.literal('group'),
    blendMode: GroupBlendModeSchema,
    /** A child used as the clip shape ("Mask with Shape"). */
    maskId: NodeIdSchema.optional(),
  })
  .meta({ id: 'Group' });

export const RectangleSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    ...sizeShape,
    type: z.literal('rectangle'),
    cornerRadius: CornerRadiusSchema,
  })
  .meta({ id: 'Rectangle' });

export const EllipseSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    ...sizeShape,
    type: z.literal('ellipse'),
  })
  .meta({ id: 'Ellipse' });

export const PolygonSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    ...sizeShape,
    type: z.literal('polygon'),
    sides: numberIn(NUMBER_RANGES.polygonSides),
    cornerRadius: LengthSchema,
    /** 0..1; 1 = plain polygon. */
    starRatio: UnitSchema,
  })
  .meta({ id: 'Polygon' });

export const LineSchema = z
  .strictObject({
    ...baseShape,
    strokes: styledShape.strokes,
    type: z.literal('line'),
    x1: CoordinateSchema,
    y1: CoordinateSchema,
    x2: CoordinateSchema,
    y2: CoordinateSchema,
  })
  .meta({ id: 'Line' });

const NUM = '-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?';
const SEGMENT = `(?:M ${NUM} ${NUM}|L ${NUM} ${NUM}|C ${NUM}(?: ${NUM}){5}|Q ${NUM}(?: ${NUM}){3}|Z)`;
/**
 * Absolute `M L C Q Z` commands only, single spaces, starting with M (or empty). This is the format's definition (it is
 * the JSON Schema `pattern`); {@link isPathData} is what validates, because no engine can be trusted to run it on long
 * data: V8 throws a `RangeError` around 10M characters, and JavaScriptCore silently fails to match from about 260k.
 */
export const PATH_DATA_PATTERN = new RegExp(`^(?:M ${NUM} ${NUM}(?: ${SEGMENT})*)?$`);

const PATH_HEAD = new RegExp(`M ${NUM} ${NUM}`, 'y');
const PATH_NEXT = new RegExp(` ${SEGMENT}`, 'y');

/**
 * {@link PATH_DATA_PATTERN}, matched one segment at a time, so the engine's backtracking memory doesn't grow with the
 * length. Taking each segment greedily is exact: whatever follows a shorter number can't start the next segment.
 */
export function isPathData(d: string): boolean {
  if (d === '') {
    return true;
  }
  PATH_HEAD.lastIndex = 0;
  if (!PATH_HEAD.test(d)) {
    return false;
  }
  for (let at = PATH_HEAD.lastIndex; at < d.length; at = PATH_NEXT.lastIndex) {
    PATH_NEXT.lastIndex = at;
    if (!PATH_NEXT.test(d)) {
      return false;
    }
  }
  return true;
}

const PATH_NUMBER = /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g;

/**
 * The first number of path data `d` outside ±`maxCoordinate` (as written, cut to 40 characters), or null. `d` is
 * assumed to pass {@link isPathData}: then the only digits are in numbers. `1e400` is caught too (it parses as
 * `Infinity`).
 */
export function pathDataOutOfRange(d: string): string | null {
  PATH_NUMBER.lastIndex = 0;
  for (let m = PATH_NUMBER.exec(d); m !== null; m = PATH_NUMBER.exec(d)) {
    const token = m[0];
    if (!(Math.abs(Number(token)) <= NUMBER_LIMITS.maxCoordinate)) {
      return token.length > 40 ? `${token.slice(0, 40)}…` : token;
    }
  }
  return null;
}

/** The message for a path number {@link pathDataOutOfRange} found. */
export const pathNumberMessage = (token: string): string => rangeMessage(NUMBER_RANGES.coordinate, token);

export const PathSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    type: z.literal('path'),
    d: z
      .string()
      .max(...atMost('maxPathDataLength'))
      .check((ctx) => {
        if (!isPathData(ctx.value)) {
          ctx.issues.push({
            code: 'invalid_format',
            format: 'regex',
            pattern: String(PATH_DATA_PATTERN),
            input: ctx.value,
            message: `expected path data with absolute M/L/C/Q/Z commands, got ${describe(ctx.value)}`,
          });
          return;
        }
        const token = pathDataOutOfRange(ctx.value);
        if (token !== null) {
          ctx.issues.push({
            code: 'too_big',
            origin: 'number',
            maximum: NUMBER_LIMITS.maxCoordinate,
            input: ctx.value,
            message: pathNumberMessage(token),
          });
        }
      })
      .meta({
        pattern: PATH_DATA_PATTERN.source,
        description: `Every number is from -${NUMBER_LIMITS.maxCoordinate} to ${NUMBER_LIMITS.maxCoordinate}.`,
      }),
    fillRule: z.enum(['nonzero', 'evenodd']),
  })
  .meta({ id: 'Path' });

export const CharacterStyleSchema = z
  .strictObject({
    fontFamily: z.string().max(...atMost('maxFontLength')),
    fontStyle: z.string().max(...atMost('maxFontLength')),
    fontSize: numberIn(NUMBER_RANGES.fontSize),
    color: ColorSchema,
    /** 1/1000 em. */
    letterSpacing: numberIn(NUMBER_RANGES.letterSpacing),
    /** px; absent = auto. */
    lineHeight: LengthSchema.optional(),
    underline: z.boolean(),
    strikethrough: z.boolean(),
    textTransform: z.enum(['none', 'uppercase', 'lowercase', 'titlecase']),
    baseline: z.enum(['normal', 'superscript', 'subscript']),
  })
  .meta({ id: 'CharacterStyle' });
export type CharacterStyle = z.infer<typeof CharacterStyleSchema>;

/** A styled span of text; `length` counts UTF-16 code units. Run lengths sum to `text.length`. */
export const TextRunSchema = z
  .strictObject({ length: numberIn(NUMBER_RANGES.runLength), style: CharacterStyleSchema })
  .meta({
    id: 'TextRun',
  });
export type TextRun = z.infer<typeof TextRunSchema>;

export const TextFrameSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('point') }),
    z.strictObject({ type: z.literal('area'), width: LengthSchema, height: LengthSchema }),
    z.strictObject({ type: z.literal('autoHeight'), width: LengthSchema }),
  ])
  .meta({ id: 'TextFrame' });
export type TextFrame = z.infer<typeof TextFrameSchema>;

export const TextSchema = z
  .strictObject({
    ...baseShape,
    strokes: styledShape.strokes,
    type: z.literal('text'),
    text: z.string().max(...atMost('maxTextLength')),
    runs: z.array(TextRunSchema).max(...atMost('maxRuns')),
    frame: TextFrameSchema,
    align: z.enum(['left', 'center', 'right']),
    paragraphSpacing: LengthSchema,
  })
  .meta({ id: 'Text' });

export const CropSchema = z
  .strictObject({
    x: CoordinateSchema,
    y: CoordinateSchema,
    width: LengthSchema,
    height: LengthSchema,
  })
  .meta({ id: 'Crop' });

export const ImageSchema = z
  .strictObject({
    ...baseShape,
    strokes: styledShape.strokes,
    ...sizeShape,
    type: z.literal('image'),
    resourceId: ResourceIdSchema,
    scaleMode: ScaleModeSchema,
    crop: CropSchema.optional(),
  })
  .meta({ id: 'Image' });

// ---------------------------------------------------------------------------
// Node types (slice 2a)
// ---------------------------------------------------------------------------

/** Props a master state, an instance or a repeat-grid cell may override. */
export const OVERRIDABLE_PROPS = [
  'visible',
  'opacity',
  'transform',
  'fills',
  'strokes',
  'effects',
  'width',
  'height',
  'text',
  'resourceId',
] as const;
export type OverridableProp = (typeof OVERRIDABLE_PROPS)[number];

/** Values a symbol state sets on one node of its master. */
export const NodeOverrideSchema = z
  .strictObject({
    visible: z.boolean().optional(),
    opacity: UnitSchema.optional(),
    transform: MatrixSchema.optional(),
    fills: z
      .array(PaintSchema)
      .max(...atMost('maxFills'))
      .optional(),
    strokes: z
      .array(StrokeSchema)
      .max(...atMost('maxStrokes'))
      .optional(),
    effects: z
      .array(EffectSchema)
      .max(...atMost('maxEffects'))
      .optional(),
    width: LengthSchema.optional(),
    height: LengthSchema.optional(),
    text: z
      .string()
      .max(...atMost('maxTextLength'))
      .optional(),
    resourceId: ResourceIdSchema.optional(),
  })
  .meta({ id: 'NodeOverride' });
export type NodeOverride = z.infer<typeof NodeOverrideSchema>;

const overriddenShape = Object.fromEntries(OVERRIDABLE_PROPS.map((k) => [k, z.literal(true).optional()])) as {
  [K in OverridableProp]: z.ZodOptional<z.ZodLiteral<true>>;
};
/** Which props of an instance copy are pinned (differ from the source), so master edits keep them. */
export const OverriddenPropsSchema = z.strictObject(overriddenShape).meta({ id: 'OverriddenProps' });
export type OverriddenProps = z.infer<typeof OverriddenPropsSchema>;

/** Per-cell data of a repeat grid (data drop): text and images only. */
export const CellOverrideSchema = z
  .strictObject({
    text: z
      .string()
      .max(...atMost('maxTextLength'))
      .optional(),
    resourceId: ResourceIdSchema.optional(),
  })
  .meta({ id: 'CellOverride' });
export type CellOverride = z.infer<typeof CellOverrideSchema>;

/** "col,row", zero-based. */
export const CELL_KEY_PATTERN = /^(0|[1-9][0-9]{0,3}),(0|[1-9][0-9]{0,3})$/;
const CellKeySchema = z.string().regex(CELL_KEY_PATTERN, {
  error: (iss) => `expected a "col,row" cell key, got ${describe(iss.input)}`,
});

export const SymbolStateSchema = z
  .strictObject({
    id: IdSchema,
    name: z.string().max(...atMost('maxNameLength')),
    overrides: z.record(NodeIdSchema, NodeOverrideSchema),
  })
  .meta({ id: 'SymbolState' });
export type SymbolState = z.infer<typeof SymbolStateSchema>;

export const ViewportSchema = z
  .strictObject({ x: CoordinateSchema, y: CoordinateSchema, width: LengthSchema, height: LengthSchema })
  .meta({ id: 'Viewport' });
export type Viewport = z.infer<typeof ViewportSchema>;

const gridCountSchema = numberIn(NUMBER_RANGES.gridCount);

export const BooleanGroupSchema = z
  .strictObject({
    ...baseShape,
    ...styledShape,
    type: z.literal('booleanGroup'),
    /** Operands in z-order; the first is the base for `subtract`. */
    children: z
      .array(NodeIdSchema)
      .min(1)
      .max(...atMost('maxNodes')),
    op: z.enum(['union', 'subtract', 'intersect', 'exclude']),
  })
  .meta({ id: 'BooleanGroup' });

export const RepeatGridSchema = z
  .strictObject({
    ...baseShape,
    ...sizeShape,
    type: z.literal('repeatGrid'),
    blendMode: GroupBlendModeSchema,
    /** The template cell is the grid's only child. */
    children: z.array(NodeIdSchema).length(1),
    columns: gridCountSchema,
    rows: gridCountSchema,
    colGap: LengthSchema,
    rowGap: LengthSchema,
    overrides: z.record(CellKeySchema, z.record(NodeIdSchema, CellOverrideSchema)),
  })
  .meta({ id: 'RepeatGrid' });

export const SymbolMasterSchema = z
  .strictObject({
    ...baseShape,
    ...containerShape,
    type: z.literal('symbolMaster'),
    blendMode: GroupBlendModeSchema,
    states: z
      .array(SymbolStateSchema)
      .min(1)
      .max(...atMost('maxStates')),
    defaultStateId: IdSchema,
  })
  .meta({ id: 'SymbolMaster' });

export const SymbolInstanceSchema = z
  .strictObject({
    ...baseShape,
    ...containerShape,
    type: z.literal('symbolInstance'),
    blendMode: GroupBlendModeSchema,
    masterId: NodeIdSchema,
    stateId: IdSchema,
    overridden: z.record(NodeIdSchema, OverriddenPropsSchema),
  })
  .meta({ id: 'SymbolInstance' });

export const ScrollGroupSchema = z
  .strictObject({
    ...baseShape,
    ...containerShape,
    type: z.literal('scrollGroup'),
    blendMode: GroupBlendModeSchema,
    axis: z.enum(['vertical', 'horizontal', 'both']),
    /** Children are clipped to this rectangle (local coordinates). */
    viewport: ViewportSchema,
  })
  .meta({ id: 'ScrollGroup' });

const mediaShape = {
  ...baseShape,
  strokes: styledShape.strokes,
  ...sizeShape,
  resourceId: ResourceIdSchema,
  autoplay: z.boolean(),
  loop: z.boolean(),
};

export const VideoSchema = z.strictObject({ ...mediaShape, type: z.literal('video') }).meta({ id: 'Video' });

export const LottieSchema = z.strictObject({ ...mediaShape, type: z.literal('lottie') }).meta({ id: 'Lottie' });

export const NodeSchema = z
  .discriminatedUnion('type', [
    ArtboardSchema,
    GroupSchema,
    RectangleSchema,
    EllipseSchema,
    PolygonSchema,
    LineSchema,
    PathSchema,
    TextSchema,
    ImageSchema,
    BooleanGroupSchema,
    RepeatGridSchema,
    SymbolMasterSchema,
    SymbolInstanceSchema,
    ScrollGroupSchema,
    VideoSchema,
    LottieSchema,
  ])
  .meta({ id: 'Node' });

export type Node = z.infer<typeof NodeSchema>;
export type NodeType = Node['type'];
export type NodeOf<T extends NodeType> = Extract<Node, { type: T }>;
export type ArtboardNode = NodeOf<'artboard'>;
export type GroupNode = NodeOf<'group'>;
export type RectangleNode = NodeOf<'rectangle'>;
export type EllipseNode = NodeOf<'ellipse'>;
export type PolygonNode = NodeOf<'polygon'>;
export type LineNode = NodeOf<'line'>;
export type PathNode = NodeOf<'path'>;
export type TextNode = NodeOf<'text'>;
export type ImageNode = NodeOf<'image'>;
export type BooleanGroupNode = NodeOf<'booleanGroup'>;
export type RepeatGridNode = NodeOf<'repeatGrid'>;
export type SymbolMasterNode = NodeOf<'symbolMaster'>;
export type SymbolInstanceNode = NodeOf<'symbolInstance'>;
export type ScrollGroupNode = NodeOf<'scrollGroup'>;
export type VideoNode = NodeOf<'video'>;
export type LottieNode = NodeOf<'lottie'>;

/** Every node type, in schema order. */
export const NODE_TYPES = NodeSchema.options.map((o) => o.shape.type.value) as NodeType[];

/** The keys each node type may have, derived from the schema (used by `override_not_applicable`). */
export const NODE_KEYS = Object.fromEntries(
  NodeSchema.options.map((o) => [o.shape.type.value, new Set(Object.keys(o.shape))]),
) as unknown as Record<NodeType, ReadonlySet<string>>;

/** Node types that own `children`. */
export const CONTAINER_TYPES: ReadonlySet<NodeType> = new Set<NodeType>([
  'artboard',
  'group',
  'booleanGroup',
  'repeatGrid',
  'symbolMaster',
  'symbolInstance',
  'scrollGroup',
]);
export type ContainerNode = Extract<Node, { children: string[] }>;

export function isContainer(node: Node): node is ContainerNode {
  return CONTAINER_TYPES.has(node.type);
}
