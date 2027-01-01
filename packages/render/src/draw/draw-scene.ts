import type { BlendMode, BpDocument, Id, Matrix, Node, NodeId } from '@bp/model';
import { boundsInSpace, geometryBox, getNode, repeatGridLayout, type RepeatGridLayout } from '../geometry/bounds';
import { invert, isRenderableMatrix, multiply, transformRect, translate, type Rect } from '../matrix';
import { deviceMatrix, screenToDocument } from '../viewport';
import type { DrawBackend, FrameInfo, LayerSpec, PaintSpec, ShapeSpec } from './backend';
import { effectsFor, growRect, isZeroOutset } from './effects';
import { leafGeometry, type LeafGeometry } from './geometry';
import { isolatingContainers } from './isolation';
import { fillSpec, parseColor, strokeSpec } from './paint';
import { PASTEBOARD_COLOR, SKIPPED_CONTENT_COLOR } from './theme';

const MAX_DEPTH = 256;
const IDENTITY_M: Matrix = [1, 0, 0, 1, 0, 0];

/**
 * The most work one frame does (#281, #287). The validator caps nodes, cells per grid chain, paints and path length,
 * but not their product per frame. The units:
 *
 * - 1 for each visit: one request to draw a node (a child of the page or of a container, or a repeat-grid cell's
 *   template), whether or not it ends up drawing anything. A document without repeat grids has at most `maxNodes`
 *   (500,000) visits.
 * - For what a node that is not culled then draws: 1 per path draw or clip (1 for each of a leaf's paint steps, 1 more
 *   when the step clips, and 1 for a group's mask shape), plus 1 per {@link commandsPerWorkUnit} path commands in that
 *   shape. A dashed stroke adds 1 per {@link commandsPerWorkUnit} dashes (see `dashWork`). An artboard costs 1 per
 *   fill.
 * - {@link effectWork} for each filter layer. A background blur costs {@link effectWork} plus one draw of the
 *   node's shape (counted as above).
 */
export const maxFrameWork = 2_000_000;

/**
 * Path commands, or dashes, that add one unit of work to one draw or clip. Measured on the CanvasKit CPU backend
 * (Security review of #294): a 10 x 10 rect fill, about one unit, takes 0.015 ms, and a 1,000-command path 1.0 to
 * 1.3 ms to fill and 1.2 to 18 ms to stroke, so for fills one unit is about 10 to 16 commands, and this is the
 * cautious end. Strokes can cost several times more.
 */
const commandsPerWorkUnit = 10;

/** Above about this many dashes in one draw Skia gives up on the dashing, so no draw is charged for more. */
const maxDashesPerDraw = 1_000_000;

/** The work of a filter layer or a background blur, on top of its draws (for a blur, the clip to the node's shape). */
const effectWork = 10;

/** The most placeholders one frame draws for skipped content (#281). */
export const maxFramePlaceholders = 64;

/**
 * The most skipped siblings one child list is searched for placeholders (#287). The search runs after the budget is
 * gone, once per level still open, and in an unvalidated document with a cycle the same long list can be open at
 * every level. A box further along a cut-off list gets no placeholder; the frame is still reported incomplete.
 */
export const maxSkippedSiblingScan = 10_000;

export interface DrawSceneOptions {
  /** Overrides {@link maxFrameWork}. */
  readonly maxWork?: number;
}

export interface FrameResult {
  /** `false` when the work budget ran out and part of the page was not drawn. */
  readonly complete: boolean;
  /** The units of {@link maxFrameWork} the frame used. */
  readonly work: number;
}

interface Ctx {
  readonly backend: DrawBackend;
  readonly doc: BpDocument;
  /** The area on screen, in page coordinates, grown a little for antialiasing. */
  readonly visible: Rect;
  /** Containers with `normal` blend that must open a layer because a descendant blends (ADR 0006 §3). */
  readonly isolating: ReadonlySet<NodeId>;
  readonly zoom: number;
  readonly maxWork: number;
  work: number;
  /** A node was refused for lack of budget; every later one is refused too. */
  incomplete: boolean;
  /** Something was skipped that no enclosing placeholder marks yet. */
  unmarked: boolean;
  placeholders: number;
  // Computations that walk a subtree or a child list are done once per frame however often the node is visited, so
  // that the work budget bounds the frame.
  readonly layouts: Map<Node, RepeatGridLayout | null>;
  readonly splits: Map<Node, MaskSplit>;
  readonly maskBoxes: Map<Node, Rect>;
}

/** Whether the axis-aligned box of `local` mapped through `world` misses the visible area (no allocation). */
function culled(ctx: Ctx, world: Matrix, local: Rect): boolean {
  const [a, b, c, d, e, f] = world;
  const x0 = local.x;
  const y0 = local.y;
  const x1 = x0 + local.width;
  const y1 = y0 + local.height;
  const xa = a * x0 + c * y0 + e;
  const xb = a * x1 + c * y0 + e;
  const xc = a * x1 + c * y1 + e;
  const xd = a * x0 + c * y1 + e;
  const ya = b * x0 + d * y0 + f;
  const yb = b * x1 + d * y0 + f;
  const yc = b * x1 + d * y1 + f;
  const yd = b * x0 + d * y1 + f;
  const v = ctx.visible;
  return (
    Math.max(xa, xb, xc, xd) < v.x ||
    Math.min(xa, xb, xc, xd) > v.x + v.width ||
    Math.max(ya, yb, yc, yd) < v.y ||
    Math.min(ya, yb, yc, yd) > v.y + v.height
  );
}

interface MaskSplit {
  readonly mask: NodeId | undefined;
  readonly rest: readonly NodeId[];
}

/** Stops the frame: this node and every later one is skipped. Always `false`. */
function refuse(ctx: Ctx): boolean {
  ctx.incomplete = true;
  ctx.unmarked = true;
  return false;
}

/** Takes `cost` units from the budget, before the work is done. `false` (and nothing taken) when they don't fit. */
function charge(ctx: Ctx, cost: number): boolean {
  // Written so that a NaN cost or limit refuses: `work` must never become NaN, which would pass every later check.
  if (!(ctx.work + cost <= ctx.maxWork)) {
    return refuse(ctx);
  }
  ctx.work += cost;
  return true;
}

/** The work of one draw or clip of `shape`: its whole path is rasterized each time. */
function shapeWork(shape: ShapeSpec): number {
  return 1 + (shape.kind === 'path' ? Math.floor(shape.commands.length / commandsPerWorkUnit) : 0);
}

const lengths = new WeakMap<ShapeSpec, number>();

/** No less than the length of `shape`'s outline: the perimeter of a rect or oval's box, a path's control polygon. */
function lengthBound(shape: ShapeSpec): number {
  if (shape.kind !== 'path') {
    return 2 * (shape.width + shape.height);
  }
  let length = lengths.get(shape);
  if (length === undefined) {
    length = 0;
    let x = 0;
    let y = 0;
    let startX = 0;
    let startY = 0;
    const to = (nextX: number, nextY: number): void => {
      length = (length as number) + Math.hypot(nextX - x, nextY - y);
      x = nextX;
      y = nextY;
    };
    for (const c of shape.commands) {
      if (c.type === 'Z') {
        to(startX, startY);
        continue;
      }
      if (c.type === 'M') {
        x = startX = c.x;
        y = startY = c.y;
        continue;
      }
      if (c.type === 'C') {
        to(c.x1, c.y1);
        to(c.x2, c.y2);
      } else if (c.type === 'Q') {
        to(c.x1, c.y1);
      }
      to(c.x, c.y);
    }
    lengths.set(shape, length);
  }
  return length;
}

/**
 * The extra work of a dashed stroke: every dash is its own piece of geometry. The pattern (even length, as
 * `strokeSpec` makes it) repeats along the outline, with one dash per pair of entries.
 */
function dashWork(step: Step): number {
  const dash = step.paint.stroke?.dash;
  if (dash === undefined || dash.length === 0) {
    return 0;
  }
  const period = dash.reduce((sum, d) => sum + d, 0);
  const dashes = (lengthBound(step.shape) / period) * (dash.length / 2);
  return Math.floor(Math.min(maxDashesPerDraw, dashes) / commandsPerWorkUnit);
}

/** The work of a container's filter layer. */
function filterWork(node: Node): number {
  return effectsFor(node.effects).filter === null ? 0 : effectWork;
}

/** The value for `key`, computed on the first request of the frame. */
function once<K, V>(cache: Map<K, V>, key: K, compute: () => V): V {
  let value = cache.get(key);
  if (value === undefined) {
    value = compute();
    cache.set(key, value);
  }
  return value;
}

/** The mask child and the remaining children of a group, or no mask (same rule as hit testing). */
function splitMask(node: Node): MaskSplit {
  if (node.type === 'group' && node.maskId !== undefined && node.children.includes(node.maskId)) {
    return { mask: node.maskId, rest: node.children.filter((c) => c !== node.maskId) };
  }
  return { mask: undefined, rest: 'children' in node ? node.children : [] };
}

interface Step {
  readonly shape: ShapeSpec;
  readonly paint: PaintSpec;
  /** Set for inside and outside strokes: the shape clips the stroke first. */
  readonly clip?: 'intersect' | 'difference';
}

/**
 * The draws of a leaf in paint order: fills, then strokes, each in array order. Fills get `fillOpacity` on top
 * of `opacity` (the glass tint of a background blur).
 */
function leafSteps(node: Node, g: LeafGeometry, opacity: number, fillOpacity: number): Step[] {
  const steps: Step[] = [];
  if (!('fills' in node) && !('strokes' in node)) {
    return steps;
  }
  if ('fills' in node && g.fill !== null) {
    for (const fill of node.fills) {
      const paint = fillSpec(fill, g.box, opacity * fillOpacity);
      if (paint !== null) {
        steps.push({ shape: g.fill, paint });
      }
    }
  }
  if ('strokes' in node) {
    for (const stroke of node.strokes) {
      const w = stroke.width;
      if (g.open !== null) {
        const paint = strokeSpec(stroke, g.box, opacity, w);
        if (paint !== null) {
          steps.push({ shape: g.open, paint });
        }
      }
      if (g.closed !== null) {
        const aligned = stroke.align !== 'center';
        const paint = strokeSpec(stroke, g.box, opacity, aligned ? 2 * w : w);
        if (paint !== null) {
          steps.push({
            shape: g.closed,
            paint,
            ...(aligned ? { clip: stroke.align === 'inside' ? ('intersect' as const) : ('difference' as const) } : {}),
          });
        }
      }
    }
  }
  return steps;
}

interface LeafPlan {
  readonly steps: readonly Step[];
  /** In the parent's space, for filters, a blend mode, or several paints at partial opacity or blend. */
  readonly layer: LayerSpec | null;
  readonly backdrop: {
    readonly shape: ShapeSpec;
    readonly box: Rect;
    readonly sigma: number;
    readonly brightness: number;
  } | null;
  /** The box the leaf can reach with its effects, in the parent's space; `null` when effects add nothing. */
  readonly visualBox: Rect | null;
  /** What drawing the leaf costs on top of its visit (see {@link maxFrameWork}). */
  readonly work: number;
}

const plans = new WeakMap<Node, LeafPlan>();

function blendOf(node: Node): BlendMode {
  return node.blendMode === 'passThrough' ? 'normal' : node.blendMode;
}

/** Nodes are immutable, so the plan is built once per node object. */
function planFor(node: Node, g: LeafGeometry): LeafPlan {
  let plan = plans.get(node);
  if (plan === undefined) {
    plan = buildPlan(node, g);
    plans.set(node, plan);
  }
  return plan;
}

function buildPlan(node: Node, g: LeafGeometry): LeafPlan {
  const fx = effectsFor(node.effects);
  const blend = blendOf(node);
  const glass = g.fill !== null ? fx.backdrop : null;
  const fillOpacity = glass === null ? 1 : glass.opacity;
  const folded = leafSteps(node, g, node.opacity, fillOpacity);
  const layered = fx.filter !== null || (folded.length > 1 && (node.opacity < 1 || blend !== 'normal'));
  const grown = growRect(transformRect(node.transform, g.paintBox), fx.outset);
  const visualBox = isZeroOutset(fx.outset) ? null : grown;
  const backdrop =
    glass !== null && g.fill !== null
      ? { shape: g.fill, box: g.box, sigma: glass.sigma, brightness: glass.brightness }
      : null;
  const backdropWork = backdrop === null ? 0 : effectWork + shapeWork(backdrop.shape);
  if (layered) {
    const layer: LayerSpec = { opacity: node.opacity, blend, filter: fx.filter, bounds: grown };
    const steps = leafSteps(node, g, 1, fillOpacity);
    const work = stepsWork(steps) + backdropWork + (fx.filter === null ? 0 : effectWork);
    return { steps, layer, backdrop, visualBox, work };
  }
  const steps =
    blend !== 'normal' && folded.length === 1 ? folded.map((st) => ({ ...st, paint: { ...st.paint, blend } })) : folded;
  return { steps, layer: null, backdrop, visualBox, work: stepsWork(steps) + backdropWork };
}

function stepsWork(steps: readonly Step[]): number {
  // The clip of an inside or outside stroke rasterizes the shape again, without the dashes.
  return steps.reduce(
    (sum, step) => sum + shapeWork(step.shape) * (step.clip === undefined ? 1 : 2) + dashWork(step),
    0,
  );
}

/** `false` when the leaf doesn't fit in the budget. */
function drawLeaf(ctx: Ctx, node: Node, parentWorld: Matrix, world: Matrix): boolean {
  const g = leafGeometry(node);
  if (g === null) {
    return true;
  }
  const { steps, layer, backdrop, visualBox, work } = planFor(node, g);
  const off = visualBox === null ? culled(ctx, world, g.paintBox) : culled(ctx, parentWorld, visualBox);
  if (steps.length === 0 || off) {
    return true;
  }
  if (!charge(ctx, work)) {
    return false;
  }
  const { backend } = ctx;
  backend.save();
  if (backdrop !== null) {
    backend.save();
    backend.concat(node.transform);
    backend.backdropBlur(backdrop.shape, backdrop.box, backdrop.sigma, backdrop.brightness, node.opacity);
    backend.restore();
  }
  if (layer !== null) {
    backend.saveLayer(layer);
  }
  backend.concat(node.transform);
  for (const step of steps) {
    if (step.clip === undefined) {
      backend.drawShape(step.shape, step.paint);
    } else {
      backend.save();
      backend.clipShape(step.shape, step.clip);
      backend.drawShape(step.shape, step.paint);
      backend.restore();
    }
  }
  if (layer !== null) {
    backend.restore();
  }
  backend.restore();
  return true;
}

const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

/**
 * Clips to a mask node's fill area, ignoring strokes and fills, the same rule as hit testing (ADR 0004 §4).
 * A leaf without a fill shape clips to empty, except `text` and media, which clip to their geometric box.
 * A container mask clips to its bounds. Runs under the mask's transform.
 */
function clipToMask(ctx: Ctx, mask: Node): void {
  const g = leafGeometry(mask);
  if (g?.fill != null) {
    ctx.backend.clipShape(g.fill, 'intersect');
    return;
  }
  if ('children' in mask) {
    ctx.backend.clipRect(once(ctx.maskBoxes, mask, () => boundsInSpace(ctx.doc, mask, IDENTITY_M) ?? EMPTY_RECT));
    return;
  }
  switch (mask.type) {
    case 'text':
    case 'image':
    case 'video':
    case 'lottie':
      ctx.backend.clipRect(once(ctx.maskBoxes, mask, () => geometryBox(ctx.doc, mask.id) ?? EMPTY_RECT));
      return;
    default:
      ctx.backend.clipRect(EMPTY_RECT);
  }
}

/** The box of a container that has one without walking its subtree, in its local space. */
function ownBox(node: Node): Rect | null {
  switch (node.type) {
    case 'artboard':
    case 'repeatGrid':
      return { x: 0, y: 0, width: node.width, height: node.height };
    case 'scrollGroup':
      return node.viewport;
    default:
      return null;
  }
}

/**
 * Marks skipped content: the outline and diagonals of `box`, in the current local space (`world`), 2 screen px wide
 * (a clip on the box leaves the inner half). At most {@link maxFramePlaceholders} per frame.
 */
function drawPlaceholder(ctx: Ctx, box: Rect, world: Matrix): void {
  const scale = Math.sqrt(Math.abs(world[0] * world[3] - world[1] * world[2])) * ctx.zoom;
  if (ctx.placeholders >= maxFramePlaceholders || !(scale > 0) || culled(ctx, world, box)) {
    return;
  }
  ctx.placeholders += 1;
  const { x, y } = box;
  const r = x + box.width;
  const b = y + box.height;
  const shape: ShapeSpec = {
    kind: 'path',
    key: {},
    commands: [
      { type: 'M', x, y },
      { type: 'L', x: r, y },
      { type: 'L', x: r, y: b },
      { type: 'L', x, y: b },
      { type: 'Z' },
      { type: 'L', x: r, y: b },
      { type: 'M', x: r, y },
      { type: 'L', x, y: b },
    ],
    fillRule: 'nonzero',
  };
  ctx.backend.drawShape(shape, {
    style: 'stroke',
    shader: { type: 'solid', color: parseColor(SKIPPED_CONTENT_COLOR) },
    opacity: 1,
    stroke: { width: 2 / scale, cap: 'butt', join: 'miter', miterLimit: 4, dash: [], dashOffset: 0 },
  });
}

/** Run by a boxed container after its content: one placeholder over it if part of that content was skipped. */
function markSkipped(ctx: Ctx, box: Rect, world: Matrix): void {
  if (ctx.unmarked) {
    ctx.unmarked = false;
    drawPlaceholder(ctx, box, world);
  }
}

/**
 * Placeholders for the skipped siblings `ids[from..]` that have their own box, so whole artboards don't vanish.
 * Looks at no more than {@link maxSkippedSiblingScan} of them.
 */
function markSkippedSiblings(ctx: Ctx, ids: readonly NodeId[], from: number, parentWorld: Matrix): void {
  const end = Math.min(ids.length, from + maxSkippedSiblingScan);
  for (let i = from; i < end && ctx.placeholders < maxFramePlaceholders; i += 1) {
    const node = getNode(ctx.doc, ids[i] as NodeId);
    if (node === undefined || !node.visible || !(node.opacity > 0)) {
      continue;
    }
    const box = ownBox(node);
    if (box === null) {
      continue;
    }
    const world = multiply(parentWorld, node.transform);
    if (!isRenderableMatrix(world)) {
      continue;
    }
    ctx.backend.save();
    ctx.backend.concat(node.transform);
    drawPlaceholder(ctx, box, world);
    ctx.backend.restore();
  }
}

function drawChildren(ctx: Ctx, ids: readonly NodeId[], world: Matrix, depth: number): void {
  for (let i = 0; i < ids.length; i += 1) {
    if (!drawNode(ctx, ids[i] as NodeId, world, depth)) {
      markSkippedSiblings(ctx, ids, i, world);
      return;
    }
  }
}

/** The layer a container needs, or `null` when it can draw straight into its parent (ADR 0006 §3). */
function containerLayer(ctx: Ctx, node: Node, contentBox: Rect | null): LayerSpec | null {
  const fx = effectsFor(node.effects);
  const blend = blendOf(node);
  if (fx.filter === null && node.opacity >= 1 && blend === 'normal' && !ctx.isolating.has(node.id)) {
    return null;
  }
  return {
    opacity: node.opacity,
    blend,
    filter: fx.filter,
    bounds: contentBox === null ? null : growRect(transformRect(node.transform, contentBox), fx.outset),
  };
}

/** Whether a container's `box` (local), grown by its effects, misses the screen. */
function containerCulled(ctx: Ctx, node: Node, parentWorld: Matrix, world: Matrix, box: Rect): boolean {
  const { outset } = effectsFor(node.effects);
  return isZeroOutset(outset)
    ? culled(ctx, world, box)
    : culled(ctx, parentWorld, growRect(transformRect(node.transform, box), outset));
}

/**
 * Runs `body` inside `save`, an optional layer (opened in the parent's space) and `concat(transform)`.
 * `contentBox` is the layer's local-space box, or `null` for unbounded.
 */
function inContainer(ctx: Ctx, node: Node, contentBox: Rect | null, body: () => void): void {
  const { backend } = ctx;
  const layer = containerLayer(ctx, node, contentBox);
  backend.save();
  if (layer !== null) {
    backend.saveLayer(layer);
  }
  backend.concat(node.transform);
  body();
  if (layer !== null) {
    backend.restore();
  }
  backend.restore();
}

/** The work of clipping to a mask node: only a shape is rasterized; a box clip is free. */
function maskWork(mask: Node | undefined): number {
  const shape = mask === undefined ? null : leafGeometry(mask)?.fill;
  return shape == null ? 0 : shapeWork(shape);
}

function drawGroup(ctx: Ctx, node: Node, world: Matrix, depth: number): boolean {
  const { mask, rest } = once(ctx.splits, node, () => splitMask(node));
  if (!charge(ctx, filterWork(node) + (mask === undefined ? 0 : maskWork(getNode(ctx.doc, mask))))) {
    return false;
  }
  inContainer(ctx, node, null, () => {
    if (mask !== undefined) {
      const maskNode = getNode(ctx.doc, mask);
      const inverse = maskNode === undefined ? null : invert(maskNode.transform);
      if (maskNode === undefined || inverse === null) {
        return;
      }
      ctx.backend.concat(maskNode.transform);
      clipToMask(ctx, maskNode);
      ctx.backend.concat(inverse);
    }
    drawChildren(ctx, rest, world, depth + 1);
  });
  return true;
}

function drawArtboard(
  ctx: Ctx,
  node: Node & { type: 'artboard' },
  parentWorld: Matrix,
  world: Matrix,
  depth: number,
): boolean {
  const box = { x: 0, y: 0, width: node.width, height: node.height };
  // Without clipping, children may overflow the artboard, so only a clipping artboard is culled by its own rect.
  if (node.clipContent && containerCulled(ctx, node, parentWorld, world, box)) {
    return true;
  }
  if (!charge(ctx, node.fills.length + filterWork(node))) {
    return false;
  }
  // An unclipped artboard's children may overflow, so its layer must not be bounded to its rect.
  inContainer(ctx, node, node.clipContent ? box : null, () => {
    const shape: ShapeSpec = { kind: 'rect', width: node.width, height: node.height, radii: [0, 0, 0, 0] };
    for (const fill of node.fills) {
      const paint = fillSpec(fill, box, 1);
      if (paint !== null) {
        ctx.backend.drawShape(shape, paint);
      }
    }
    if (node.clipContent) {
      ctx.backend.clipRect(box);
    }
    drawChildren(ctx, node.children, world, depth + 1);
    markSkipped(ctx, box, world);
  });
  return true;
}

function drawScrollGroup(
  ctx: Ctx,
  node: Node & { type: 'scrollGroup' },
  parentWorld: Matrix,
  world: Matrix,
  depth: number,
): boolean {
  const v = node.viewport;
  if (containerCulled(ctx, node, parentWorld, world, v)) {
    return true;
  }
  if (!charge(ctx, filterWork(node))) {
    return false;
  }
  inContainer(ctx, node, v, () => {
    ctx.backend.clipRect(v);
    drawChildren(ctx, node.children, world, depth + 1);
    markSkipped(ctx, v, world);
  });
  return true;
}

/**
 * The inclusive range of cells whose box can touch `[lo, hi]` along one axis. A pitch of 0 (a zero-size template with
 * no gap) puts every cell on the same spot, so only the last, topmost cell is drawn: drawing all of them would cost
 * `count` times the work for the same picture (#101). A negative or NaN pitch, which only an unvalidated document can
 * give, is treated the same way. Hit testing (`hitRepeatGrid` in hit-test.ts) tests the same cell.
 */
function cellRange(
  lo: number,
  hi: number,
  origin: number,
  size: number,
  pitch: number,
  count: number,
): [number, number] {
  if (!(pitch > 0)) {
    return [count - 1, count - 1];
  }
  return [Math.max(0, Math.ceil((lo - origin - size) / pitch)), Math.min(count - 1, Math.floor((hi - origin) / pitch))];
}

function drawRepeatGrid(
  ctx: Ctx,
  node: Node & { type: 'repeatGrid' },
  parentWorld: Matrix,
  world: Matrix,
  depth: number,
): boolean {
  const box = { x: 0, y: 0, width: node.width, height: node.height };
  const templateId = node.children[0];
  const layout = once(ctx.layouts, node, () => repeatGridLayout(ctx.doc, node));
  const inverse = invert(world);
  if (
    templateId === undefined ||
    layout === null ||
    inverse === null ||
    containerCulled(ctx, node, parentWorld, world, box)
  ) {
    return true;
  }
  if (!charge(ctx, filterWork(node))) {
    return false;
  }
  // The visible area in the grid's own space decides which cells to draw.
  // Grown by the template's effect outset (flipped: a shadow cast to the right comes from a cell on the left).
  const out = effectsFor(ctx.doc.nodes[templateId]?.effects ?? []).outset;
  const seen = transformRect(inverse, ctx.visible);
  const local = {
    x: seen.x - out.right,
    y: seen.y - out.bottom,
    width: seen.width + out.left + out.right,
    height: seen.height + out.top + out.bottom,
  };
  const [c0, c1] = cellRange(local.x, local.x + local.width, layout.x, layout.cellWidth, layout.pitchX, node.columns);
  const [r0, r1] = cellRange(local.y, local.y + local.height, layout.y, layout.cellHeight, layout.pitchY, node.rows);
  inContainer(ctx, node, box, () => {
    ctx.backend.clipRect(box);
    drawCells(ctx, templateId, layout, c0, c1, r0, r1, world, depth);
    markSkipped(ctx, box, world);
  });
  return true;
}

/** The cells in range in row-major order, until the work budget runs out. */
function drawCells(
  ctx: Ctx,
  templateId: NodeId,
  layout: RepeatGridLayout,
  c0: number,
  c1: number,
  r0: number,
  r1: number,
  world: Matrix,
  depth: number,
): void {
  // Without this an empty column range would still loop over every row, visiting nothing.
  if (!(c0 <= c1)) {
    return;
  }
  for (let row = r0; row <= r1; row += 1) {
    for (let col = c0; col <= c1; col += 1) {
      const shift = translate(col * layout.pitchX, row * layout.pitchY);
      ctx.backend.save();
      ctx.backend.concat(shift);
      const drawn = drawNode(ctx, templateId, multiply(world, shift), depth + 1);
      ctx.backend.restore();
      if (!drawn) {
        return;
      }
    }
  }
}

/** Draws a node and its subtree. `false` when the node doesn't fit in the frame's budget, so the caller stops. */
function drawNode(ctx: Ctx, id: NodeId, parentWorld: Matrix, depth: number): boolean {
  if (ctx.incomplete) {
    return refuse(ctx);
  }
  if (!charge(ctx, 1)) {
    return false;
  }
  const node = getNode(ctx.doc, id);
  if (node === undefined || !node.visible || depth > MAX_DEPTH || !(node.opacity > 0)) {
    return true;
  }
  const world = multiply(parentWorld, node.transform);
  // Singular, or so large after nesting that the backend's float32 math would overflow: not drawn.
  if (!isRenderableMatrix(world)) {
    return true;
  }
  switch (node.type) {
    case 'group':
    case 'symbolMaster':
    case 'symbolInstance':
      return drawGroup(ctx, node, world, depth);
    case 'artboard':
      return drawArtboard(ctx, node, parentWorld, world, depth);
    case 'scrollGroup':
      return drawScrollGroup(ctx, node, parentWorld, world, depth);
    case 'repeatGrid':
      return drawRepeatGrid(ctx, node, parentWorld, world, depth);
    case 'booleanGroup':
    case 'text':
    case 'image':
    case 'video':
    case 'lottie':
      return true;
    default:
      return drawLeaf(ctx, node, parentWorld, world);
  }
}

/**
 * Draws one frame of a page: pasteboard, then the nodes bottom first. `doc` may be `null` (just the pasteboard).
 * See ADR 0005 §3 for the walk and ADR 0006 for effects and blend modes. The work is capped at
 * {@link maxFrameWork}: past it the rest is skipped, marked with placeholders where that is cheap, and the
 * result says the frame is incomplete.
 */
export function drawScene(
  backend: DrawBackend,
  doc: BpDocument | null,
  pageId: Id,
  frame: FrameInfo,
  options: DrawSceneOptions = {},
): FrameResult {
  backend.clear(parseColor(PASTEBOARD_COLOR));
  const page = doc?.pages.find((p) => p.id === pageId);
  if (doc === null || page === undefined) {
    return { complete: true, work: 0 };
  }
  const topLeft = screenToDocument(frame.viewport, { x: 0, y: 0 });
  const bottomRight = screenToDocument(frame.viewport, { x: frame.cssWidth, y: frame.cssHeight });
  const pad = 2 / frame.viewport.zoom;
  const visible: Rect = {
    x: topLeft.x - pad,
    y: topLeft.y - pad,
    width: bottomRight.x - topLeft.x + 2 * pad,
    height: bottomRight.y - topLeft.y + 2 * pad,
  };
  backend.save();
  backend.concat(deviceMatrix(frame.viewport, frame.dpr));
  const ctx: Ctx = {
    backend,
    doc,
    visible,
    isolating: isolatingContainers(doc),
    zoom: frame.viewport.zoom,
    maxWork: options.maxWork ?? maxFrameWork,
    work: 0,
    incomplete: false,
    unmarked: false,
    placeholders: 0,
    layouts: new Map(),
    splits: new Map(),
    maskBoxes: new Map(),
  };
  drawChildren(ctx, page.children, IDENTITY_M, 0);
  backend.restore();
  return { complete: !ctx.incomplete, work: ctx.work };
}
