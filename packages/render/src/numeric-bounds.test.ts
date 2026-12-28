import { describe, expect, it } from 'vitest';
import { drawScene } from './draw/draw-scene';
import type { FrameInfo } from './draw/backend';
import { buildParentIndex, localBounds, worldBounds } from './geometry/bounds';
import { hitTest } from './hit-test';
import { fill, makeDoc, PAGE, RecordingBackend, stroke } from './test-helpers';

const FRAME: FrameInfo = { viewport: { zoom: 1, panX: 0, panY: 0 }, dpr: 1, cssWidth: 1000, cssHeight: 800 };
const DEPTH = 100;

/** `DEPTH` nested groups, each scaled by 1e4 (the schema's limit), around a 1e7 dashed rectangle. */
function nestedScales() {
  const t = makeDoc();
  let parent: string | undefined;
  for (let i = 0; i < DEPTH; i += 1) {
    t.add('group', `g${i}`, { transform: [1e4, 0, 0, 1e4, 0, 0] }, parent);
    parent = `g${i}`;
  }
  t.add(
    'rectangle',
    'leaf',
    { width: 1e7, height: 1e7, fills: fill(), strokes: [{ ...stroke(1), dash: [1, 1] }] },
    parent,
  );
  return t;
}

/** Every number anywhere in `value`. */
function numbersIn(value: unknown, out: number[] = []): number[] {
  if (typeof value === 'number') {
    out.push(value);
  } else if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    for (const v of Array.from(value as ArrayLike<unknown>)) {
      numbersIn(v, out);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) {
      numbersIn(v, out);
    }
  }
  return out;
}

describe('100 nested groups each scaled by 1e4 (#82)', () => {
  it('draw without throwing, and the backend never sees a non-finite number', () => {
    const t = nestedScales();
    const backend = new RecordingBackend();
    expect(() => drawScene(backend, t.doc, PAGE, FRAME)).not.toThrow();
    expect(backend.balanced).toBe(true);
    expect(numbersIn(backend.calls).filter((n) => !Number.isFinite(n))).toEqual([]);
    // The leaf's world matrix is far beyond MAX_WORLD_ENTRY, so it isn't drawn.
    expect(backend.draws).toEqual([]);
  });

  it('have null bounds, not NaN', () => {
    const t = nestedScales();
    const parents = buildParentIndex(t.doc);
    expect(worldBounds(t.doc, parents, 'leaf')).toBeNull();
    expect(worldBounds(t.doc, parents, 'g0')).toBeNull();
    expect(localBounds(t.doc, 'g0')).toBeNull();
    // In the local space of g97, two scaled groups above the leaf, it is still measurable: 1e4^2 × 1e7 = 1e15.
    const shallow = localBounds(t.doc, `g${DEPTH - 3}`);
    expect(shallow?.width).toBeGreaterThanOrEqual(1e15);
    expect(numbersIn(shallow).every(Number.isFinite)).toBe(true);
  });

  it('are never hit', () => {
    const t = nestedScales();
    for (const point of [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 500, y: 400 },
    ]) {
      expect(hitTest(t.doc, PAGE, point, { zoom: 1 })).toBeNull();
    }
  });

  it('still draw and hit a shallow nest within the world limit', () => {
    const t = makeDoc();
    t.add('group', 'g0', { transform: [1e4, 0, 0, 1e4, 0, 0] });
    t.add('group', 'g1', { transform: [1e4, 0, 0, 1e4, 0, 0] }, 'g0');
    t.add('rectangle', 'leaf', { width: 1, height: 1, fills: fill(), strokes: [] }, 'g1');
    const backend = new RecordingBackend();
    drawScene(backend, t.doc, PAGE, FRAME);
    expect(backend.draws).toHaveLength(1);
    expect(hitTest(t.doc, PAGE, { x: 5e7, y: 5e7 }, { zoom: 1 })?.id).toBe('leaf');
  });
});
