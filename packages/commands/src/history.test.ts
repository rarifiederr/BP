import { describe, expect, it } from 'vitest';
import { compactPatches, GesturePatches, History, type HistoryEntry } from './history';
import { emptySelection } from './selection';
import { sampleDocument } from '@bp/model/testing';
import type { Patch } from 'immer';

const sel = emptySelection(sampleDocument());
const entry = (id: number, ops = 1): HistoryEntry => ({
  id,
  label: `E${id}`,
  patches: Array.from({ length: ops }, () => ({ op: 'replace', path: ['a'], value: 1 }) as Patch),
  inversePatches: [],
  selectionBefore: sel,
  selectionAfter: sel,
});

describe('History', () => {
  it('evicts the oldest entries over maxEntries and tracks cost', () => {
    const h = new History({ maxEntries: 2, maxPatchOps: Infinity });
    [1, 2, 3].forEach((i) => h.push(entry(i)));
    expect([h.undoSize, h.totalCost, h.undoTop?.id]).toEqual([2, 2, 3]);
    h.popUndo();
    expect([h.redoSize, h.redoTop?.id, h.undoTop?.id]).toEqual([1, 3, 2]);
    h.push(entry(4));
    expect([h.redoSize, h.totalCost]).toEqual([0, 2]);
    expect(h.popRedo()).toBeUndefined();
    h.clear();
    expect([h.undoSize, h.totalCost, h.popUndo()]).toEqual([0, 0, undefined]);
  });

  it('evicts by cost but keeps the newest entry', () => {
    const h = new History({ maxEntries: Infinity, maxPatchOps: 3 });
    h.push(entry(1, 2));
    h.push(entry(2, 2));
    expect([h.undoSize, h.undoTop?.id]).toEqual([1, 2]);
    h.push(entry(3, 10));
    expect([h.undoSize, h.undoTop?.id]).toEqual([1, 3]);
  });
});

describe('compactPatches', () => {
  const r = (path: (string | number)[], value: unknown): Patch => ({ op: 'replace', path, value });
  it('keeps the last forward and the earliest inverse per path', () => {
    const out = compactPatches([r(['a'], 1), r(['a'], 2), r(['b'], 5)], [r(['b'], 0), r(['a'], 1), r(['a'], 0)]);
    expect(out.patches).toEqual([r(['a'], 2), r(['b'], 5)]);
    expect(out.inversePatches).toEqual([r(['b'], 0), r(['a'], 0)]);
  });
  it('leaves non-replace ops, prefixes and empty input alone', () => {
    const add: Patch = { op: 'add', path: ['a'], value: 1 };
    expect(compactPatches([add], [r(['a'], 0)]).patches).toEqual([add]);
    const p = [r(['a'], 1), r(['a', 0], 1)];
    expect(compactPatches(p, []).patches).toBe(p);
    expect(compactPatches([], []).patches).toEqual([]);
  });

  const add: Patch = { op: 'add', path: ['list', 0], value: 'new' };
  const remove: Patch = { op: 'remove', path: ['list', 0] };

  it('compacts the replace runs on each side of an add or remove, never across it', () => {
    for (const barrier of [add, remove]) {
      const ops = [r(['list', 0], 1), r(['list', 0], 2), barrier, r(['list', 0], 3), r(['list', 0], 4)];
      const out = compactPatches(ops, ops);
      expect(out.patches).toEqual([r(['list', 0], 2), barrier, r(['list', 0], 4)]);
      expect(out.inversePatches).toEqual([r(['list', 0], 2), barrier, r(['list', 0], 4)]);
    }
  });

  it('ends a run between a path and a strict prefix of it, in either order', () => {
    for (const [first, second] of [
      [['a'], ['a', 'b']],
      [['a', 'b'], ['a']],
      [['a'], []],
      [[], ['a']],
    ] as const) {
      const ops = [r([...first], 1), r([...first], 2), r([...second], 3), r([...second], 4)];
      expect(compactPatches(ops, []).patches).toEqual([r([...first], 2), r([...second], 4)]);
      const alternating = [r([...first], 1), r([...second], 2), r([...first], 3)];
      expect(compactPatches(alternating, []).patches).toBe(alternating);
    }
  });

  it('does not move a replace across a replace of length', () => {
    const ops = [r(['list', 2], 'a'), r(['list', 'length'], 1), r(['list', 'length'], 3), r(['list', 2], 'b')];
    const out = compactPatches(ops, ops);
    expect(out.patches).toBe(ops);
    expect(out.inversePatches).toBe(ops);
  });
});

describe('GesturePatches', () => {
  const r = (path: (string | number)[], value: unknown) => ({ op: 'replace' as const, path, value });
  const add = (path: (string | number)[], value: unknown) => ({ op: 'add' as const, path, value });

  it('lists inverse patches newest addition first, keeping the order within each', () => {
    const g = new GesturePatches(Infinity);
    g.add([add(['a'], 1)], [r(['a'], 1), r(['a'], 2)]);
    g.add([add(['b'], 1)], [r(['b'], 3), r(['b'], 4)]);
    expect(g.inverse().map((p) => p.value)).toEqual([3, 4, 1, 2]);
  });

  it('stays bounded over many replaces of the same paths', () => {
    const g = new GesturePatches(Infinity);
    for (let i = 0; i < 10_000; i++) {
      g.add([r(['a'], i + 1)], [r(['a'], i)]);
      expect(g.inverse().length).toBeLessThanOrEqual(513);
    }
    expect(g.compacted()).toEqual({ patches: [r(['a'], 10_000)], inversePatches: [r(['a'], 0)] });
  });

  it('stays bounded when an add is followed by many replaces', () => {
    const g = new GesturePatches(100, { compactFloor: 8 });
    const remove: Patch = { op: 'remove', path: ['a'] };
    expect(g.add([add(['a'], 0)], [remove])).toBe(true);
    for (let i = 0; i < 1000; i++) {
      expect(g.add([r(['a'], i + 1)], [r(['a'], i)])).toBe(true);
      expect(g.inverse().length).toBeLessThanOrEqual(5);
    }
    expect(g.compacted()).toEqual({
      patches: [add(['a'], 0), r(['a'], 1000)],
      inversePatches: [r(['a'], 0), remove],
    });
  });

  it('rejects a compaction floor that is not a positive integer', () => {
    for (const compactFloor of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => new GesturePatches(10, { compactFloor })).toThrow(RangeError);
    }
  });

  it('refuses an addition over the cap without changing anything, then accepts one that fits', () => {
    const g = new GesturePatches(4);
    expect(g.add([add(['a'], 1)], [r(['a'], 0)])).toBe(true);
    expect(g.add([add(['b'], 1), add(['c'], 1)], [r(['b'], 0), r(['c'], 0)])).toBe(false);
    expect(g.inverse()).toEqual([r(['a'], 0)]);
    expect(g.add([add(['d'], 1)], [r(['d'], 0)])).toBe(true);
    expect(g.inverse()).toEqual([r(['d'], 0), r(['a'], 0)]);
  });

  it('takes an addition too large to spread into a function call', () => {
    const g = new GesturePatches(Infinity);
    const many = Array.from({ length: 300_000 }, (_, i) => add(['a', i], i));
    expect(g.add(many, many)).toBe(true);
    expect(g.inverse()).toHaveLength(300_000);
  });
});
