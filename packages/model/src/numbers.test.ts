/// <reference types="vite/client" />
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { findLimitViolation } from './check-limits';
import { solidPaint } from './factories';
import {
  AngleSchema,
  CoordinateSchema,
  describe as describeValue,
  DOCUMENT_LIMITS,
  DocumentSchema,
  LengthSchema,
  MatrixLinearSchema,
  NodeSchema,
  NUMBER_LIMITS,
  NUMBER_RANGES,
  PositiveLengthSchema,
  rangeMessage,
  SecondsSchema,
  UnitSchema,
  type NumberRange,
  type NumberRangeName,
} from './schema';
import { deserialize } from './serialize';
import { arbInRange, sampleDocument } from './testing';
import { checkDocumentLimits, toPointer, validateDocument } from './validate';

type Raw = any;

afterEach(() => vi.restoreAllMocks());

// A deep copy without shared objects: the sample uses `DEFAULT_CHARACTER_STYLE` in several places.
const sample = (): Raw => JSON.parse(JSON.stringify(sampleDocument()));
const node = (d: Raw, id: string): Raw => d.nodes[id];
const rect = (d: Raw): Raw => node(d, 'n2');
const stroke = (d: Raw): Raw =>
  (rect(d).strokes[0] ??= {
    visible: true,
    paint: solidPaint('#000000ff'),
    width: 1,
    align: 'center',
    cap: 'butt',
    join: 'miter',
    miterLimit: 4,
    dash: [2, 2],
    dashOffset: 0,
  });
const backgroundBlur = (d: Raw): Raw =>
  (rect(d).effects[1] ??= { type: 'backgroundBlur', visible: true, amount: 4, brightness: 0, opacity: 1 });
const runStyle = (d: Raw): Raw => node(d, 'n5').runs[0].style;

/** Just outside the range: above the maximum and below the minimum (the minimum itself when it is excluded). */
function outside(range: NumberRange): number[] {
  const above = range.int === true ? range.max + 1 : range.max * (1 + 1e-12);
  const below =
    range.exclusiveMin === true
      ? range.min
      : range.int === true
        ? range.min - 1
        : range.min - Math.max(Math.abs(range.min) * 1e-12, Number.MIN_VALUE);
  return [above, below, 1e308, -1e308];
}

/** Inside the range: both bounds (the minimum only when it is included). */
const inside = (range: NumberRange): number[] =>
  range.exclusiveMin === true
    ? [range.max, range.int === true ? range.min + 1 : Number.MIN_VALUE]
    : [range.max, range.min];

interface Row {
  range: NumberRangeName;
  path: (string | number)[];
  set(doc: Raw, value: number): void;
}

const rows: Row[] = [
  { range: 'coordinate', path: ['nodes', 'n2', 'transform', 4], set: (d, v) => (rect(d).transform[4] = v) },
  { range: 'coordinate', path: ['nodes', 'n7', 'x2'], set: (d, v) => (node(d, 'n7').x2 = v) },
  { range: 'coordinate', path: ['nodes', 'n2', 'fills', 0, 'end', 1], set: (d, v) => (rect(d).fills[0].end[1] = v) },
  { range: 'coordinate', path: ['nodes', 'n2', 'effects', 0, 'x'], set: (d, v) => (rect(d).effects[0].x = v) },
  { range: 'coordinate', path: ['nodes', 'n4', 'transform3d', 'z'], set: (d, v) => (node(d, 'n4').transform3d.z = v) },
  {
    range: 'coordinate',
    path: ['nodes', 'n3', 'layout', 'stack', 'spacing'],
    set: (d, v) => (node(d, 'n3').layout.stack.spacing = v),
  },
  {
    range: 'coordinate',
    path: ['nodes', 'n2', 'strokes', 0, 'dashOffset'],
    set: (d, v) => (stroke(d).dashOffset = v),
  },
  {
    range: 'coordinate',
    path: ['pages', 0, 'guides', 0, 'position'],
    set: (d, v) => (d.pages[0].guides[0].position = v),
  },
  { range: 'length', path: ['nodes', 'n2', 'width'], set: (d, v) => (rect(d).width = v) },
  { range: 'length', path: ['nodes', 'n2', 'cornerRadius', 2], set: (d, v) => (rect(d).cornerRadius[2] = v) },
  { range: 'length', path: ['nodes', 'n9', 'cornerRadius'], set: (d, v) => (node(d, 'n9').cornerRadius = v) },
  { range: 'length', path: ['nodes', 'n5', 'frame', 'width'], set: (d, v) => (node(d, 'n5').frame.width = v) },
  { range: 'length', path: ['nodes', 'n2', 'strokes', 0, 'width'], set: (d, v) => (stroke(d).width = v) },
  { range: 'length', path: ['nodes', 'n2', 'strokes', 0, 'dash', 1], set: (d, v) => (stroke(d).dash = [2, v]) },
  {
    range: 'length',
    path: ['gridDefaults', 'layout', 'margins', 'left'],
    set: (d, v) => (d.gridDefaults.layout.margins.left = v),
  },
  {
    range: 'positiveLength',
    path: ['nodes', 'n1', 'viewportHeight'],
    set: (d, v) => (node(d, 'n1').viewportHeight = v),
  },
  { range: 'matrixLinear', path: ['nodes', 'n2', 'transform', 0], set: (d, v) => (rect(d).transform[0] = v) },
  { range: 'matrixLinear', path: ['nodes', 'n2', 'transform', 3], set: (d, v) => (rect(d).transform[3] = v) },
  {
    range: 'angle',
    path: ['nodes', 'n4', 'transform3d', 'rotateX'],
    set: (d, v) => (node(d, 'n4').transform3d.rotateX = v),
  },
  {
    range: 'angle',
    path: ['nodes', 'n2', 'fills', 0, 'angle'],
    set: (d, v) => (rect(d).fills[0] = { type: 'angular', visible: true, center: [0.5, 0.5], angle: v, stops: [] }),
  },
  {
    range: 'seconds',
    path: ['nodes', 'n2', 'interactions', 0, 'action', 'duration'],
    set: (d, v) => (rect(d).interactions[0].action.duration = v),
  },
  {
    range: 'seconds',
    path: ['nodes', 'n2', 'interactions', 0, 'trigger', 'delay'],
    set: (d, v) => (rect(d).interactions[0].trigger = { type: 'time', delay: v }),
  },
  { range: 'unit', path: ['nodes', 'n2', 'opacity'], set: (d, v) => (rect(d).opacity = v) },
  {
    range: 'unit',
    path: ['nodes', 'n2', 'fills', 0, 'stops', 1, 'offset'],
    set: (d, v) => (rect(d).fills[0].stops[1].offset = v),
  },
  {
    range: 'squareGridSize',
    path: ['gridDefaults', 'square', 'size'],
    set: (d, v) => (d.gridDefaults.square.size = v),
  },
  { range: 'blur', path: ['nodes', 'n2', 'effects', 0, 'blur'], set: (d, v) => (rect(d).effects[0].blur = v) },
  { range: 'blur', path: ['nodes', 'n2', 'effects', 1, 'amount'], set: (d, v) => (backgroundBlur(d).amount = v) },
  {
    range: 'brightness',
    path: ['nodes', 'n2', 'effects', 1, 'brightness'],
    set: (d, v) => (backgroundBlur(d).brightness = v),
  },
  { range: 'miterLimit', path: ['nodes', 'n2', 'strokes', 0, 'miterLimit'], set: (d, v) => (stroke(d).miterLimit = v) },
  {
    range: 'fontSize',
    path: ['nodes', 'n5', 'runs', 0, 'style', 'fontSize'],
    set: (d, v) => (runStyle(d).fontSize = v),
  },
  {
    range: 'letterSpacing',
    path: ['nodes', 'n5', 'runs', 0, 'style', 'letterSpacing'],
    set: (d, v) => (runStyle(d).letterSpacing = v),
  },
  {
    range: 'gridColumns',
    path: ['gridDefaults', 'layout', 'columns'],
    set: (d, v) => (d.gridDefaults.layout.columns = v),
  },
  { range: 'gridCount', path: ['nodes', 'n18', 'rows'], set: (d, v) => (node(d, 'n18').rows = v) },
  { range: 'polygonSides', path: ['nodes', 'n9', 'sides'], set: (d, v) => (node(d, 'n9').sides = v) },
  { range: 'runLength', path: ['nodes', 'n5', 'runs', 0, 'length'], set: (d, v) => (node(d, 'n5').runs[0].length = v) },
  {
    range: 'byteLength',
    path: ['resources', 'a'.repeat(64), 'byteLength'],
    set: (d, v) => (d.resources['a'.repeat(64)].byteLength = v),
  },
];

describe('NUMBER_LIMITS', () => {
  it('is frozen and has the values of ADR 0002', () => {
    expect(Object.isFrozen(NUMBER_LIMITS)).toBe(true);
    expect(Object.isFrozen(NUMBER_RANGES)).toBe(true);
    expect(NUMBER_LIMITS).toEqual({
      maxCoordinate: 1e7,
      maxMatrixLinear: 1e4,
      maxAngle: 360,
      maxSeconds: 3600,
      maxBlur: 1000,
      maxBrightness: 100,
      maxMiterLimit: 100,
      maxFontSize: 1e4,
      maxLetterSpacing: 1e4,
      maxGridColumns: 100,
      maxGridCount: 1000,
      maxGridCells: 10_000,
      maxPolygonSides: 100,
    });
  });

  it('has a test row for every range', () => {
    expect([...new Set(rows.map((r) => r.range))].sort()).toEqual(Object.keys(NUMBER_RANGES).sort());
  });
});

describe.each(rows)('$range at $path', (row) => {
  const range: NumberRange = NUMBER_RANGES[row.range];

  it.each(inside(range))('accepts %d', (value) => {
    const doc = sample();
    row.set(doc, value);
    const result = validateDocument(doc);
    // Some bounds break a cross-field rule (run lengths, viewportHeight < height); the shape is what's tested here.
    expect(result.ok ? 'ok' : result.kind).not.toBe('schema');
    expect(checkDocumentLimits(doc)).toBeNull();
  });

  it.each(outside(range))('rejects %d as out_of_range', (value) => {
    const doc = sample();
    row.set(doc, value);
    const issue = {
      path: toPointer(row.path),
      code: 'out_of_range',
      message: rangeMessage(range, describeValue(value)),
    };
    expect(validateDocument(doc)).toEqual({ ok: false, kind: 'schema', issues: [issue] });
    expect(checkDocumentLimits(doc)).toEqual(issue);
  });
});

describe('named number schemas', () => {
  it.each([
    [CoordinateSchema, -1e7, 1e7],
    [LengthSchema, 0, 1e7],
    [MatrixLinearSchema, -1e4, 1e4],
    [AngleSchema, -360, 360],
    [SecondsSchema, 0, 3600],
    [UnitSchema, 0, 1],
  ] as const)('%# accepts its bounds and rejects just outside them', (schema, min, max) => {
    expect(schema.safeParse(min).success).toBe(true);
    expect(schema.safeParse(max).success).toBe(true);
    const above = max * (1 + 1e-12);
    expect(schema.safeParse(above).error?.issues[0]?.message).toBe(
      `expected a number from ${min} to ${max}, got ${above}`,
    );
    expect(schema.safeParse(min - Math.max(Math.abs(min) * 1e-12, Number.MIN_VALUE)).success).toBe(false);
    expect(schema.safeParse(Number.NaN).success).toBe(false);
  });

  it('says "above" for an exclusive minimum', () => {
    expect(PositiveLengthSchema.safeParse(Number.MIN_VALUE).success).toBe(true);
    expect(PositiveLengthSchema.safeParse(0).error?.issues[0]?.message).toBe(
      'expected a number above 0 and at most 10000000, got 0',
    );
  });
});

describe('a document with 1e308 values', () => {
  const doc = (): Raw => {
    const d = sample();
    rect(d).width = 1e308;
    rect(d).transform[1] = 1e308;
    rect(d).effects[0].x = 1e308;
    return d;
  };
  const expected = [
    ['/nodes/n2/transform/1', 'out_of_range'],
    ['/nodes/n2/effects/0/x', 'out_of_range'],
    ['/nodes/n2/width', 'out_of_range'],
  ];

  it('is rejected by validateDocument with one issue per value', () => {
    const result = validateDocument(doc());
    expect(result.ok ? [] : result.issues.map((i) => [i.path, i.code])).toEqual(expect.arrayContaining(expected));
    expect(result.ok ? [] : result.issues).toHaveLength(3);
  });

  it('is rejected by deserialize as a schema error, without a RangeError', () => {
    const result = deserialize(JSON.stringify(doc()));
    expect(result.ok).toBe(false);
    const error: Raw = !result.ok && result.error;
    expect(error.kind).toBe('schema');
    expect(error.issues.map((i: Raw) => [i.path, i.code])).toEqual(expect.arrayContaining(expected));
    expect(error.issues[0].message).toMatch(/got 1e\+308$/);
  });
});

describe('path data numbers', () => {
  const withPath = (d: string): Raw => {
    const doc = sample();
    node(doc, 'n10').d = d;
    return doc;
  };

  it.each(['M 10000000 0', 'M -10000000 0 L 0 1e7 C 1 2 3 4 5 -9999999.5 Z', 'M 1e-400 0'])('accepts %j', (d) => {
    const doc = withPath(d);
    expect(validateDocument(doc).ok).toBe(true);
    expect(checkDocumentLimits(doc)).toBeNull();
  });

  it.each([
    ['M 10000001 0', '10000001'],
    ['M 1e400 0', '1e400'],
    ['M 0 0 L 0 -2e7', '-2e7'],
    ['M 0 0 C 1 2 3 4 5 ' + '9'.repeat(50), '9'.repeat(40) + '…'],
  ])('rejects %j as out_of_range', (d, got) => {
    const doc = withPath(d);
    const issue = {
      path: '/nodes/n10/d',
      code: 'out_of_range',
      message: `expected a number from -10000000 to 10000000, got ${got}`,
    };
    expect(validateDocument(doc)).toEqual({ ok: false, kind: 'schema', issues: [issue] });
    expect(checkDocumentLimits(doc)).toEqual(issue);
  });

  it('reports a malformed path as invalid_format, not its numbers', () => {
    const result = validateDocument(withPath('M 1e400 0 x'));
    expect(result.ok ? [] : result.issues.map((i) => i.code)).toEqual(['invalid_format']);
    expect(checkDocumentLimits(withPath('M 1e400 0 x'))).toBeNull();
  });
});

describe('the one-table rule', () => {
  it('gives every number and integer of the JSON Schema finite bounds from the tables', () => {
    const allowed = new Set<number>([0, 1, 3, DOCUMENT_LIMITS.maxTextLength]);
    for (const v of Object.values(NUMBER_LIMITS)) {
      allowed.add(v);
      allowed.add(-v);
    }
    const problems: string[] = [];
    const walk = (s: Raw, at: string): void => {
      if (typeof s !== 'object' || s === null) {
        return;
      }
      if ((s.type === 'number' || s.type === 'integer') && s.const === undefined) {
        const low = s.minimum ?? s.exclusiveMinimum;
        const ok = (v: unknown) =>
          typeof v === 'number' &&
          Number.isFinite(v) &&
          (allowed.has(v) || (s.type === 'integer' && v === Number.MAX_SAFE_INTEGER));
        if (!ok(low) || !ok(s.maximum)) {
          problems.push(`${at}: ${JSON.stringify(s)}`);
        }
      }
      for (const [key, value] of Object.entries(s)) {
        walk(value, `${at}/${key}`);
      }
    };
    const schema = z.toJSONSchema(DocumentSchema);
    walk(schema, '');
    expect(problems).toEqual([]);
    // The walk saw numbers at all (the schema version, a `const`, has no range).
    expect(JSON.stringify(schema)).toContain('"maximum":10000000');
  });
});

describe('the limit walker and the schema agree on every number (drift)', () => {
  const fixtures = import.meta.glob<string>('../fixtures/v*/*.json', { eager: true, query: '?raw', import: 'default' });

  /** Paths of every number in `value`, except the schema version (a literal). */
  function numberPaths(value: unknown, path: (string | number)[] = [], out: (string | number)[][] = []) {
    if (typeof value === 'number') {
      if (path.join('/') !== 'schemaVersion') {
        out.push(path);
      }
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => numberPaths(v, [...path, i], out));
    } else if (typeof value === 'object' && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        numberPaths(v, [...path, k], out);
      }
    }
    return out;
  }
  const setAt = (doc: Raw, path: (string | number)[], value: number): void => {
    const parent = path.slice(0, -1).reduce((o: Raw, k) => o[k], doc);
    parent[path[path.length - 1] as string | number] = value;
  };
  /** The range zod reports for the number at `path`, read back from its message. */
  function zodRange(json: string, path: (string | number)[]): NumberRange {
    const doc = JSON.parse(json);
    setAt(doc, path, 1e308);
    const result = validateDocument(doc);
    const message = result.ok ? '' : (result.issues[0]?.message ?? '');
    const match = /^expected a number (from|above) (-?\d+) (?:to|and at most) (-?\d+),/.exec(message);
    if (match === null) {
      throw new Error(`${toPointer(path)}: no range in ${JSON.stringify(result)}`);
    }
    return { min: Number(match[2]), max: Number(match[3]), exclusiveMin: match[1] === 'above' };
  }

  it('has numbers to check', () => {
    const count = Object.values(fixtures).reduce((n, json) => n + numberPaths(JSON.parse(json)).length, 0);
    expect(count).toBeGreaterThan(200);
  });

  it.each(Object.entries(fixtures))('%s', (_, json) => {
    expect(checkDocumentLimits(JSON.parse(json))).toBeNull();
    const paths = numberPaths(JSON.parse(json));
    for (const path of paths) {
      const range = zodRange(json, path);
      // Integer steps, so an integer field gets a range issue rather than a type issue.
      for (const value of [range.max + 1, range.exclusiveMin === true ? range.min : range.min - 1]) {
        const doc = JSON.parse(json);
        setAt(doc, path, value);
        const issue = {
          path: toPointer(path),
          code: 'out_of_range',
          message: rangeMessage(range, describeValue(value)),
        };
        const result = validateDocument(doc);
        expect(result.ok ? [] : result.issues, toPointer(path)).toEqual([issue]);
        expect(checkDocumentLimits(doc), toPointer(path)).toEqual(issue);
      }
    }
  });
});

describe('the early pass with numbers: false', () => {
  it('leaves an out-of-range number to the per-node zod parse', () => {
    const doc = sample();
    rect(doc).width = 1e308;
    expect(findLimitViolation(doc, { strings: false, numbers: false })).toBeNull();
    expect(findLimitViolation(doc)).toMatchObject({ code: 'out_of_range', path: ['nodes', 'n2', 'width'] });
    const spy = vi.spyOn(NodeSchema, 'safeParse');
    const result = validateDocument(doc);
    expect(spy).toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      kind: 'schema',
      issues: [{ path: '/nodes/n2/width', code: 'out_of_range' }],
    });
  });
});

describe('number arbitraries', () => {
  it.each(Object.entries(NUMBER_RANGES))('%s generates only in-range values', (_, range: NumberRange) => {
    const inRange = fc.property(arbInRange(range), (v) => {
      expect(range.exclusiveMin === true ? v > range.min : v >= range.min).toBe(true);
      expect(v <= range.max && !Object.is(v, -0)).toBe(true);
      expect(range.int !== true || Number.isInteger(v)).toBe(true);
    });
    expect(() => fc.assert(inRange, { numRuns: 300, seed: 82 })).not.toThrow();
  });
});
