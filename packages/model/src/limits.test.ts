import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createNode, solidPaint } from './factories';
import { DOCUMENT_LIMITS, DocumentSchema, NodeSchema, type DocumentLimit } from './schema';
import { isPathData, PATH_DATA_PATTERN } from './schema/nodes';
import { deserialize } from './serialize';
import { sampleDocument } from './testing';
import { checkDocumentLimits, DocumentShellSchema, MAX_ISSUES, toPointer, validateDocument } from './validate';

type Raw = any;

afterEach(() => vi.restoreAllMocks());

const x = (n: number) => 'x'.repeat(n);
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const rectId = 'n2';
const textId = 'n5';

/** A valid path `d` of exactly `length` characters, made of cubic segments: the regex engine's worst case. */
function pathData(length: number): string {
  const segment = ' C 1 1 1 1 1 1';
  const segments = segment.repeat(Math.floor((length - 5) / segment.length));
  // Leading zeros lengthen the first number without leaving the coordinate range.
  return 'M ' + '0'.repeat(length - 4 - segments.length) + ' 0' + segments;
}

interface Row {
  limit: DocumentLimit;
  where: string;
  kind: 'string' | 'array';
  path: (string | number)[];
  /** Makes the value at `path` `n` long. */
  set(doc: Raw, n: number): void;
}

const node = (d: Raw, id: string): Raw => d.nodes[id];
const assets = (d: Raw): Raw => (d.assets ??= { colors: [], characterStyles: [], components: [] });
const state = (d: Raw): Raw => node(d, 'n12').states[1];
const linear = (stops: number) => ({
  type: 'linear',
  visible: true,
  start: [0, 0],
  end: [1, 1],
  stops: times(stops, () => ({ offset: 0, color: '#000000ff' })),
});
const stroke = (dash = 0, paint: unknown = solidPaint('#000000ff')) => ({
  visible: true,
  paint,
  width: 1,
  align: 'center',
  cap: 'butt',
  join: 'miter',
  miterLimit: 4,
  dash: times(dash, () => 1),
  dashOffset: 0,
});
const shadow = () => ({ type: 'objectBlur', visible: true, amount: 1 });
const interaction = (i: number) => ({ id: `it${i}`, trigger: { type: 'tap' }, action: { type: 'previous' } });
const guide = () => ({ orientation: 'vertical', position: 1 });
const style = (d: Raw): Raw => node(d, textId).runs[0].style;
const characterStyle = (d: Raw, i: number) => ({ id: `cs${i}`, name: '', style: { ...style(d) } });

function setText(d: Raw, n: number): void {
  const t = node(d, textId);
  t.text = x(n);
  // One run can't be longer than the text limit (a number range), so the text one over it takes a second run.
  const first = Math.min(n, DOCUMENT_LIMITS.maxTextLength);
  t.runs = [{ length: first, style: style(d) }, ...(n > first ? [{ length: n - first, style: style(d) }] : [])];
}

const rows: Row[] = [
  // --- names ---
  {
    limit: 'maxNameLength',
    where: 'node name',
    kind: 'string',
    path: ['nodes', rectId, 'name'],
    set: (d, n) => (node(d, rectId).name = x(n)),
  },
  {
    limit: 'maxNameLength',
    where: 'page name',
    kind: 'string',
    path: ['pages', 0, 'name'],
    set: (d, n) => (d.pages[0].name = x(n)),
  },
  {
    limit: 'maxNameLength',
    where: 'color name',
    kind: 'string',
    path: ['assets', 'colors', 0, 'name'],
    set: (d, n) => (assets(d).colors = [{ id: 'c1', name: x(n), color: '#000000ff' }]),
  },
  {
    limit: 'maxNameLength',
    where: 'character style name',
    kind: 'string',
    path: ['assets', 'characterStyles', 0, 'name'],
    set: (d, n) => (assets(d).characterStyles = [{ ...characterStyle(d, 0), name: x(n) }]),
  },
  {
    limit: 'maxNameLength',
    where: 'flow name',
    kind: 'string',
    path: ['flows', 0, 'name'],
    set: (d, n) => (d.flows = [{ id: 'f1', name: x(n), startArtboardId: 'n1' }]),
  },
  {
    limit: 'maxNameLength',
    where: 'state name',
    kind: 'string',
    path: ['nodes', 'n12', 'states', 1, 'name'],
    set: (d, n) => (state(d).name = x(n)),
  },
  // --- text ---
  { limit: 'maxTextLength', where: 'text', kind: 'string', path: ['nodes', textId, 'text'], set: setText },
  {
    limit: 'maxTextLength',
    where: 'state override text',
    kind: 'string',
    path: ['nodes', 'n12', 'states', 1, 'overrides', 'n14', 'text'],
    set: (d, n) => (state(d).overrides.n14 = { text: x(n) }),
  },
  {
    limit: 'maxTextLength',
    where: 'cell override text',
    kind: 'string',
    path: ['nodes', 'n18', 'overrides', '1,0', 'n21', 'text'],
    set: (d, n) => (node(d, 'n18').overrides = { '1,0': { n21: { text: x(n) } } }),
  },
  {
    limit: 'maxRuns',
    where: 'runs',
    kind: 'array',
    path: ['nodes', textId, 'runs'],
    set: (d, n) => {
      const s = style(d);
      node(d, textId).text = x(n);
      node(d, textId).runs = times(n, () => ({ length: 1, style: s }));
    },
  },
  {
    limit: 'maxPathDataLength',
    where: 'path d',
    kind: 'string',
    path: ['nodes', 'n10', 'd'],
    set: (d, n) => (node(d, 'n10').d = pathData(n)),
  },
  // --- other strings ---
  {
    limit: 'maxFontLength',
    where: 'font family',
    kind: 'string',
    path: ['nodes', textId, 'runs', 0, 'style', 'fontFamily'],
    set: (d, n) => (style(d).fontFamily = x(n)),
  },
  {
    limit: 'maxFontLength',
    where: 'asset font style',
    kind: 'string',
    path: ['assets', 'characterStyles', 0, 'style', 'fontStyle'],
    set: (d, n) => {
      const s = characterStyle(d, 0);
      s.style.fontStyle = x(n);
      assets(d).characterStyles = [s];
    },
  },
  {
    limit: 'maxMimeLength',
    where: 'mime',
    kind: 'string',
    path: ['resources', 'a'.repeat(64), 'mime'],
    set: (d, n) => (d.resources['a'.repeat(64)].mime = x(n)),
  },
  {
    limit: 'maxTriggerKeyLength',
    where: 'trigger key',
    kind: 'string',
    path: ['nodes', rectId, 'interactions', 0, 'trigger', 'key'],
    set: (d, n) => (node(d, rectId).interactions[0].trigger = { type: 'keypress', key: x(n) }),
  },
  {
    limit: 'maxUtteranceLength',
    where: 'utterance',
    kind: 'string',
    path: ['nodes', rectId, 'interactions', 0, 'trigger', 'utterance'],
    set: (d, n) => (node(d, rectId).interactions[0].trigger = { type: 'voice', utterance: x(n) }),
  },
  // --- paint arrays ---
  {
    limit: 'maxStops',
    where: 'fill stops',
    kind: 'array',
    path: ['nodes', rectId, 'fills', 0, 'stops'],
    set: (d, n) => (node(d, rectId).fills = [linear(n)]),
  },
  {
    limit: 'maxStops',
    where: 'stroke paint stops',
    kind: 'array',
    path: ['nodes', rectId, 'strokes', 0, 'paint', 'stops'],
    set: (d, n) => (node(d, rectId).strokes = [stroke(0, linear(n))]),
  },
  {
    limit: 'maxDash',
    where: 'dash',
    kind: 'array',
    path: ['nodes', rectId, 'strokes', 0, 'dash'],
    set: (d, n) => (node(d, rectId).strokes = [stroke(n)]),
  },
  {
    limit: 'maxFills',
    where: 'fills',
    kind: 'array',
    path: ['nodes', rectId, 'fills'],
    set: (d, n) => (node(d, rectId).fills = times(n, () => solidPaint('#000000ff'))),
  },
  {
    limit: 'maxStrokes',
    where: 'strokes',
    kind: 'array',
    path: ['nodes', rectId, 'strokes'],
    set: (d, n) => (node(d, rectId).strokes = times(n, () => stroke())),
  },
  {
    limit: 'maxEffects',
    where: 'effects',
    kind: 'array',
    path: ['nodes', rectId, 'effects'],
    set: (d, n) => (node(d, rectId).effects = times(n, shadow)),
  },
  {
    limit: 'maxFills',
    where: 'override fills',
    kind: 'array',
    path: ['nodes', 'n12', 'states', 1, 'overrides', 'n13', 'fills'],
    set: (d, n) => (state(d).overrides.n13 = { fills: times(n, () => solidPaint('#000000ff')) }),
  },
  {
    limit: 'maxStrokes',
    where: 'override strokes',
    kind: 'array',
    path: ['nodes', 'n12', 'states', 1, 'overrides', 'n13', 'strokes'],
    set: (d, n) => (state(d).overrides.n13 = { strokes: times(n, () => stroke()) }),
  },
  {
    limit: 'maxEffects',
    where: 'override effects',
    kind: 'array',
    path: ['nodes', 'n12', 'states', 1, 'overrides', 'n13', 'effects'],
    set: (d, n) => (state(d).overrides.n13 = { effects: times(n, shadow) }),
  },
  // --- other arrays ---
  {
    limit: 'maxInteractions',
    where: 'interactions',
    kind: 'array',
    path: ['nodes', rectId, 'interactions'],
    set: (d, n) => (node(d, rectId).interactions = times(n, interaction)),
  },
  {
    limit: 'maxGuides',
    where: 'page guides',
    kind: 'array',
    path: ['pages', 0, 'guides'],
    set: (d, n) => (d.pages[0].guides = times(n, guide)),
  },
  {
    limit: 'maxGuides',
    where: 'artboard guides',
    kind: 'array',
    path: ['nodes', 'n1', 'guides'],
    set: (d, n) => (node(d, 'n1').guides = times(n, guide)),
  },
  {
    limit: 'maxStates',
    where: 'states',
    kind: 'array',
    path: ['nodes', 'n12', 'states'],
    set: (d, n) => {
      const states = node(d, 'n12').states;
      states.push(...times(n - states.length, (i) => ({ id: `extra${i}`, name: '', overrides: {} })));
    },
  },
  {
    limit: 'maxColorAssets',
    where: 'colors',
    kind: 'array',
    path: ['assets', 'colors'],
    set: (d, n) => (assets(d).colors = times(n, (i) => ({ id: `c${i}`, name: '', color: '#000000ff' }))),
  },
  {
    limit: 'maxCharacterStyleAssets',
    where: 'character styles',
    kind: 'array',
    path: ['assets', 'characterStyles'],
    set: (d, n) => (assets(d).characterStyles = times(n, (i) => characterStyle(d, i))),
  },
  {
    limit: 'maxFlows',
    where: 'flows',
    kind: 'array',
    path: ['flows'],
    // Each flow needs an artboard of its own.
    set: (d, n) => {
      d.flows = times(n, (i) => {
        const id = `board${i}`;
        d.nodes[id] = createNode('artboard', { id });
        d.pages[0].children.push(id);
        return { id: `f${i}`, name: '', startArtboardId: id };
      });
    },
  },
  {
    limit: 'maxPages',
    where: 'pages',
    kind: 'array',
    path: ['pages'],
    set: (d, n) => d.pages.push(...times(n - d.pages.length, (i) => ({ id: `extra${i}`, name: '', children: [] }))),
  },
  // --- plugin data ---
  {
    limit: 'maxPluginKeyLength',
    where: 'plugin id',
    kind: 'string',
    path: ['pluginData', x(257)],
    set: (d, n) => (d.pluginData = { [x(n)]: {} }),
  },
  {
    limit: 'maxPluginKeyLength',
    where: 'node plugin inner key',
    kind: 'string',
    path: ['nodes', rectId, 'pluginData', 'p', x(257)],
    set: (d, n) => (node(d, rectId).pluginData = { p: { [x(n)]: '' } }),
  },
  {
    limit: 'maxPluginValueLength',
    where: 'plugin value',
    kind: 'string',
    path: ['pluginData', 'p', 'k'],
    set: (d, n) => (d.pluginData = { p: { k: x(n) } }),
  },
];

/** Id lists. 500,000 real nodes would take too long, so at the cap these only have to pass the shape check. */
const idLists: Row[] = (
  [
    ['page children', ['pages', 0, 'children'], (d: Raw, v: unknown) => (d.pages[0].children = v)],
    ['artboard children', ['nodes', 'n1', 'children'], (d: Raw, v: unknown) => (node(d, 'n1').children = v)],
    ['boolean children', ['nodes', 'n23', 'children'], (d: Raw, v: unknown) => (node(d, 'n23').children = v)],
    ['components', ['assets', 'components'], (d: Raw, v: unknown) => (assets(d).components = v)],
    [
      'gaps',
      ['nodes', 'n3', 'layout', 'stack', 'gaps'],
      (d: Raw, v: unknown) => (node(d, 'n3').layout = { stack: { axis: 'vertical', spacing: 0, gaps: v } }),
    ],
  ] as const
).map(([where, path, assign]) => ({
  limit: 'maxNodes',
  where,
  kind: 'array',
  path: [...path],
  set: (d, n) =>
    assign(
      d,
      times(n, () => (where === 'gaps' ? 0 : 'n12')),
    ),
}));

// Cloned: the sample's text runs share `DEFAULT_CHARACTER_STYLE`.
const sample = (): Raw => JSON.parse(JSON.stringify(sampleDocument()));

function build(row: Row, n: number): Raw {
  const doc = sample();
  row.set(doc, n);
  return doc;
}

const message = (row: Row) =>
  row.kind === 'string'
    ? `longer than ${DOCUMENT_LIMITS[row.limit]} characters`
    : `more than ${DOCUMENT_LIMITS[row.limit]} items`;

describe('DOCUMENT_LIMITS', () => {
  it('is frozen and every limit has a test row', () => {
    expect(Object.isFrozen(DOCUMENT_LIMITS)).toBe(true);
    const tested = new Set<string>([...rows, ...idLists].map((r) => r.limit).concat('maxResources'));
    expect([...tested].sort()).toEqual(Object.keys(DOCUMENT_LIMITS).sort());
  });

  describe.each(rows)('$limit ($where)', (row) => {
    const max = DOCUMENT_LIMITS[row.limit];

    it('is valid at the cap', () => {
      const doc = build(row, max);
      const result = validateDocument(doc);
      expect(result.ok ? [] : result.issues).toEqual([]);
      expect(checkDocumentLimits(doc)).toBeNull();
    });

    it('is limit_exceeded one over it', () => {
      const doc = build(row, max + 1);
      const issue = { path: toPointer(row.path), code: 'limit_exceeded', message: message(row) };
      expect(validateDocument(doc)).toEqual({ ok: false, kind: 'schema', issues: [issue] });
      expect(checkDocumentLimits(doc)).toEqual(issue);
      // The schema itself says so too: `editor.check` and `insert` share it.
      expect(DocumentSchema.safeParse(doc).success).toBe(false);
    });
  });

  describe.each(idLists)('$limit ($where)', (row) => {
    const max = DOCUMENT_LIMITS[row.limit];

    it('passes the shape check at the cap', () => {
      const doc = build(row, max);
      const result = validateDocument(doc);
      expect(result.ok ? 'ok' : result.kind).not.toBe('schema');
      expect(checkDocumentLimits(doc)).toBeNull();
    });

    it('is limit_exceeded one over it', () => {
      const doc = build(row, max + 1);
      const issue = { path: toPointer(row.path), code: 'limit_exceeded', message: message(row) };
      expect(validateDocument(doc)).toEqual({ ok: false, kind: 'schema', issues: [issue] });
      expect(checkDocumentLimits(doc)).toEqual(issue);
    });
  });
});

describe('schema limits', () => {
  it('a NodeSchema length issue is zod too_big (insert shares the schema)', () => {
    const rect = createNode('rectangle', { id: 'r', name: x(DOCUMENT_LIMITS.maxNameLength + 1) });
    expect(NodeSchema.safeParse(rect).error?.issues).toMatchObject([{ code: 'too_big', origin: 'string' }]);
  });

  it('skips the pattern of an over-long path', () => {
    const rect = createNode('path', { id: 'p', d: '?'.repeat(DOCUMENT_LIMITS.maxPathDataLength + 1) });
    expect(NodeSchema.safeParse(rect).error?.issues.map((i) => i.code)).toEqual(['too_big']);
  });

  it('counts code points, as JSON Schema does', () => {
    const max = DOCUMENT_LIMITS.maxNameLength;
    const doc = sample();
    doc.pages[0].name = '😀'.repeat(max);
    expect(validateDocument(doc).ok).toBe(true);
    expect(checkDocumentLimits(doc)).toBeNull();
    doc.pages[0].name += '😀';
    expect(validateDocument(doc).ok).toBe(false);
    expect(checkDocumentLimits(doc)?.code).toBe('limit_exceeded');
  });

  it('leaves exact lengths as too_big, and number ranges are out_of_range', () => {
    const doc = sample();
    node(doc, 'n18').children = ['n19', 'n19'];
    node(doc, 'n9').sides = 101;
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.issues.map((i) => [i.path, i.code])).toEqual([
      ['/nodes/n9/sides', 'out_of_range'],
      ['/nodes/n18/children', 'too_big'],
    ]);
  });

  it('has no string or array maximum outside the table, and no unbounded string or array', () => {
    const caps = new Set<unknown>(Object.values(DOCUMENT_LIMITS));
    // Strings bounded by their pattern alone: ids, resource ids, colors and cell keys.
    const bounded = [
      '^[A-Za-z0-9_-]{1,64}$',
      '^[0-9a-f]{64}$',
      '^#[0-9a-f]{8}$',
      '^(0|[1-9][0-9]{0,3}),(0|[1-9][0-9]{0,3})$',
    ];
    const problems: string[] = [];
    const walk = (s: Raw, at: string): void => {
      if (typeof s !== 'object' || s === null) {
        return;
      }
      if (s.type === 'string' && s.enum === undefined && s.const === undefined) {
        // Two patterns (ids, #243) come out as `allOf`; one bounding pattern is enough.
        const patterns: unknown[] = [s.pattern, ...((s.allOf ?? []) as Raw[]).map((part) => part.pattern)];
        const byPattern = patterns.some((pattern) => bounded.includes(pattern as string));
        if (s.maxLength === undefined ? !byPattern : !caps.has(s.maxLength)) {
          problems.push(`${at}: ${JSON.stringify(s)}`);
        }
      }
      const exact = s.prefixItems !== undefined || (s.maxItems !== undefined && s.maxItems === s.minItems);
      if (s.type === 'array' && !exact && !caps.has(s.maxItems)) {
        problems.push(`${at}: ${JSON.stringify(s).slice(0, 120)}`);
      }
      for (const [key, value] of Object.entries(s)) {
        walk(value, `${at}/${key}`);
      }
    };
    walk(z.toJSONSchema(DocumentSchema), '');
    expect(problems).toEqual([]);
  });

  const fixtures = import.meta.glob<string>('../fixtures/v*/*.json', { eager: true, query: '?raw', import: 'default' });

  it.each(Object.entries(fixtures))('fixture %s is within every limit', (_, json) => {
    expect(checkDocumentLimits(JSON.parse(json))).toBeNull();
  });
});

describe('rejecting early', () => {
  // A plain loop: cheaper than Object.fromEntries over an array of pairs at the node cap (#244).
  const stubs = (n: number) => {
    const out: Record<string, { type: string }> = {};
    for (let i = 0; i < n; i += 1) {
      out[`s${i}`] = { type: 'rectangle' };
    }
    return out;
  };

  it.each([
    ['nodes', 'maxNodes'],
    ['resources', 'maxResources'],
  ] as const)('reports too many %s before zod sees the document', (key, limit) => {
    const doc: Raw = { ...sampleDocument(), [key]: stubs(DOCUMENT_LIMITS[limit] + 1) };
    const spy = vi.spyOn(DocumentShellSchema, 'safeParse');
    const issue = { path: `/${key}`, code: 'limit_exceeded', message: `more than ${DOCUMENT_LIMITS[limit]} ${key}` };
    expect(validateDocument(doc)).toEqual({ ok: false, kind: 'schema', issues: [issue] });
    expect(spy).not.toHaveBeenCalled();
    expect(checkDocumentLimits(doc)).toEqual(issue);
  });

  // Real per-node work at the cap, so it gets its own timeout (#244). Measured locally: 1.8-2.5 s, 2.5-3.2 s under coverage
  // (as CI runs it). CI logged 5.75 s when this also held the resource case (~0.07 s); 18 s is about 3x that.
  it('accepts the node count at the cap', { timeout: 18_000 }, () => {
    const nodes: Raw = { ...sampleDocument(), nodes: stubs(DOCUMENT_LIMITS.maxNodes) };
    expect(checkDocumentLimits(nodes)).toBeNull();
    const result = validateDocument(nodes);
    expect(result.ok ? [] : result.issues.map((i) => i.code)).not.toContain('limit_exceeded');
  });

  it('accepts the resource count at the cap', () => {
    const doc = sampleDocument();
    for (let i = Object.keys(doc.resources).length; i < DOCUMENT_LIMITS.maxResources; i += 1) {
      const id = i.toString(16).padStart(64, '0');
      doc.resources[id] = { id, kind: 'image', mime: 'image/png', byteLength: 0 };
    }
    expect(validateDocument(doc).ok).toBe(true);
    expect(checkDocumentLimits(doc)).toBeNull();
  });

  it('stops parsing nodes at MAX_ISSUES', () => {
    const spy = vi.spyOn(NodeSchema, 'safeParse');
    const result = validateDocument({ ...sampleDocument(), nodes: stubs(200_000) });
    expect(result.ok ? [] : result.issues).toHaveLength(MAX_ISSUES);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(MAX_ISSUES);
  });

  it('refuses a huge invalid array without parsing its elements', () => {
    const doc = sample();
    node(doc, rectId).fills = new Array(2_000_000).fill(1);
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.issues.map((i) => [i.path, i.code])).toEqual([
      ['/nodes/n2/fills', 'limit_exceeded'],
    ]);
  });

  it('skips the nodes when the shell already has MAX_ISSUES', () => {
    const doc = sample();
    doc.pages = times(MAX_ISSUES, () => ({}));
    const spy = vi.spyOn(NodeSchema, 'safeParse');
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.issues).toHaveLength(MAX_ISSUES);
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports a bad node key once, not its value', () => {
    const doc = sample();
    doc.nodes['bad key'] = 1;
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.issues.map((i) => [i.path, i.code])).toEqual([['/nodes/bad key', 'invalid_key']]);
  });

  it.each([null, 1, [], { nodes: [] }, { nodes: 1, resources: null, pages: {}, assets: [], pluginData: 2 }])(
    'leaves a wrong shape (%j) to zod',
    (input) => {
      const result = validateDocument(input);
      expect(result.ok ? [] : result.issues.map((i) => i.code)).not.toContain('limit_exceeded');
      expect(result.ok).toBe(false);
    },
  );
});

describe('a "__proto__" node id in memory', () => {
  it('is refused and touches no prototype (#83)', () => {
    const doc = sampleDocument();
    const rect = createNode('rectangle', { id: '__proto__' });
    Object.defineProperty(doc.nodes, '__proto__', {
      value: rect,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    doc.pages[0]!.children.push('__proto__');
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.issues.map((i) => `${i.code} ${i.path}`)).toEqual([
      'forbidden_key /nodes/__proto__',
    ]);
    expect(({} as Raw).type).toBeUndefined();
  });
});

describe('path data', () => {
  const withPath = (d: string): string => {
    const doc = sample();
    node(doc, 'n10').d = d;
    return JSON.stringify(doc);
  };

  it.each([
    ['cubics', pathData(DOCUMENT_LIMITS.maxPathDataLength)],
    ['closes', 'M 0 0' + ' Z'.repeat((DOCUMENT_LIMITS.maxPathDataLength - 6) / 2)],
  ])('validates the worst case at the cap (%s)', (_, d) => {
    expect(deserialize(withPath(d)).ok).toBe(true);
  });

  it('returns limit_exceeded for 20M characters instead of throwing', () => {
    const result = deserialize(withPath(pathData(20_000_000)));
    expect(result).toMatchObject({ ok: false, error: { kind: 'schema', issues: [{ code: 'limit_exceeded' }] } });
  });
});

describe('isPathData', () => {
  // Long data is what the single pattern can't be trusted with; on short strings the two must agree.
  const token = fc.constantFrom('M', 'L', 'C', 'Q', 'Z', ' ', ' ', ' ', '0', '12', '-', '.', 'e', '+', 'x', '\n');
  const number = fc.constantFrom('0', '-1', '1.5', '2e3', '3e-1', '4.25e+10', '.5', '1.', '-');
  const segment = fc
    .tuple(fc.constantFrom('M', 'L', 'C', 'Q', 'Z', 'm'), fc.array(number, { maxLength: 7 }))
    .map(([command, numbers]) => [command, ...numbers].join(' '));

  it.each([
    ['tokens', fc.array(token, { maxLength: 30 }).map((t) => t.join(''))],
    ['segments', fc.array(segment, { maxLength: 6 }).map((t) => t.join(' '))],
    ['M then segments', fc.array(segment, { maxLength: 6 }).map((t) => ['M 1 2', ...t].join(' '))],
  ])('agrees with PATH_DATA_PATTERN (%s)', (_, strings) => {
    const agrees = fc.property(strings, (d) => isPathData(d) === PATH_DATA_PATTERN.test(d));
    expect(() => fc.assert(agrees, { numRuns: 3000, seed: 81 })).not.toThrow();
  });

  it.each(['', 'M 0 0', 'M 0 0 Z M 1 1 L 2 2', 'M 0 0 Q 1 1 2 2 C 1 1 2 2 3 3'])('accepts %j', (d) => {
    expect(isPathData(d)).toBe(true);
  });

  it.each([' ', 'L 0 0', 'M 0', 'M 0 0 ', 'M 0 0  L 1 1', 'M 0 0 L 1 1 x', 'xM 0 0'])('rejects %j', (d) => {
    expect(isPathData(d)).toBe(false);
  });
});
