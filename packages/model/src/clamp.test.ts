import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { clampTo, inRange, NUMBER_RANGES, type NumberRange } from './index';

const { coordinate, fontSize, positiveLength, polygonSides, byteLength, runLength } = NUMBER_RANGES;

describe('clampTo', () => {
  it('keeps a value in range, bounds included', () => {
    for (const v of [coordinate.min, -0.5, 0, 12.25, coordinate.max]) {
      expect(clampTo(coordinate, v)).toBe(v);
    }
  });

  it('gives the bound for a value past it, ±Infinity included', () => {
    for (const v of [coordinate.max + 1, 1e308, Infinity]) {
      expect(clampTo(coordinate, v)).toBe(coordinate.max);
    }
    for (const v of [coordinate.min - 1, -1e308, -Infinity]) {
      expect(clampTo(coordinate, v)).toBe(coordinate.min);
    }
  });

  it('treats NaN as 0, then clamps', () => {
    expect(clampTo(coordinate, NaN)).toBe(0);
    expect(clampTo({ min: 5, max: 9 }, NaN)).toBe(5);
    expect(clampTo({ min: -9, max: -5 }, NaN)).toBe(-5);
    expect(clampTo(fontSize, NaN)).toBe(Number.MIN_VALUE);
  });

  it('gives the smallest float above an exclusive min', () => {
    for (const v of [0, -0, -1, -Infinity]) {
      expect(clampTo(positiveLength, v)).toBe(Number.MIN_VALUE);
    }
    expect(clampTo(fontSize, 12)).toBe(12);
    expect(clampTo(fontSize, 1e9)).toBe(fontSize.max);
    expect(clampTo({ min: 1, max: 2, exclusiveMin: true }, 1)).toBe(1 + Number.EPSILON);
    expect(clampTo({ min: -1, max: 2, exclusiveMin: true }, -1)).toBe(-1 + Number.EPSILON / 2);
  });

  it('rounds to an integer inside an int range', () => {
    expect(clampTo(polygonSides, 5.4)).toBe(5);
    expect(clampTo(polygonSides, 5.5)).toBe(6);
    expect(clampTo(polygonSides, 2.9)).toBe(3);
    expect(clampTo(polygonSides, -Infinity)).toBe(3);
    expect(clampTo(polygonSides, 100.4)).toBe(100);
    expect(clampTo(polygonSides, NaN)).toBe(3);
    expect(clampTo(runLength, 0)).toBe(1);
    expect(clampTo(byteLength, -0.4)).toBe(0);
    expect(clampTo({ min: 0.5, max: 9.5, int: true }, 0)).toBe(1);
    expect(clampTo({ min: 0.5, max: 9.5, int: true }, 100)).toBe(9);
    expect(clampTo({ min: 0, max: 9, int: true, exclusiveMin: true }, 0)).toBe(1);
  });

  it('always gives a value in range, for every named range', () => {
    for (const range of Object.values<NumberRange>(NUMBER_RANGES)) {
      fc.assert(
        fc.property(fc.double(), (v) => {
          const out = clampTo(range, v);
          expect(inRange(out, range)).toBe(true);
          expect(range.int !== true || Number.isInteger(out)).toBe(true);
        }),
        { numRuns: 200 },
      );
    }
  });
});
