import { createNode, NUMBER_RANGES, sequentialIds, validateDocument } from '@bp/model';
import { sampleDocument } from '@bp/model/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createEditor, type Editor } from '../editor';
import { testRegistry } from '../testing';

const { min, max } = NUMBER_RANGES.coordinate;

/** An editor with rectangles `a`, `b`, … at the given translations, in artboard `n1`. */
function make(...positions: [number, number][]) {
  const editor = createEditor({
    document: sampleDocument(),
    registry: testRegistry(),
    ids: sequentialIds('x'),
    validate: 'every',
  });
  const ids = positions.map(([x, y], i) => {
    const id = String.fromCharCode(97 + i);
    const node = createNode('rectangle', {}, () => id);
    node.transform = [1, 0, 0, 1, x, y];
    expect(editor.dispatch('node.insert', { parentId: 'n1', node }).ok).toBe(true);
    return id;
  });
  return { editor, ids };
}

const positions = (editor: Editor, ids: string[]) =>
  ids.map((id) => editor.getState().document.nodes[id]?.transform.slice(4));

const expectValid = (editor: Editor) => expect(validateDocument(editor.getState().document).ok).toBe(true);

describe('node.move at the edges of the coordinate range (#239)', () => {
  it.each([
    ['past +max in x', [max - 10, 5], [50, 1], [max, 6]],
    ['past +max in y', [5, max - 10], [1, 50], [6, max]],
    ['past -min in x', [min + 10, 5], [-50, 1], [min, 6]],
    ['past -min in y', [5, min + 10], [1, -50], [6, min]],
    ['past both axes', [max - 10, min + 10], [50, -50], [max, min]],
    ['by more than the whole range', [123.25, -7], [1e308, -1e308], [max, min]],
    ['from one edge to past the other', [min, max], [3 * max, -3 * max], [max, min]],
  ] as const)('stops %s', (_, start, [dx, dy], end) => {
    const { editor, ids } = make([...start]);
    expect(editor.dispatch('node.move', { ids, dx, dy })).toEqual({ ok: true, recorded: true });
    expect(positions(editor, ids)).toEqual([end]);
    expectValid(editor);
  });

  it('stops a selection as one block, keeping relative positions', () => {
    const { editor, ids } = make([max - 10, 0], [0, min + 4], [100, 200]);
    expect(editor.dispatch('node.move', { ids, dx: 50, dy: -50 })).toEqual({ ok: true, recorded: true });
    expect(positions(editor, ids)).toEqual([
      [max, -4],
      [10, min],
      [110, 196],
    ]);
    expectValid(editor);
    expect(editor.undo()).toBe(true);
    expect(positions(editor, ids)).toEqual([
      [max - 10, 0],
      [0, min + 4],
      [100, 200],
    ]);
  });

  it('records nothing and keeps redo when both axes are against the wall', () => {
    const { editor, ids } = make([max, 0], [0, min]);
    editor.dispatch('node.rename', { id: 'a', name: 'Box' });
    editor.undo();
    const before = editor.getState();
    expect(editor.dispatch('node.move', { ids, dx: 5, dy: -5 })).toEqual({ ok: true, recorded: false });
    expect(editor.getState()).toBe(before);
    expect(before.canRedo).toBe(true);
  });

  it('records no history entry for a gesture that only pushes into the wall', () => {
    const { editor, ids } = make([max, max]);
    const before = editor.getState();
    editor.beginGesture();
    editor.dispatch('node.move', { ids, dx: 5, dy: 5 });
    editor.endGesture();
    expect(editor.getState().document).toBe(before.document);
    expect(editor.getState().undoLabel).toBe(before.undoLabel);
  });

  it('still moves along the free axis, and away from the wall', () => {
    const { editor, ids } = make([max, 0]);
    editor.dispatch('node.move', { ids, dx: 5, dy: 5 });
    expect(positions(editor, ids)).toEqual([[max, 5]]);
    editor.dispatch('node.move', { ids, dx: -5, dy: 0 });
    expect(positions(editor, ids)).toEqual([[max - 5, 5]]);
  });

  it('lands exactly on the wall from any fractional position, so that pushing again is a no-op', () => {
    const inside = fc.double({ min, max, noNaN: true });
    fc.assert(
      fc.property(inside, inside, fc.boolean(), (a, b, up) => {
        const { editor, ids } = make([a, 0], [b, 0]);
        const dx = up ? 3 * max : -3 * max;
        editor.dispatch('node.move', { ids, dx, dy: 0 });
        expect(positions(editor, ids).map((p) => p?.[0])).toContain(up ? max : min);
        expectValid(editor);
        expect(editor.dispatch('node.move', { ids, dx, dy: 0 })).toEqual({ ok: true, recorded: false });
      }),
      { numRuns: 100 },
    );
  });
});
