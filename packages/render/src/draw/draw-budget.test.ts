import { DOCUMENT_LIMITS, solidPaint, validateDocument, type GroupNode, type Node } from '@bp/model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bounds from '../geometry/bounds';
import * as matrix from '../matrix';
import { fill, makeDoc, PAGE, RecordingBackend, translateM, type TestDoc } from '../test-helpers';
import type { FrameInfo, PaintSpec, ShapeSpec } from './backend';
import {
  drawScene,
  maxFrameWork,
  maxFramePlaceholders,
  maxSkippedSiblingScan,
  type DrawSceneOptions,
} from './draw-scene';
import { isolatingContainers } from './isolation';
import { parseColor } from './paint';
import { SKIPPED_CONTENT_COLOR } from './theme';

// The per-frame work budget (#281, #287).

// A backstop against uncounted per-visit work (without the per-frame caches the walk takes minutes), not a
// benchmark: shared CI runners under coverage have taken 2.8 s for a frame that takes 0.55 s on a developer machine.
// What can be counted is asserted exactly instead.
const WALL_CLOCK_CEILING_MS = 10_000;
/** Room for the setup and a frame near the ceiling, so that a slow frame fails on its assertion. */
const SLOW_TEST_TIMEOUT_MS = 60_000;

const FRAME: FrameInfo = { viewport: { zoom: 1, panX: 0, panY: 0 }, dpr: 1, cssWidth: 1000, cssHeight: 800 };
const MARK = parseColor(SKIPPED_CONTENT_COLOR);
const isMark = (p: PaintSpec): boolean => p.shader.type === 'solid' && p.shader.color.every((v, i) => v === MARK[i]);

/** Counts draws without keeping millions of calls, so the timing is the walk's. */
class CountingBackend extends RecordingBackend {
  drawn = 0;
  marks = 0;
  override save(): void {}
  override restore(): void {}
  override concat(): void {}
  override clipRect(): void {}
  override drawShape(_shape: ShapeSpec, paint: PaintSpec): void {
    if (isMark(paint)) {
      this.marks += 1;
    } else {
      this.drawn += 1;
    }
  }
}

function run(t: TestDoc, options?: DrawSceneOptions, frame: FrameInfo = FRAME) {
  const backend = new RecordingBackend();
  const result = drawScene(backend, t.doc, PAGE, frame, options);
  expect(backend.balanced).toBe(true);
  const marks = backend.draws.filter((d) => isMark(d.paint));
  return { backend, result, marks };
}

const rect = (size = 1) => ({ width: size, height: size, fills: fill(), strokes: [] });

/** Adds a repeat grid and its template node, which is a child of the grid only. */
function addGrid(
  t: TestDoc,
  id: string,
  template: [type: 'group' | 'rectangle', id: string, props?: object],
  props: object,
  parent?: string,
): void {
  t.add('repeatGrid', id, { ...props, children: [template[1]] }, parent);
  t.add(template[0], template[1], template[2]);
  t.doc.pages[0]?.children.pop();
}

/** A grid at the origin whose template is the group `cell`; big enough to show every cell. */
function gridOfGroup(t: TestDoc, columns: number, rows: number, parent?: string): void {
  addGrid(t, 'grid', ['group', 'cell'], { columns, rows, width: 1000, height: 800, colGap: 0, rowGap: 0 }, parent);
}

describe('frame work budget', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(
    'cuts off a valid 100 x 100 grid of 1,000 rectangles and reports the frame incomplete',
    () => {
      const t = makeDoc();
      gridOfGroup(t, 100, 100);
      for (let i = 0; i < 1000; i += 1) {
        t.add('rectangle', `r${i}`, rect(8), 'cell');
      }
      expect(validateDocument(t.doc)).toMatchObject({ ok: true });
      const backend = new CountingBackend();
      const start = performance.now();
      const result = drawScene(backend, t.doc, PAGE, FRAME);
      expect(performance.now() - start).toBeLessThan(WALL_CLOCK_CEILING_MS);
      expect(result).toEqual({ complete: false, work: maxFrameWork });
      expect(backend.drawn).toBeGreaterThan(0);
      expect(backend.drawn).toBeLessThanOrEqual(maxFrameWork);
      expect(backend.marks).toBe(1);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it(
    'cuts off a 100 x 50 grid of 2,000 sibling 2 x 1 grids',
    () => {
      const t = makeDoc();
      gridOfGroup(t, 100, 50);
      for (let i = 0; i < 2000; i += 1) {
        const props = { columns: 2, rows: 1, width: 8, height: 4, colGap: 0, rowGap: 0 };
        addGrid(t, `g${i}`, ['rectangle', `r${i}`, rect(4)], props, 'cell');
      }
      expect(validateDocument(t.doc)).toMatchObject({ ok: true });
      const backend = new CountingBackend();
      const result = drawScene(backend, t.doc, PAGE, FRAME);
      expect(result).toEqual({ complete: false, work: maxFrameWork });
      expect(backend.drawn).toBeLessThanOrEqual(maxFrameWork);
      expect(backend.marks).toBeGreaterThan(0);
      expect(backend.marks).toBeLessThanOrEqual(maxFramePlaceholders);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it('draws a document under the budget exactly as with no budget', () => {
    const t = makeDoc();
    t.add('artboard', 'ab', { width: 500, height: 500 });
    gridOfGroup(t, 4, 3, 'ab');
    t.add('rectangle', 'r', rect(8), 'cell');
    t.add('scrollGroup', 's', { viewport: { x: 0, y: 0, width: 50, height: 50 } }, 'ab');
    t.add('rectangle', 'r2', rect(8), 's');
    const capped = run(t);
    const free = run(t, { maxWork: Infinity });
    expect(capped.backend.calls).toEqual(free.backend.calls);
    expect(capped.marks).toHaveLength(0);
    expect(capped.result).toEqual(free.result);
    expect(capped.result.complete).toBe(true);
    // A budget of exactly the visits needed is still complete; one less is not.
    const needed = capped.result.work;
    expect(run(t, { maxWork: needed }).backend.calls).toEqual(free.backend.calls);
    const short = run(t, { maxWork: needed - 1 }).result;
    expect(short.complete).toBe(false);
    expect(short.work).toBeLessThan(needed);
  });

  it('charges every repeat-grid cell for its visit and stops enumerating at the budget', () => {
    // Not a valid document: 10^12 cells, all on one spot or hidden, must still end.
    for (const visible of [true, false]) {
      const t = makeDoc();
      const props = { columns: 1e6, rows: 1e6, width: 1000, height: 800, colGap: 0, rowGap: 0 };
      addGrid(t, 'g', ['rectangle', 'r', { ...rect(0.001), visible }], props);
      const { result } = run(t, { maxWork: 500 });
      expect(result).toEqual({ complete: false, work: 500 });
    }
  });

  it('marks the grid whose cells were cut off with its outline, inside the grid', () => {
    const t = makeDoc();
    addGrid(t, 'g', ['rectangle', 'r', rect(10)], {
      columns: 10,
      rows: 1,
      width: 100,
      height: 10,
      colGap: 0,
      rowGap: 0,
      transform: translateM(5, 6),
    });
    const { backend, marks, result } = run(t, { maxWork: 7 });
    expect(result.complete).toBe(false);
    // The grid (1) and three cells (a visit and a fill each).
    expect(backend.draws).toHaveLength(4);
    expect(marks).toHaveLength(1);
    expect(backend.draws.at(-1)).toBe(marks[0]);
    expect(marks[0]?.shape).toMatchObject({ kind: 'path' });
    expect(marks[0]?.paint.stroke?.width).toBe(2);
  });

  it('marks skipped artboards, no more than the placeholder cap', () => {
    const t = makeDoc();
    for (let i = 0; i < maxFramePlaceholders + 20; i += 1) {
      t.add('artboard', `ab${i}`, {
        width: 5,
        height: 5,
        transform: translateM(i * 10, 0),
        fills: [solidPaint('#ffffffff')],
      });
    }
    // The first artboard: its visit and its fill.
    const { backend, marks, result } = run(t, { maxWork: 2 });
    expect(result).toEqual({ complete: false, work: 2 });
    expect(marks).toHaveLength(maxFramePlaceholders);
    expect(backend.draws).toHaveLength(1 + maxFramePlaceholders);
  });

  it('adds one placeholder per cut-off container, innermost first', () => {
    const t = makeDoc();
    t.add('artboard', 'ab', { width: 500, height: 500, fills: [] });
    gridOfGroup(t, 10, 1, 'ab');
    t.add('rectangle', 'a', rect(10), 'cell');
    t.add('rectangle', 'b', rect(10), 'cell');
    t.add('rectangle', 'after', rect(10), 'ab');
    // ab, grid, cell, a (a visit and a fill): the group and grid are cut off (one mark, on the grid), then the artboard's sibling.
    const { marks } = run(t, { maxWork: 5 });
    expect(marks).toHaveLength(2);
  });

  it('gets a placeholder-free incomplete frame when nothing cut off has a box', () => {
    const t = makeDoc();
    t.add('group', 'g');
    t.add('rectangle', 'a', rect(), 'g');
    t.add('rectangle', 'b', rect(), 'g');
    const { marks, result } = run(t, { maxWork: 3 });
    expect(result.complete).toBe(false);
    expect(marks).toHaveLength(0);
  });

  it(
    'computes a grid template box, a mask box and a mask split once per frame, not once per cell',
    () => {
      const t = makeDoc();
      gridOfGroup(t, 100, 100);
      t.add('rectangle', 'bg', rect(10), 'cell');
      // In every cell: a grid with a large (hidden) template to measure, a large group whose mask can't be
      // inverted, and a mask that is a large group.
      addGrid(t, 'inner', ['group', 'big', { visible: false }], { columns: 1, rows: 1, width: 10, height: 10 }, 'cell');
      t.add('group', 'masked', { maskId: 'm' }, 'cell');
      t.add('group', 'm', { transform: [0, 0, 0, 0, 0, 0] }, 'masked');
      t.add('group', 'clipped', { maskId: 'bigMask' }, 'cell');
      t.add('group', 'bigMask', {}, 'clipped');
      // A text mask: its box is measured from its content, which no other cache keeps.
      t.add('group', 'textMasked', { maskId: 'label' }, 'cell');
      // (Scaled down, so that it doesn't grow the cell.)
      const text = 'long line\n'.repeat(20_000);
      t.add('text', 'label', { text, transform: [1e-5, 0, 0, 1e-5, 0, 0] }, 'textMasked');
      for (let i = 0; i < 20_000; i += 1) {
        t.add('rectangle', `z${i}`, rect(), 'bigMask');
        t.add('rectangle', `x${i}`, rect(), 'big');
      }
      for (let i = 0; i < 20_000; i += 1) {
        t.add('rectangle', `y${i}`, rect(), 'masked');
      }
      // Calls from the walk (the ones `bounds.ts` makes to itself don't go through its exports).
      const layouts = vi.spyOn(bounds, 'repeatGridLayout');
      const containerBoxes = vi.spyOn(bounds, 'boundsInSpace');
      const leafBoxes = vi.spyOn(bounds, 'geometryBox');
      // A mask split filters the group's children.
      const splits = ['masked', 'clipped', 'textMasked'].map((id) => {
        const group = t.doc.nodes[id];
        if (group?.type !== 'group') {
          throw new Error(`not a group: ${id}`);
        }
        return vi.spyOn(group.children, 'filter');
      });
      const start = performance.now();
      const result = drawScene(new CountingBackend(), t.doc, PAGE, FRAME);
      const elapsed = performance.now() - start;
      // 100 x 80 cells are on screen, so uncached work would be done 8,000 times.
      expect(layouts).toHaveBeenCalledTimes(2); // `grid` and `inner`
      expect(containerBoxes).toHaveBeenCalledTimes(1); // `bigMask`
      expect(leafBoxes).toHaveBeenCalledTimes(1); // `label`
      for (const split of splits) {
        expect(split).toHaveBeenCalledTimes(1);
      }
      expect(elapsed).toBeLessThan(WALL_CLOCK_CEILING_MS);
      expect(result.complete).toBe(true);
      expect(result.work).toBeGreaterThan(8000 * 5);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it(
    'skips every row at once when no column of a huge grid is on screen',
    () => {
      const t = makeDoc();
      // The template sits right of the screen; its rows are so thin that all 5 x 10^9 are in view. Looping over them
      // draws nothing, so only the time shows it: a few ms with the guard, over 10 s without.
      addGrid(t, 'g', ['rectangle', 'r', { width: 1, height: 1e-8, transform: translateM(5000, 0) }], {
        columns: 1,
        rows: 5e9,
        width: 10_000,
        height: 800,
        colGap: 0,
        rowGap: 0,
      });
      const start = performance.now();
      const { result } = run(t);
      expect(performance.now() - start).toBeLessThan(5000);
      expect(result).toEqual({ complete: true, work: 1 });
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it('marks a scroll group whose content was cut off', () => {
    const t = makeDoc();
    t.add('scrollGroup', 's', { viewport: { x: 0, y: 0, width: 50, height: 50 } });
    t.add('rectangle', 'a', rect(10), 's');
    t.add('rectangle', 'b', rect(10), 's');
    const { marks } = run(t, { maxWork: 3 });
    expect(marks).toHaveLength(1);
  });

  it('gives no placeholder to a skipped sibling that would not have been drawn', () => {
    const t = makeDoc();
    t.add('rectangle', 'first', rect());
    t.add('artboard', 'hidden', { width: 50, height: 50, visible: false });
    t.add('artboard', 'transparent', { width: 50, height: 50, opacity: 0 });
    const { marks, result } = run(t, { maxWork: 2 });
    expect(result.complete).toBe(false);
    expect(marks).toHaveLength(0);
  });

  it('keeps the placeholder 2 screen px wide at any zoom and node scale', () => {
    const t = makeDoc();
    t.add('rectangle', 'first', rect());
    t.add('artboard', 'ab', { width: 50, height: 50, transform: [2, 0, 0, 2, 0, 0] });
    const { marks } = run(t, { maxWork: 2 }, { ...FRAME, viewport: { zoom: 4, panX: 0, panY: 0 } });
    expect(marks).toHaveLength(1);
    expect(marks[0]?.paint.stroke?.width).toBe(2 / 8);
  });

  it('reports a complete frame with no visits when there is no document or page', () => {
    for (const [doc, page] of [
      [null, PAGE],
      [makeDoc().doc, 'no-such-page'],
    ] as const) {
      const backend = new RecordingBackend();
      expect(drawScene(backend, doc, page, FRAME)).toEqual({ complete: true, work: 0 });
      expect(backend.draws).toHaveLength(0);
    }
  });
});

// What one visit costs (#287): paints and path size.
describe('frame work weighting', () => {
  /** Path data of at most `length` characters inside an 8 x 8 box, ending closed. */
  const pathData = (length: number): string => `M 0 0${' L 8 8 L 0 0'.repeat(Math.floor((length - 7) / 12))} Z`;
  const fills = (count: number) => Array.from({ length: count }, () => solidPaint('#336699ff'));
  const strokes = (count: number) =>
    Array.from({ length: count }, () => ({
      visible: true,
      paint: solidPaint('#000000ff'),
      width: 1,
      align: 'inside' as const,
      cap: 'butt' as const,
      join: 'miter' as const,
      miterLimit: 4,
      dash: [],
      dashOffset: 0,
    }));

  /** Counts every rasterization of a path (draws and clips) and the commands each one walks. */
  class PathCountingBackend extends CountingBackend {
    rasterized = 0;
    commands = 0;
    private count(shape: ShapeSpec): void {
      if (shape.kind === 'path' && shape.commands.length > 100) {
        this.rasterized += 1;
        this.commands += shape.commands.length;
      }
    }
    override clipShape(shape: ShapeSpec): void {
      this.count(shape);
    }
    override drawShape(shape: ShapeSpec, paint: PaintSpec): void {
      this.count(shape);
      super.drawShape(shape, paint);
    }
  }

  function draw(t: TestDoc, options?: DrawSceneOptions) {
    const backend = new PathCountingBackend();
    const result = drawScene(backend, t.doc, PAGE, FRAME, options);
    return { backend, result };
  }

  it.each([1, 100])(
    'bounds the path commands of a valid 100 x 100 grid of one huge path with %i fills',
    (count) => {
      const t = makeDoc();
      const props = { columns: 100, rows: 100, width: 1000, height: 800, colGap: 0, rowGap: 0 };
      t.add('repeatGrid', 'grid', { ...props, children: ['p'] });
      t.add('path', 'p', { d: pathData(DOCUMENT_LIMITS.maxPathDataLength), fills: fills(count), strokes: [] });
      t.doc.pages[0]?.children.pop();
      expect(validateDocument(t.doc)).toMatchObject({ ok: true });
      const { backend, result } = draw(t);
      expect(result.complete).toBe(false);
      expect(result.work).toBeLessThanOrEqual(maxFrameWork);
      // Each unit pays for at most 10 commands. Counting visits alone allowed 10^4 x `count` draws of 349,000.
      expect(backend.commands).toBeLessThanOrEqual(maxFrameWork * 10);
      // One cell with 100 fills is over the budget by itself.
      expect(backend.rasterized > 0).toBe(count === 1);
      expect(backend.marks).toBe(1);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it('charges each fill, and each inside stroke twice for its clip', () => {
    const t = makeDoc();
    t.add('rectangle', 'r', { width: 10, height: 10, fills: fills(100), strokes: strokes(100) });
    expect(validateDocument(t.doc)).toMatchObject({ ok: true });
    // The visit, 100 fills, and 100 clips and draws.
    expect(draw(t).result).toEqual({ complete: true, work: 301 });
  });

  it('draws a leaf only when all of its cost fits', () => {
    const t = makeDoc();
    t.add('rectangle', 'r', { width: 10, height: 10, fills: fills(3), strokes: [] });
    t.add('rectangle', 'later', rect(), undefined);
    expect(draw(t, { maxWork: 6 }).result).toEqual({ complete: true, work: 6 });
    const short = draw(t, { maxWork: 3 });
    // Nothing of the leaf is drawn, and nothing after it even though it would fit.
    expect(short.result).toEqual({ complete: false, work: 1 });
    expect(short.backend.drawn).toBe(0);
  });

  it('charges a culled leaf, or one with nothing to paint, only its visit', () => {
    const t = makeDoc();
    t.add('rectangle', 'away', { width: 10, height: 10, fills: fills(100), transform: translateM(5000, 0) });
    t.add('rectangle', 'bare', { width: 10, height: 10, fills: [], strokes: [] });
    expect(draw(t).result).toEqual({ complete: true, work: 2 });
  });

  it('charges a path one unit more per 10 commands, for each draw', () => {
    const t = makeDoc();
    // `M`, 20 `L`s and `Z`: 22 commands.
    t.add('path', 'p', { d: pathData(127), fills: fills(2), strokes: [] });
    expect(draw(t).result).toEqual({ complete: true, work: 1 + 2 * 3 });
  });

  const dashed = (count: number, dash: number[]) =>
    strokes(count).map((s) => ({ ...s, align: 'center' as const, dash }));

  it.each([
    ['two entries', [1 / 256, 1 / 256]],
    ['64 entries', Array.from({ length: 64 }, () => 1 / 256)],
  ])('charges a dashed stroke one unit more per 10 dashes (%s)', (_name, dash) => {
    const t = makeDoc();
    // A perimeter of 40 and a dash every 1/128: 5,120 dashes.
    t.add('rectangle', 'r', { width: 10, height: 10, fills: [], strokes: dashed(1, dash) });
    expect(draw(t).result).toEqual({ complete: true, work: 1 + 1 + 512 });
  });

  it('cuts off a valid 100 x 100 grid of a small rect with 100 finely dashed strokes', () => {
    const t = makeDoc();
    const props = { columns: 100, rows: 100, width: 1000, height: 800, colGap: 0, rowGap: 0 };
    const template = { width: 10, height: 10, fills: [], strokes: dashed(100, [1 / 256, 1 / 256]) };
    addGrid(t, 'g', ['rectangle', 'r', template], props);
    expect(validateDocument(t.doc)).toMatchObject({ ok: true });
    const { backend, result } = draw(t);
    expect(result.complete).toBe(false);
    expect(result.work).toBeLessThanOrEqual(maxFrameWork);
    expect(backend.drawn).toBeGreaterThan(0);
    expect(backend.drawn * 5_120).toBeLessThanOrEqual(maxFrameWork * 10);
  });

  it('charges nothing extra for dashes so fine that the stroke is drawn solid', () => {
    const t = makeDoc();
    t.add('rectangle', 'r', { width: 10, height: 10, fills: [], strokes: dashed(1, [2e-5, 2e-5]) });
    expect(draw(t).result).toEqual({ complete: true, work: 2 });
  });

  it('charges dashes by the length of a path, not by its box, up to a million dashes', () => {
    const t = makeDoc();
    // 2,002 commands going to and fro inside an 8 x 8 box: few dashes around the box, millions along the path.
    t.add('path', 'p', { d: pathData(12_007), fills: [], strokes: dashed(1, [1 / 256, 1 / 256]) });
    expect(draw(t).result).toEqual({ complete: true, work: 1 + 201 + 100_000 });
  });

  it('refuses rather than passes a cost or a limit that is not a number', () => {
    const t = makeDoc();
    t.add('rectangle', 'r', rect());
    expect(draw(t, { maxWork: NaN }).result).toEqual({ complete: false, work: 0 });
    // Not a valid document: an artboard whose fills have no length.
    const bad = makeDoc();
    bad.add('artboard', 'ab', { width: 50, height: 50, fills: {} as never });
    expect(draw(bad).result).toEqual({ complete: false, work: 1 });
  });

  it('charges an artboard its fills', () => {
    const t = makeDoc();
    t.add('artboard', 'ab', { width: 50, height: 50, fills: fills(5) });
    expect(draw(t).result).toEqual({ complete: true, work: 6 });
    expect(draw(t, { maxWork: 5 }).backend.drawn).toBe(0);
  });

  it('charges 10 for a filter layer and for a background blur', () => {
    const blur = { type: 'objectBlur' as const, visible: true, amount: 4 };
    const glass = { type: 'backgroundBlur' as const, visible: true, amount: 4, brightness: 0, opacity: 1 };
    const t = makeDoc();
    t.add('group', 'g', { effects: [blur] });
    t.add('rectangle', 'a', { ...rect(10), effects: [blur] }, 'g');
    t.add('rectangle', 'b', { ...rect(10), effects: [glass] }, 'g');
    // Group: 1 + 10. `a`: 1 + fill + 10. `b`: 1 + fill + (10 + the clip of its shape).
    expect(draw(t).result).toEqual({ complete: true, work: 11 + 12 + 13 });
  });

  it('charges a path mask for the clip it makes in every cell', () => {
    const t = makeDoc();
    gridOfGroup(t, 100, 100);
    t.add('group', 'masked', { maskId: 'm' }, 'cell');
    t.add('path', 'm', { d: pathData(400_000), fills: fills(1), strokes: [] }, 'masked');
    t.add('rectangle', 'r', rect(8), 'masked');
    expect(validateDocument(t.doc)).toMatchObject({ ok: true });
    const { backend, result } = draw(t, { maxWork: 10_000 });
    expect(result.complete).toBe(false);
    expect(backend.rasterized).toBeGreaterThan(0);
    expect(backend.commands).toBeLessThanOrEqual(10_000 * 10);
  });

  it('refuses everything after the first refusal, even a later node that would fit', () => {
    const t = makeDoc();
    t.add('group', 'g');
    t.add('rectangle', 'big', { width: 10, height: 10, fills: fills(5) }, 'g');
    t.add('rectangle', 'cheap', rect());
    // The group, then `big` (1 + 5) doesn't fit; `cheap` (2) would.
    const short = draw(t, { maxWork: 4 });
    expect(short.result).toEqual({ complete: false, work: 2 });
    expect(short.backend.drawn).toBe(0);
  });

  it('charges 10 for the filter layer of each kind of container', () => {
    const effects = [{ type: 'objectBlur' as const, visible: true, amount: 4 }];
    for (const [type, props] of [
      ['artboard', { width: 50, height: 50, fills: [] }],
      ['scrollGroup', { viewport: { x: 0, y: 0, width: 50, height: 50 } }],
    ] as const) {
      const t = makeDoc();
      t.add(type, 'c', { ...props, effects });
      expect(draw(t).result).toEqual({ complete: true, work: 11 });
      expect(draw(t, { maxWork: 10 }).result.complete).toBe(false);
    }
    const t = makeDoc();
    const props = { columns: 1, rows: 1, width: 100, height: 100, colGap: 0, rowGap: 0 };
    addGrid(t, 'g', ['rectangle', 'r', rect(10)], { ...props, effects });
    // The grid and its filter, then the cell's visit and fill.
    expect(draw(t).result).toEqual({ complete: true, work: 13 });
  });

  it('charges the background blur of a leaf that also needs a layer', () => {
    const glass = { type: 'backgroundBlur' as const, visible: true, amount: 4, brightness: 0, opacity: 1 };
    const blur = { type: 'objectBlur' as const, visible: true, amount: 4 };
    const t = makeDoc();
    t.add('rectangle', 'r', { ...rect(10), effects: [blur, glass] });
    // Visit, fill, filter layer, and the background blur with the clip of its shape.
    expect(draw(t).result).toEqual({ complete: true, work: 1 + 1 + 10 + 11 });
  });
});

describe('skipped siblings after a cut-off (#287)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A group that fits in a budget of 1, `groups` boxless siblings, then an artboard. */
  function cutOff(groups: number): TestDoc {
    const t = makeDoc();
    t.add('group', 'first');
    for (let i = 0; i < groups; i += 1) {
      t.add('group', `g${i}`);
    }
    t.add('artboard', 'ab', { width: 50, height: 50 });
    return t;
  }

  it(`looks at no more than ${maxSkippedSiblingScan} of them for placeholders`, () => {
    // The artboard is the last sibling the search reaches, then the first it doesn't.
    expect(run(cutOff(maxSkippedSiblingScan - 1), { maxWork: 1 }).marks).toHaveLength(1);
    const past = run(cutOff(maxSkippedSiblingScan), { maxWork: 1 });
    expect(past.marks).toHaveLength(0);
    expect(past.result.complete).toBe(false);
  });

  it('computes no matrix for a sibling without its own box', () => {
    const multiply = vi.spyOn(matrix, 'multiply');
    const calls = (groups: number): number => {
      multiply.mockClear();
      run(cutOff(groups), { maxWork: 1 });
      return multiply.mock.calls.length;
    };
    // 99 more boxless siblings to skip, no more matrices.
    expect(calls(100)).toBe(calls(1));
  });
});

describe('unvalidated documents with shared children or cycles (#287)', () => {
  const LEVELS = 40;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Two groups per level, each with both groups of the next level as children: 2^40 paths through 82 nodes. */
  function dag(): TestDoc {
    const t = makeDoc();
    t.add('rectangle', `a${LEVELS}`, { ...rect(10), blendMode: 'multiply' });
    t.add('rectangle', `b${LEVELS}`, rect(20));
    for (let level = LEVELS - 1; level >= 0; level -= 1) {
      for (const side of ['a', 'b']) {
        t.add('group', `${side}${level}`).children.push(`a${level + 1}`, `b${level + 1}`);
      }
    }
    t.doc.pages[0]?.children.splice(0);
    return t;
  }

  /** Counts node lookups, and throws past `limit` so that an unbounded walk fails instead of hanging. */
  function countReads(doc: TestDoc['doc'], limit: number): () => number {
    let reads = 0;
    doc.nodes = new Proxy(doc.nodes, {
      get(target, key) {
        reads += 1;
        if (reads > limit) {
          throw new Error(`more than ${limit} node lookups`);
        }
        return Reflect.get(target, key) as unknown;
      },
    });
    return () => reads;
  }

  it.each([
    ['a small budget', 1000],
    ['the default budget', maxFrameWork],
  ])(
    'finishes drawScene on a DAG used as content, mask and grid template (%s)',
    (_name, maxWork) => {
      const t = dag();
      // A container mask and a grid template are both measured with `boundsInSpace`, outside the budget.
      t.add('group', 'masked', { maskId: 'a0' }).children.push('a0', `b${LEVELS}`);
      const props = { columns: 1, rows: 1, width: 100, height: 100, colGap: 0, rowGap: 0 };
      t.add('repeatGrid', 'grid', { ...props, children: ['b0'] });
      expect(validateDocument(t.doc).ok).toBe(false);
      // One lookup per visit at most, and a few hundred for the walks outside the budget.
      const reads = countReads(t.doc, maxWork + 1000);
      const containerBoxes = vi.spyOn(bounds, 'boundsInSpace');
      const start = performance.now();
      const result = drawScene(new CountingBackend(), t.doc, PAGE, FRAME, { maxWork });
      expect(performance.now() - start).toBeLessThan(WALL_CLOCK_CEILING_MS);
      expect(result.complete).toBe(false);
      expect(result.work).toBeLessThanOrEqual(maxWork);
      expect(reads()).toBeGreaterThan(0);
      expect(containerBoxes).toHaveBeenCalledTimes(1); // the mask
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it('walks each shared node once to find the isolating containers', () => {
    const t = dag();
    t.doc.pages[0]?.children.push('a0', 'b0');
    const reads = countReads(t.doc, 1000);
    const set = isolatingContainers(t.doc);
    // Every group has a blending leaf below it.
    expect(set.size).toBe(2 * LEVELS);
    expect(reads()).toBeLessThan(5 * LEVELS);
  });

  it('measures each shared node once', () => {
    const t = dag();
    const root = t.doc.nodes.a0 as Node;
    const reads = countReads(t.doc, 1000);
    expect(bounds.boundsInSpace(t.doc, root, translateM(0, 0))).toEqual({ x: 0, y: 0, width: 20, height: 20 });
    expect(reads()).toBeLessThan(10 * LEVELS);
  });

  /** `a` contains itself twice and `b`; `b` contains `a` and a rectangle. */
  function cycle(): TestDoc {
    const t = makeDoc();
    t.add('group', 'a');
    t.add('group', 'b', {}, 'a');
    t.add('rectangle', 'r', rect(10), 'b');
    (t.doc.nodes.a as GroupNode).children.push('a', 'a');
    (t.doc.nodes.b as GroupNode).children.push('a');
    return t;
  }

  it('measures a cycle once round', () => {
    const t = cycle();
    const reads = countReads(t.doc, 100);
    const box = bounds.boundsInSpace(t.doc, t.doc.nodes.a as Node, translateM(0, 0));
    expect(box).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    expect(reads()).toBeLessThan(30);
  });

  it('treats a cycle as isolating', () => {
    const t = cycle();
    // Something blends, so the walk runs, though nothing in the cycle does.
    t.add('rectangle', 'm', { ...rect(), blendMode: 'multiply' });
    countReads(t.doc, 100);
    expect([...isolatingContainers(t.doc)].sort()).toEqual(['a', 'b']);
  });

  it(
    'finishes drawScene on a cycle',
    () => {
      const t = cycle();
      countReads(t.doc, maxFrameWork + 1000);
      expect(drawScene(new CountingBackend(), t.doc, PAGE, FRAME).complete).toBe(false);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
