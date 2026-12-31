import fc from 'fast-check';
import { withNullPrototypes } from '../safe-keys';
import { cloneJson, materializeInstance } from '../symbols';
import { sequentialIds } from '../ids';
import {
  ANIMATIONS,
  CONTAINER_TYPES,
  EASINGS,
  NUMBER_LIMITS,
  NUMBER_RANGES,
  NODE_KEYS,
  NODE_TYPES,
  OVERRIDABLE_PROPS,
  RESOURCE_KINDS,
  SCHEMA_VERSION,
  type Assets,
  type BpDocument,
  type Flow,
  type GridSettings,
  type Guide,
  type CellOverride,
  type NodeOverride,
  type OverridableProp,
  type ResourceKind,
  type CharacterStyle,
  type Color,
  type Effect,
  type GradientStop,
  type Interaction,
  type Layout,
  type Matrix,
  type NumberRange,
  type Node,
  type NodeType,
  type Page,
  type Paint,
  type PluginData,
  type Resource,
  type Stroke,
  type TextRun,
} from '../schema';

// Records and dictionaries are plain objects (fast-check can otherwise emit null-prototype ones).
type Model<T> = { [K in keyof T]: fc.Arbitrary<T[K]> };
/** Record with only `requiredKeys` always present; other keys are either set or absent (never `undefined`). */
const record = <T, K extends keyof T>(model: Model<T>, requiredKeys: K[]) =>
  fc.record(model, { requiredKeys, noNullPrototype: true }) as unknown as fc.Arbitrary<
    Pick<T, K> & Partial<Omit<T, K>>
  >;
const all = <T>(model: Model<T>): fc.Arbitrary<T> => fc.record(model, { noNullPrototype: true }) as fc.Arbitrary<T>;

const noNegZero = (n: number) => (Object.is(n, -0) ? 0 : n);

/** Any number in `range` (ADR 0002 "Numeric bounds"), bounds included unless excluded; `-0` mapped to `0`. */
export const arbInRange = (range: NumberRange): fc.Arbitrary<number> =>
  range.int === true
    ? fc.integer({ min: range.exclusiveMin === true ? range.min + 1 : range.min, max: range.max })
    : fc
        .double({ min: range.min, max: range.max, minExcluded: range.exclusiveMin === true, noNaN: true })
        .map(noNegZero);
/** ±`maxCoordinate`. */
export const arbCoordinate = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.coordinate);
/** 0..`maxCoordinate`. */
export const arbLength = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.length);
/** ±`maxMatrixLinear`. */
export const arbMatrixLinear = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.matrixLinear);
export const arbAngle = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.angle);
export const arbSeconds = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.seconds);
export const arbUnit = (): fc.Arbitrary<number> => arbInRange(NUMBER_RANGES.unit);

/** Arbitrary UTF-16 strings, including lone surrogates. */
const arbText = (maxLength = 12) => fc.string({ unit: 'binary', maxLength });

export const arbColor = (): fc.Arbitrary<Color> =>
  fc
    .uint8Array({ minLength: 4, maxLength: 4 })
    .map((bytes) => '#' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''));

const arbResourceId = () =>
  fc
    .uint8Array({ minLength: 32, maxLength: 32 })
    .map((b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));

const arbMatrix = (): fc.Arbitrary<Matrix> =>
  fc.tuple(
    arbMatrixLinear(),
    arbMatrixLinear(),
    arbMatrixLinear(),
    arbMatrixLinear(),
    arbCoordinate(),
    arbCoordinate(),
  );
const arbPoint = () => fc.tuple(arbCoordinate(), arbCoordinate());

const arbPluginData = (): fc.Arbitrary<PluginData> =>
  fc.dictionary(
    fc.string({ maxLength: 6 }),
    fc.dictionary(fc.string({ maxLength: 6 }), arbText(), { noNullPrototype: true }),
    {
      maxKeys: 2,
      noNullPrototype: true,
    },
  );

const arbStops = (): fc.Arbitrary<GradientStop[]> =>
  fc
    .array(all({ offset: arbUnit(), color: arbColor() }), { maxLength: 4 })
    .map((stops) => [...stops].sort((a, b) => a.offset - b.offset));

function arbPaint(resourceIds: readonly string[]): fc.Arbitrary<Paint> {
  const visible = fc.boolean();
  const options: fc.Arbitrary<Paint>[] = [
    all({ type: fc.constant('solid' as const), visible, color: arbColor() }),
    all({ type: fc.constant('linear' as const), visible, start: arbPoint(), end: arbPoint(), stops: arbStops() }),
    all({ type: fc.constant('radial' as const), visible, center: arbPoint(), radius: arbPoint(), stops: arbStops() }),
    all({ type: fc.constant('angular' as const), visible, center: arbPoint(), angle: arbAngle(), stops: arbStops() }),
  ];
  if (resourceIds.length > 0) {
    options.push(
      all({
        type: fc.constant('image' as const),
        visible,
        resourceId: fc.constantFrom(...resourceIds),
        scaleMode: fc.constantFrom('cover' as const, 'contain' as const, 'stretch' as const),
      }),
    );
  }
  return fc.oneof(...options);
}

function arbStroke(resourceIds: readonly string[]): fc.Arbitrary<Stroke> {
  return all({
    visible: fc.boolean(),
    paint: arbPaint(resourceIds),
    width: arbLength(),
    align: fc.constantFrom('inside' as const, 'center' as const, 'outside' as const),
    cap: fc.constantFrom('butt' as const, 'round' as const, 'square' as const),
    join: fc.constantFrom('miter' as const, 'round' as const, 'bevel' as const),
    miterLimit: arbInRange(NUMBER_RANGES.miterLimit),
    dash: fc.array(arbLength(), { maxLength: 3 }),
    dashOffset: arbCoordinate(),
  });
}

const arbEffect = (): fc.Arbitrary<Effect> =>
  fc.oneof(
    all({
      type: fc.constantFrom('dropShadow' as const, 'innerShadow' as const),
      visible: fc.boolean(),
      color: arbColor(),
      x: arbCoordinate(),
      y: arbCoordinate(),
      blur: arbInRange(NUMBER_RANGES.blur),
    }),
    all({
      type: fc.constant('backgroundBlur' as const),
      visible: fc.boolean(),
      amount: arbInRange(NUMBER_RANGES.blur),
      brightness: arbInRange(NUMBER_RANGES.brightness),
      opacity: arbUnit(),
    }),
    all({ type: fc.constant('objectBlur' as const), visible: fc.boolean(), amount: arbInRange(NUMBER_RANGES.blur) }),
  );

function arbInteraction(id: string, ctx: Context): fc.Arbitrary<Interaction> {
  const actions: fc.Arbitrary<Interaction['action']>[] = [
    fc.constant({ type: 'previous' as const }),
    all({ type: fc.constant('scrollTo' as const), destinationId: fc.constantFrom(...ctx.nodeIds) }),
  ];
  if (ctx.artboardIds.length > 0) {
    actions.push(
      all({
        type: fc.constantFrom('transition' as const, 'autoAnimate' as const, 'overlay' as const),
        destinationId: fc.constantFrom(...ctx.artboardIds),
        animation: fc.constantFrom(...ANIMATIONS),
        easing: fc.constantFrom(...EASINGS),
        duration: arbSeconds(),
      }),
    );
  }
  return all({
    id: fc.constant(id),
    trigger: fc.oneof(
      all({ type: fc.constantFrom('tap' as const, 'drag' as const, 'hover' as const) }),
      all({ type: fc.constant('time' as const), delay: arbSeconds() }),
      all({ type: fc.constant('keypress' as const), key: arbText(3) }),
      all({ type: fc.constant('voice' as const), utterance: arbText() }),
    ),
    action: fc.oneof(...actions),
  });
}

function arbLayout(childCount: number): fc.Arbitrary<Layout> {
  return record(
    {
      padding: all({
        enabled: fc.boolean(),
        top: arbCoordinate(),
        right: arbCoordinate(),
        bottom: arbCoordinate(),
        left: arbCoordinate(),
      }),
      stack: record(
        {
          axis: fc.constantFrom('horizontal' as const, 'vertical' as const),
          spacing: arbCoordinate(),
          gaps: fc.array(arbCoordinate(), {
            minLength: Math.max(0, childCount - 1),
            maxLength: Math.max(0, childCount - 1),
          }),
        },
        ['axis', 'spacing'],
      ),
    },
    [],
  ) as fc.Arbitrary<Layout>;
}

const arbCharacterStyle = (): fc.Arbitrary<CharacterStyle> =>
  record(
    {
      fontFamily: arbText(),
      fontStyle: arbText(),
      fontSize: arbInRange(NUMBER_RANGES.fontSize),
      color: arbColor(),
      letterSpacing: arbInRange(NUMBER_RANGES.letterSpacing),
      lineHeight: arbLength(),
      underline: fc.boolean(),
      strikethrough: fc.boolean(),
      textTransform: fc.constantFrom('none' as const, 'uppercase' as const, 'lowercase' as const, 'titlecase' as const),
      baseline: fc.constantFrom('normal' as const, 'superscript' as const, 'subscript' as const),
    },
    [
      'fontFamily',
      'fontStyle',
      'fontSize',
      'color',
      'letterSpacing',
      'underline',
      'strikethrough',
      'textTransform',
      'baseline',
    ],
  ) as fc.Arbitrary<CharacterStyle>;

/** Text plus runs whose UTF-16 lengths sum to `text.length`. */
const arbTextAndRuns = (): fc.Arbitrary<{ text: string; runs: TextRun[] }> =>
  arbText(20).chain((text) => {
    if (text.length === 0) {
      return fc.constant({ text, runs: [] });
    }
    return fc
      .uniqueArray(fc.integer({ min: 1, max: Math.max(1, text.length - 1) }), { maxLength: 3 })
      .map((cuts) => [0, ...cuts.filter((c) => c < text.length).sort((a, b) => a - b), text.length])
      .chain((bounds) =>
        fc.tuple(...bounds.slice(1).map(() => arbCharacterStyle())).map((styles) => ({
          text,
          runs: styles.map((style, i) => ({ length: (bounds[i + 1] as number) - (bounds[i] as number), style })),
        })),
      );
  });

const arbPathData = (): fc.Arbitrary<string> => {
  const n = () => arbCoordinate().map(String);
  const seg = fc.oneof(
    fc.tuple(n(), n()).map(([x, y]) => `M ${x} ${y}`),
    fc.tuple(n(), n()).map(([x, y]) => `L ${x} ${y}`),
    fc.array(n(), { minLength: 6, maxLength: 6 }).map((a) => `C ${a.join(' ')}`),
    fc.array(n(), { minLength: 4, maxLength: 4 }).map((a) => `Q ${a.join(' ')}`),
    fc.constant('Z'),
  );
  return fc
    .option(fc.tuple(n(), n(), fc.array(seg, { maxLength: 5 })), { nil: undefined })
    .map((p) => (p === undefined ? '' : [`M ${p[0]} ${p[1]}`, ...p[2]].join(' ')));
};

export const arbGuide = (): fc.Arbitrary<Guide> =>
  all({ orientation: fc.constantFrom('vertical' as const, 'horizontal' as const), position: arbCoordinate() });

const arbGuides = (): fc.Arbitrary<Guide[]> => fc.array(arbGuide(), { maxLength: 3 });

/** Each grid type is omitted or set; `{}` is never generated (factories never write it either). */
export const arbGridSettings = (): fc.Arbitrary<GridSettings> =>
  record(
    {
      layout: all({
        visible: fc.boolean(),
        columns: arbInRange(NUMBER_RANGES.gridColumns),
        gutter: arbLength(),
        margins: all({
          top: arbLength(),
          right: arbLength(),
          bottom: arbLength(),
          left: arbLength(),
        }),
        color: arbColor(),
      }),
      square: all({
        visible: fc.boolean(),
        size: arbInRange(NUMBER_RANGES.squareGridSize),
        color: arbColor(),
      }),
    },
    [],
  );

interface Context {
  nodeIds: readonly string[];
  artboardIds: readonly string[];
  /** Resource ids per kind; image paints use `image`, media nodes their own kind. */
  resources: Readonly<Record<ResourceKind, readonly string[]>>;
  typeOf: ReadonlyMap<string, NodeType>;
  /** Strict descendants of a node in the generated tree (instance copies don't exist yet). */
  descendants(id: string): string[];
  /** The master each symbolInstance uses (chosen with the tree). */
  masterOf: ReadonlyMap<string, string>;
}

/** Container types whose blend mode may be `passThrough`. */
const GROUP_LIKE: ReadonlySet<NodeType> = new Set<NodeType>([
  'group',
  'repeatGrid',
  'symbolMaster',
  'symbolInstance',
  'scrollGroup',
]);

/** Shapes a booleanGroup may combine (`child_type_not_allowed`). */
const BOOLEAN_OPERANDS: ReadonlySet<NodeType> = new Set<NodeType>([
  'rectangle',
  'ellipse',
  'polygon',
  'path',
  'booleanGroup',
]);

/** Override props whose key the node type has (`override_not_applicable`). */
const applicableProps = (type: NodeType): OverridableProp[] => OVERRIDABLE_PROPS.filter((p) => NODE_KEYS[type].has(p));

function arbNodeOverride(type: NodeType, ctx: Context): fc.Arbitrary<NodeOverride> {
  const imageIds = ctx.resources.image;
  const values: Model<Required<NodeOverride>> = {
    visible: fc.boolean(),
    opacity: arbUnit(),
    transform: arbMatrix(),
    fills: fc.array(arbPaint(imageIds), { maxLength: 2 }),
    strokes: fc.array(arbStroke(imageIds), { maxLength: 1 }),
    effects: fc.array(arbEffect(), { maxLength: 1 }),
    width: arbLength(),
    height: arbLength(),
    text: arbText(),
    resourceId:
      type === 'image' || type === 'video' || type === 'lottie'
        ? fc.constantFrom(...ctx.resources[type])
        : fc.constant(''),
  };
  const model = Object.fromEntries(applicableProps(type).map((p) => [p, values[p]])) as Model<NodeOverride>;
  return record(model, []) as fc.Arbitrary<NodeOverride>;
}

/** Up to two overrides keyed by distinct targets, each with props that apply to its target. */
function arbOverrideMap<V>(targets: readonly string[], arbValue: (target: string) => fc.Arbitrary<V>) {
  if (targets.length === 0) {
    return fc.constant({} as Record<string, V>);
  }
  return fc
    .uniqueArray(fc.constantFrom(...targets), { maxLength: 2 })
    .chain((picked) =>
      fc.tuple(...picked.map(arbValue)).map((values) => Object.fromEntries(picked.map((t, i) => [t, values[i] as V]))),
    );
}

function arbStates(id: string, ctx: Context) {
  const targets = ctx.descendants(id);
  return fc.tuple(fc.integer({ min: 1, max: 3 }), fc.nat()).chain(([count, pick]) => {
    const defaultIndex = pick % count;
    return fc
      .tuple(
        ...Array.from({ length: count }, (_, k) =>
          all({
            id: fc.constant(`${id}-s${k + 1}`),
            name: arbText(),
            overrides:
              k === defaultIndex
                ? fc.constant({})
                : arbOverrideMap(targets, (t) => arbNodeOverride(ctx.typeOf.get(t) as NodeType, ctx)),
          }),
        ),
      )
      .map((states) => ({ states, defaultStateId: (states[defaultIndex] as { id: string }).id }));
  });
}

function arbGrid(template: string, ctx: Context) {
  const targets = [template, ...ctx.descendants(template)].filter((t) => {
    const type = ctx.typeOf.get(t);
    return type === 'text' || type === 'image';
  });
  const arbCell = (target: string): fc.Arbitrary<CellOverride> =>
    ctx.typeOf.get(target) === 'text'
      ? record({ text: arbText() }, [])
      : record({ resourceId: fc.constantFrom(...ctx.resources.image) }, []);
  return fc
    .integer({ min: 1, max: NUMBER_LIMITS.maxGridCount })
    .chain((columns) =>
      fc.tuple(
        fc.constant(columns),
        fc.integer({
          min: 1,
          max: Math.min(NUMBER_LIMITS.maxGridCount, Math.floor(NUMBER_LIMITS.maxGridCells / columns)),
        }),
      ),
    )
    .chain(([columns, rows]) => {
      const cells =
        columns * rows === 1 || targets.length === 0
          ? fc.constant([] as string[])
          : fc.uniqueArray(
              fc
                .tuple(fc.integer({ min: 0, max: columns - 1 }), fc.integer({ min: 0, max: rows - 1 }))
                .filter(([c, r]) => c > 0 || r > 0)
                .map(([c, r]) => `${c},${r}`),
              { maxLength: 2 },
            );
      return all({
        columns: fc.constant(columns),
        rows: fc.constant(rows),
        colGap: arbLength(),
        rowGap: arbLength(),
        overrides: cells.chain((keys) =>
          fc
            .tuple(...keys.map(() => arbOverrideMap(targets, arbCell)))
            .map((values) => Object.fromEntries(keys.map((k, i) => [k, values[i] as Record<string, CellOverride>]))),
        ),
      });
    });
}

function arbNode(id: string, type: NodeType, children: readonly string[], ctx: Context): fc.Arbitrary<Node> {
  const blendModes = [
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
  const base = record(
    {
      id: fc.constant(id),
      name: arbText(),
      visible: fc.boolean(),
      locked: fc.boolean(),
      transform: arbMatrix(),
      transform3d: all({ rotateX: arbAngle(), rotateY: arbAngle(), z: arbCoordinate() }),
      opacity: arbUnit(),
      blendMode: GROUP_LIKE.has(type)
        ? fc.constantFrom(...blendModes, 'passThrough' as const)
        : fc.constantFrom(...blendModes),
      effects: fc.array(arbEffect(), { maxLength: 2 }),
      constraints: all({
        left: fc.boolean(),
        right: fc.boolean(),
        top: fc.boolean(),
        bottom: fc.boolean(),
        fixWidth: fc.boolean(),
        fixHeight: fc.boolean(),
      }),
      exportMark: fc.boolean(),
      interactions: fc
        .integer({ min: 0, max: 2 })
        .chain((count) => fc.tuple(...Array.from({ length: count }, (_, i) => arbInteraction(`${id}-i${i + 1}`, ctx)))),
      pluginData: arbPluginData(),
    },
    ['id', 'name', 'visible', 'locked', 'transform', 'opacity', 'blendMode', 'effects'],
  );
  const fills = fc.array(arbPaint(ctx.resources.image), { maxLength: 2 });
  const strokes = fc.array(arbStroke(ctx.resources.image), { maxLength: 2 });
  const size = { width: arbLength(), height: arbLength() };
  const container = record({ children: fc.constant([...children]), layout: arbLayout(children.length) }, ['children']);

  let own: fc.Arbitrary<object>;
  switch (type) {
    case 'artboard':
      own = fc
        .tuple(
          container,
          all({ fills, strokes, ...size, clipContent: fc.boolean() }),
          record(
            { grid: arbGridSettings(), guides: arbGuides(), viewportHeight: fc.double({ min: 0.01, max: 0.99 }) },
            [],
          ),
        )
        .map(([c, o, extra]) => {
          const { viewportHeight: factor, ...rest } = extra;
          const viewportHeight = factor === undefined ? undefined : o.height * factor;
          const valid = viewportHeight !== undefined && viewportHeight > 0 && viewportHeight < o.height;
          return { ...c, ...o, ...rest, ...(valid ? { viewportHeight } : {}) };
        });
      break;
    case 'group':
      own = fc
        .tuple(
          container,
          children.length > 0 ? fc.option(fc.constantFrom(...children), { nil: undefined }) : fc.constant(undefined),
        )
        .map(([c, maskId]) => (maskId === undefined ? c : { ...c, maskId }));
      break;
    case 'rectangle':
      own = all({
        fills,
        strokes,
        ...size,
        cornerRadius: fc.tuple(arbLength(), arbLength(), arbLength(), arbLength()),
      });
      break;
    case 'ellipse':
      own = all({ fills, strokes, ...size });
      break;
    case 'polygon':
      own = all({
        fills,
        strokes,
        ...size,
        sides: arbInRange(NUMBER_RANGES.polygonSides),
        cornerRadius: arbLength(),
        starRatio: arbUnit(),
      });
      break;
    case 'line':
      own = all({ strokes, x1: arbCoordinate(), y1: arbCoordinate(), x2: arbCoordinate(), y2: arbCoordinate() });
      break;
    case 'path':
      own = all({
        fills,
        strokes,
        d: arbPathData(),
        fillRule: fc.constantFrom('nonzero' as const, 'evenodd' as const),
      });
      break;
    case 'text':
      own = fc
        .tuple(
          arbTextAndRuns(),
          all({
            strokes,
            frame: fc.oneof(
              fc.constant({ type: 'point' as const }),
              all({ type: fc.constant('area' as const), width: arbLength(), height: arbLength() }),
              all({ type: fc.constant('autoHeight' as const), width: arbLength() }),
            ),
            align: fc.constantFrom('left' as const, 'center' as const, 'right' as const),
            paragraphSpacing: arbLength(),
          }),
        )
        .map(([t, o]) => ({ ...t, ...o }));
      break;
    case 'image':
      own = record(
        {
          strokes,
          ...size,
          resourceId: fc.constantFrom(...ctx.resources.image),
          scaleMode: fc.constantFrom('cover' as const, 'contain' as const, 'stretch' as const),
          crop: all({ x: arbCoordinate(), y: arbCoordinate(), width: arbLength(), height: arbLength() }),
        },
        ['strokes', 'width', 'height', 'resourceId', 'scaleMode'],
      );
      break;
    case 'booleanGroup':
      own = all({
        fills,
        strokes,
        children: fc.constant([...children]),
        op: fc.constantFrom('union' as const, 'subtract' as const, 'intersect' as const, 'exclude' as const),
      });
      break;
    case 'repeatGrid':
      own = fc
        .tuple(all({ children: fc.constant([...children]), ...size }), arbGrid(children[0] as string, ctx))
        .map(([c, g]) => ({ ...c, ...g }));
      break;
    case 'symbolMaster':
      own = fc.tuple(container, arbStates(id, ctx)).map(([c, st]) => ({ ...c, ...st }));
      break;
    case 'symbolInstance':
      // Children, `stateId` and `overridden` are filled in by arbDocument once the master exists.
      own = record(
        {
          children: fc.constant([] as string[]),
          layout: arbLayout(0),
          masterId: fc.constant(ctx.masterOf.get(id) as string),
          stateId: fc.constant('pending'),
          overridden: fc.constant({}),
        },
        ['children', 'masterId', 'stateId', 'overridden'],
      );
      break;
    case 'scrollGroup':
      own = fc
        .tuple(
          container,
          all({
            axis: fc.constantFrom('vertical' as const, 'horizontal' as const, 'both' as const),
            viewport: all({ x: arbCoordinate(), y: arbCoordinate(), width: arbLength(), height: arbLength() }),
          }),
        )
        .map(([c, o]) => ({ ...c, ...o }));
      break;
    case 'video':
    case 'lottie':
      own = all({
        strokes,
        ...size,
        resourceId: fc.constantFrom(...ctx.resources[type]),
        autoplay: fc.boolean(),
        loop: fc.boolean(),
      });
      break;
  }
  return fc.tuple(base, own).map(([b, o]) => ({ ...b, ...o, type }) as Node);
}

const arbResource = ({ id, kind }: { id: string; kind: ResourceKind }): fc.Arbitrary<Resource> =>
  record(
    {
      id: fc.constant(id),
      kind: fc.constant(kind),
      mime: fc.string({ maxLength: 10 }),
      byteLength: fc.nat(),
      width: arbLength(),
      height: arbLength(),
    },
    ['id', 'kind', 'mime', 'byteLength'],
  ) as fc.Arbitrary<Resource>;

export interface ArbDocumentOptions {
  /** Upper bound on the number of nodes (default 20). */
  maxNodes?: number;
  /** Upper bound on the number of pages (default 3). */
  maxPages?: number;
}

/**
 * Node types for the tree. Every type is uniform, plus extra weight on masters and instances:
 * an instance needs a master in the same document, and the symbol checks need both.
 */
const arbNodeType: fc.Arbitrary<NodeType> = fc.oneof(
  { arbitrary: fc.constantFrom(...NODE_TYPES), weight: 4 },
  { arbitrary: fc.constantFrom('symbolMaster' as const, 'symbolInstance' as const), weight: 1 },
);

/** Where a new node may go, with what the slice 2a placement rules need to know about it. */
interface Slot {
  id: string;
  type: NodeType;
  /** The slot is, or is inside, a symbolMaster, symbolInstance or repeatGrid (no masters below). */
  restricted: boolean;
  /** Creation number of the nearest enclosing master (the slot itself if it is one). */
  master: number | undefined;
}

function allowedIn(slot: Slot, type: NodeType): boolean {
  if (type === 'artboard' || slot.type === 'repeatGrid' || slot.type === 'symbolInstance') {
    return false; // artboards are page roots; a grid's only child is forced; instance children are copies
  }
  if (slot.type === 'booleanGroup') {
    return BOOLEAN_OPERANDS.has(type);
  }
  return type !== 'symbolMaster' || !slot.restricted;
}

/**
 * Valid documents (ADR 0002, test approach and slice 2a notes): the tree shape is generated first
 * (each node picks a parent among earlier containers or a page, filtered by the placement rules),
 * then props per type, then symbol instances are materialized from their masters. Ids come from
 * `sequentialIds` (instance copies: `${instanceId}_${id}`); optional fields are omitted or set,
 * never `undefined`.
 */
export function arbDocument({ maxNodes = 20, maxPages = 3 }: ArbDocumentOptions = {}): fc.Arbitrary<BpDocument> {
  const shape = all({
    pageCount: fc.integer({ min: 1, max: maxPages }),
    resources: fc.uniqueArray(all({ id: arbResourceId(), kind: fc.constantFrom(...RESOURCE_KINDS) }), {
      maxLength: 4,
      selector: (r) => r.id,
    }),
    nodes: fc.array(all({ type: arbNodeType, pick: fc.nat(), extra: fc.array(fc.nat(), { maxLength: 7 }) }), {
      maxLength: maxNodes,
    }),
  });

  return shape.chain(({ pageCount, resources, nodes: specs }) => {
    const byKind = Object.fromEntries(
      RESOURCE_KINDS.map((k) => [k, resources.filter((r) => r.kind === k).map((r) => r.id)]),
    ) as Record<ResourceKind, string[]>;
    const pageIds = sequentialIds('p');
    const pages: Page[] = Array.from({ length: pageCount }, (_, i) => ({
      id: pageIds(),
      name: `Page ${i + 1}`,
      children: [],
    }));
    const nodeIds = sequentialIds('n');
    const children = new Map<string, string[]>();
    const containers: Slot[] = [];
    const types: { id: string; type: NodeType }[] = [];
    const masters: string[] = [];
    const masterOf = new Map<string, string>();
    /** Instances with the creation number of their nearest enclosing master and their pre-drawn picks. */
    const instances: { id: string; master: number; extra: number[] }[] = [];
    const pending: { id: string; master: number | undefined; extra: readonly number[] }[] = [];

    const add = (type: NodeType, parent: Slot | number, extra: readonly number[]): Slot | undefined => {
      const id = nodeIds();
      const enclosing = typeof parent === 'number' ? undefined : parent.master;
      if (type === 'symbolInstance') {
        pending.push({ id, master: enclosing, extra });
      }
      if (typeof parent === 'number') {
        (pages[parent] as Page).children.push(id);
      } else {
        children.get(parent.id)?.push(id);
      }
      types.push({ id, type });
      if (!CONTAINER_TYPES.has(type)) {
        return undefined;
      }
      const slot: Slot = {
        id,
        type,
        restricted:
          (typeof parent !== 'number' && parent.restricted) ||
          type === 'symbolMaster' ||
          type === 'symbolInstance' ||
          type === 'repeatGrid',
        master: type === 'symbolMaster' ? masters.push(id) - 1 : enclosing,
      };
      children.set(id, []);
      containers.push(slot);
      // Forced children: a boolean needs an operand, a grid needs its template cell.
      if (type === 'booleanGroup') {
        add('rectangle', slot, []);
      } else if (type === 'repeatGrid') {
        const template = add('group', slot, []) as Slot;
        if ((extra[0] ?? 0) % 2 === 0) {
          add('text', template, []); // half the templates start with a text, so cell overrides get targets
        }
      }
      return slot;
    };

    for (const spec of specs) {
      const media = spec.type === 'image' || spec.type === 'video' || spec.type === 'lottie';
      const type: NodeType = media && byKind[spec.type as ResourceKind].length === 0 ? 'rectangle' : spec.type;
      const slots: (Slot | number)[] = [
        ...Array.from({ length: pageCount }, (_, i) => i),
        ...containers.filter((c) => allowedIn(c, type)),
      ];
      add(type, slots[spec.pick % slots.length] as Slot | number, spec.extra);
    }

    // An instance may use any master with a lower number than its nearest enclosing master (any
    // master at all outside masters), so symbol cycles are impossible. With none, it becomes a
    // group, which fits everywhere an instance does (it has no children yet).
    for (const { id, master, extra } of pending) {
      const eligible = masters.slice(0, master ?? masters.length);
      if (eligible.length === 0) {
        (types.find((t) => t.id === id) as { type: NodeType }).type = 'group';
      } else {
        masterOf.set(id, eligible[(extra[0] ?? 0) % eligible.length] as string);
        instances.push({ id, master: master ?? Number.MAX_SAFE_INTEGER, extra: extra.slice(1) });
      }
    }
    const typeOf = new Map(types.map((t) => [t.id, t.type]));
    const descendants = (id: string): string[] => (children.get(id) ?? []).flatMap((c) => [c, ...descendants(c)]);
    const ctx: Context = {
      nodeIds: types.map((t) => t.id),
      artboardIds: types.filter((t) => t.type === 'artboard').map((t) => t.id),
      resources: byKind,
      typeOf,
      descendants,
      masterOf,
    };
    const nodeArbs = types.map(({ id, type }) => arbNode(id, type, children.get(id) ?? [], ctx));
    // Masters are processed in creation order, so an instance's master already holds its own
    // (materialized) nested instances when it gets copied.
    const instanceOrder = [...instances].sort((a, b) => a.master - b.master);
    return record(
      {
        schemaVersion: fc.constant(SCHEMA_VERSION),
        id: fc.constant('doc1'),
        pages: fc.tuple(
          ...pages.map((p) =>
            fc.tuple(arbText(), record({ guides: arbGuides() }, [])).map(([name, extra]) => ({ ...p, name, ...extra })),
          ),
        ),
        nodes: fc.tuple(...nodeArbs).map((list) => Object.fromEntries(list.map((n) => [n.id, n]))),
        resources: fc
          .tuple(...resources.map(arbResource))
          .map((list) => Object.fromEntries(list.map((r) => [r.id, r]))),
        pluginData: arbPluginData(),
        assets: arbAssets(masters),
        gridDefaults: arbGridSettings(),
        ...(ctx.artboardIds.length > 0
          ? { flows: arbFlows(ctx.artboardIds), homeArtboardId: fc.constantFrom(...ctx.artboardIds) }
          : {}),
      } as Model<BpDocument>,
      ['schemaVersion', 'id', 'pages', 'nodes', 'resources'],
    ).map((generated) => {
      const doc = cloneJson(generated as BpDocument);
      for (const { id, extra } of instanceOrder) {
        materializeAt(doc, id, extra);
      }
      fitNestedGrids(doc);
      return withNullPrototypes(doc); // as a loaded document
    });
  });
}

/** Colors, character styles (ids `a1`, `a2`, … share one namespace) and a subset of the masters as components. */
function arbAssets(masters: readonly string[]): fc.Arbitrary<Assets> {
  return all({
    colors: fc.array(all({ name: arbText(), color: arbColor() }), { maxLength: 3 }),
    characterStyles: fc.array(all({ name: arbText(), style: arbCharacterStyle() }), { maxLength: 2 }),
    components: fc.shuffledSubarray([...masters]),
  }).map(({ colors, characterStyles, components }) => {
    const ids = sequentialIds('a');
    return {
      colors: colors.map((c) => ({ id: ids(), ...c })),
      characterStyles: characterStyles.map((c) => ({ id: ids(), ...c })),
      components,
    };
  });
}

/** Up to 3 flows with ids `f1`, … starting at distinct artboards. */
function arbFlows(artboardIds: readonly string[]): fc.Arbitrary<Flow[]> {
  return fc
    .tuple(
      fc.uniqueArray(fc.constantFrom(...artboardIds), { maxLength: 3 }),
      fc.array(arbText(), { minLength: 3, maxLength: 3 }),
    )
    .map(([starts, names]) => {
      const ids = sequentialIds('f');
      return starts.map((startArtboardId, i) => ({ id: ids(), name: names[i] as string, startArtboardId }));
    });
}

/** Fills in a generated instance: copies of its master, a state and some pinned props. */
/**
 * Shrinks repeat grids nested in other grids' templates (directly or through an instance copy) so the product of
 * `columns × rows` along every chain of grid ancestors stays within `maxGridCells` (`nested_grid_too_large`), and
 * drops the cell overrides that fall outside a shrunk grid. Each grid is sized on its own when generated, so only
 * the tree can tell. One walk from the page roots.
 */
function fitNestedGrids(doc: BpDocument): void {
  const max = NUMBER_LIMITS.maxGridCells;
  const stack = doc.pages.flatMap((p) => p.children.map((id) => ({ id, above: 1 })));
  while (stack.length > 0) {
    const { id, above } = stack.pop() as (typeof stack)[number];
    const node = doc.nodes[id] as Node;
    let inner = above;
    if (node.type === 'repeatGrid') {
      const budget = Math.floor(max / above);
      if (node.columns * node.rows > budget) {
        node.columns = Math.min(node.columns, budget);
        node.rows = Math.max(1, Math.min(node.rows, Math.floor(budget / node.columns)));
        for (const cell of Object.keys(node.overrides)) {
          const [col, row] = cell.split(',').map(Number) as [number, number];
          if (col >= node.columns || row >= node.rows) {
            delete node.overrides[cell];
          }
        }
      }
      inner = above * node.columns * node.rows;
    }
    if ('children' in node) {
      for (const child of node.children) {
        stack.push({ id: child, above: inner });
      }
    }
  }
}

function materializeAt(doc: BpDocument, id: string, extra: readonly number[]): void {
  const instance = doc.nodes[id] as Extract<Node, { type: 'symbolInstance' }>;
  const master = doc.nodes[instance.masterId] as Extract<Node, { type: 'symbolMaster' }>;
  const copies = materializeInstance(doc, master.id, id, (original) => `${id}_${original}`);
  Object.assign(doc.nodes, copies.nodes);
  instance.children = copies.children;
  instance.stateId = (master.states[(extra[0] ?? 0) % master.states.length] as { id: string }).id;
  const targets = Object.keys(copies.nodes);
  for (let i = 1; i + 1 < extra.length && targets.length > 0; i += 2) {
    const target = targets[(extra[i] as number) % targets.length] as string;
    const props = applicableProps((doc.nodes[target] as Node).type);
    const prop = props[(extra[i + 1] as number) % props.length] as OverridableProp;
    instance.overridden[target] = { ...instance.overridden[target], [prop]: true };
  }
  const stack = instance.layout?.stack;
  if (stack?.gaps !== undefined) {
    stack.gaps = Array.from({ length: Math.max(0, instance.children.length - 1) }, () => stack.spacing);
  }
}

/** Deep copy with object keys in reverse order at every level (same value, different key order). */
export function reverseKeyOrder<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(reverseKeyOrder) as T;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reverseKeyOrder(v)]),
    ) as T;
  }
  return value;
}
