import { solidPaint, validateDocument } from '@bp/model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bounds from '../geometry/bounds';
import { fill, makeDoc, PAGE, RecordingBackend, translateM, type TestDoc } from '../test-helpers';
import type { FrameInfo, PaintSpec, ShapeSpec } from './backend';
import { drawScene, maxFrameNodeVisits, maxFramePlaceholders, type DrawSceneOptions } from './draw-scene';
import { parseColor } from './paint';
import { SKIPPED_CONTENT_COLOR } from './theme';

// The per-frame node-visit budget (#281).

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

describe('frame node-visit budget', () => {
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
      expect(validateDocument(t.doc).ok).toBe(true);
      const backend = new CountingBackend();
      const start = performance.now();
      const result = drawScene(backend, t.doc, PAGE, FRAME);
      expect(performance.now() - start).toBeLessThan(WALL_CLOCK_CEILING_MS);
      expect(result).toEqual({ complete: false, nodeVisits: maxFrameNodeVisits });
      expect(backend.drawn).toBeGreaterThan(0);
      expect(backend.drawn).toBeLessThanOrEqual(maxFrameNodeVisits);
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
      expect(validateDocument(t.doc).ok).toBe(true);
      const backend = new CountingBackend();
      const result = drawScene(backend, t.doc, PAGE, FRAME);
      expect(result).toEqual({ complete: false, nodeVisits: maxFrameNodeVisits });
      expect(backend.drawn).toBeLessThanOrEqual(maxFrameNodeVisits);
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
    const free = run(t, { maxNodeVisits: Infinity });
    expect(capped.backend.calls).toEqual(free.backend.calls);
    expect(capped.marks).toHaveLength(0);
    expect(capped.result).toEqual(free.result);
    expect(capped.result.complete).toBe(true);
    // A budget of exactly the visits needed is still complete; one less is not.
    const needed = capped.result.nodeVisits;
    expect(run(t, { maxNodeVisits: needed }).backend.calls).toEqual(free.backend.calls);
    expect(run(t, { maxNodeVisits: needed - 1 }).result).toEqual({ complete: false, nodeVisits: needed - 1 });
  });

  it('counts every repeat-grid cell as a visit and stops enumerating at the budget', () => {
    // Not a valid document: 10^12 cells, all on one spot or hidden, must still end.
    for (const visible of [true, false]) {
      const t = makeDoc();
      const props = { columns: 1e6, rows: 1e6, width: 1000, height: 800, colGap: 0, rowGap: 0 };
      addGrid(t, 'g', ['rectangle', 'r', { ...rect(0.001), visible }], props);
      const { result } = run(t, { maxNodeVisits: 500 });
      expect(result).toEqual({ complete: false, nodeVisits: 500 });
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
    const { backend, marks, result } = run(t, { maxNodeVisits: 4 });
    expect(result.complete).toBe(false);
    // The grid and three cells.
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
    const { backend, marks, result } = run(t, { maxNodeVisits: 1 });
    expect(result).toEqual({ complete: false, nodeVisits: 1 });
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
    // ab, grid, cell, a: the group and grid are cut off (one mark, on the grid), then the artboard's sibling.
    const { marks } = run(t, { maxNodeVisits: 4 });
    expect(marks).toHaveLength(2);
  });

  it('gets a placeholder-free incomplete frame when nothing cut off has a box', () => {
    const t = makeDoc();
    t.add('group', 'g');
    t.add('rectangle', 'a', rect(), 'g');
    t.add('rectangle', 'b', rect(), 'g');
    const { marks, result } = run(t, { maxNodeVisits: 2 });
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
      expect(result.nodeVisits).toBeGreaterThan(8000 * 5);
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
      expect(result).toEqual({ complete: true, nodeVisits: 1 });
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it('marks a scroll group whose content was cut off', () => {
    const t = makeDoc();
    t.add('scrollGroup', 's', { viewport: { x: 0, y: 0, width: 50, height: 50 } });
    t.add('rectangle', 'a', rect(10), 's');
    t.add('rectangle', 'b', rect(10), 's');
    const { marks } = run(t, { maxNodeVisits: 2 });
    expect(marks).toHaveLength(1);
  });

  it('gives no placeholder to a skipped sibling that would not have been drawn', () => {
    const t = makeDoc();
    t.add('rectangle', 'first', rect());
    t.add('artboard', 'hidden', { width: 50, height: 50, visible: false });
    t.add('artboard', 'transparent', { width: 50, height: 50, opacity: 0 });
    const { marks, result } = run(t, { maxNodeVisits: 1 });
    expect(result.complete).toBe(false);
    expect(marks).toHaveLength(0);
  });

  it('keeps the placeholder 2 screen px wide at any zoom and node scale', () => {
    const t = makeDoc();
    t.add('rectangle', 'first', rect());
    t.add('artboard', 'ab', { width: 50, height: 50, transform: [2, 0, 0, 2, 0, 0] });
    const { marks } = run(t, { maxNodeVisits: 1 }, { ...FRAME, viewport: { zoom: 4, panX: 0, panY: 0 } });
    expect(marks).toHaveLength(1);
    expect(marks[0]?.paint.stroke?.width).toBe(2 / 8);
  });

  it('reports a complete frame with no visits when there is no document or page', () => {
    for (const [doc, page] of [
      [null, PAGE],
      [makeDoc().doc, 'no-such-page'],
    ] as const) {
      const backend = new RecordingBackend();
      expect(drawScene(backend, doc, page, FRAME)).toEqual({ complete: true, nodeVisits: 0 });
      expect(backend.draws).toHaveLength(0);
    }
  });
});
