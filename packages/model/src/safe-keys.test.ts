import { describe, expect, it } from 'vitest';
import { createDocument, createNode } from './factories';
import { sequentialIds } from './ids';
import type { BpDocument } from './schema';
import { findForbiddenKey, nullRecord, rejectProtoKey, withNullPrototypes } from './safe-keys';
import { deserialize, serialize } from './serialize';
import { sampleDocument } from './testing/sample';
import { validateDocument } from './validate';

type Raw = Record<string, any>;

const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];

const sample = (): Raw => JSON.parse(JSON.stringify(sampleDocument()));

/** Gives `target` an own `__proto__` member, as `JSON.parse` without a reviver does. */
const addProto = (target: object, value: unknown = { polluted: true }): void => {
  Object.defineProperty(target, '__proto__', { value, enumerable: true, writable: true, configurable: true });
};

const issuesOf = (input: unknown) => {
  const result = validateDocument(input);
  return result.ok ? [] : result.issues;
};

const expectUnpolluted = () => {
  expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
};

const expectNoInheritedLookups = (doc: BpDocument) => {
  for (const key of INHERITED) {
    expect(doc.nodes[key]).toBeUndefined();
    expect(doc.resources[key]).toBeUndefined();
    expect(key in doc.nodes).toBe(false);
  }
};

describe('validateDocument: an own "__proto__" key (#83)', () => {
  it.each<[string, (doc: Raw) => object, string]>([
    ['at the top level', (d) => d, '/__proto__'],
    ['in nodes', (d) => d.nodes, '/nodes/__proto__'],
    ['in a node', (d) => d.nodes.n2, '/nodes/n2/__proto__'],
    ['in resources', (d) => d.resources, '/resources/__proto__'],
    ['in pluginData', (d) => (d.pluginData = {}), '/pluginData/__proto__'],
    ["in a plugin's entries", (d) => (d.pluginData = { p: {} }).p, '/pluginData/p/__proto__'],
    ['in an array element', (d) => d.pages[0], '/pages/0/__proto__'],
    ['under a key the schema does not know', (d) => (d.extra = { list: [{}] }).list[0], '/extra/list/0/__proto__'],
  ])('is refused %s', (_, target, path) => {
    const doc = sample();
    addProto(target(doc));
    expect(validateDocument(doc)).toEqual({
      ok: false,
      kind: 'schema',
      issues: [{ path, code: 'forbidden_key', message: 'the key "__proto__" is not allowed' }],
    });
    expectUnpolluted();
  });

  it('is refused in the output of JSON.parse without a reviver', () => {
    const json = JSON.stringify(sample()).replace('{', '{"__proto__":{"polluted":true},');
    expect(issuesOf(JSON.parse(json))).toMatchObject([{ path: '/__proto__', code: 'forbidden_key' }]);
    expectUnpolluted();
  });

  it('is refused when it is not enumerable', () => {
    const doc = sample();
    Object.defineProperty(doc.nodes, '__proto__', { value: 1 });
    expect(issuesOf(doc)).toMatchObject([{ path: '/nodes/__proto__', code: 'forbidden_key' }]);
  });

  it('is found at any depth without overflowing the stack, with a bounded path', () => {
    let inner: Raw = {};
    addProto(inner);
    for (let i = 0; i < 100_000; i += 1) {
      inner = { a: inner };
    }
    const [issue] = issuesOf({ ...sample(), extra: inner });
    expect(issue?.code).toBe('forbidden_key');
    expect(issue?.path).toBe('/extra' + '/a'.repeat(13) + '/…/__proto__');
  });

  it('truncates long segments of the path', () => {
    const doc = sample();
    addProto((doc['k'.repeat(10_000)] = {}));
    expect(issuesOf(doc)[0]?.path.length).toBeLessThan(100);
  });
});

describe('findForbiddenKey', () => {
  it.each([undefined, null, 1, '__proto__', [], {}, ['__proto__'], { key: '__proto__' }])('passes %o', (input) => {
    expect(findForbiddenKey(input)).toBeNull();
  });

  it('ends on a cycle', () => {
    const a: Raw = { b: {} };
    a.b.a = a;
    expect(findForbiddenKey(a)).toBeNull();
    addProto(a.b);
    expect(findForbiddenKey(a)).toEqual(['b', '__proto__']);
  });

  it('rejectProtoKey is the same rule for JSON.parse', () => {
    expect(() => JSON.parse('{"a":[{"__proto__":1}]}', rejectProtoKey)).toThrow(SyntaxError);
    expect(JSON.parse('{"a":["__proto__"]}', rejectProtoKey)).toEqual({ a: ['__proto__'] });
  });
});

describe('nodes and resources have no prototype (#83)', () => {
  it('in a loaded document', () => {
    const loaded = deserialize(serialize(sampleDocument()));
    expect(loaded.ok).toBe(true);
    const { doc } = loaded as { doc: BpDocument };
    expectNoInheritedLookups(doc);
    expect(doc.nodes.n2?.type).toBe('rectangle');
  });

  it('in the result of validateDocument, for plain input, which is left as it was', () => {
    const input = sample();
    const result = validateDocument(input);
    expectNoInheritedLookups((result as { doc: BpDocument }).doc);
    expect(Object.getPrototypeOf(input.nodes)).toBe(Object.prototype);
  });

  it('in a new document, which serializes and validates as before', () => {
    const doc = createDocument(sequentialIds('d'));
    expectNoInheritedLookups(doc);
    expect(validateDocument(doc).ok).toBe(true);
    expect(JSON.parse(serialize(doc))).toMatchObject({ nodes: {}, resources: {} });
  });

  it('refuses a document with a node id "constructor" (#243)', () => {
    const doc = sampleDocument();
    doc.nodes['constructor'] = createNode('rectangle', { id: 'constructor' });
    doc.pages[0]!.children.push('constructor');
    const loaded = deserialize(serialize(doc));
    expect(loaded).toMatchObject({
      ok: false,
      error: {
        kind: 'schema',
        issues: [
          { path: '/pages/0/children/3', code: 'reserved_id', message: 'the id "constructor" is reserved' },
          { path: '/nodes/constructor', code: 'reserved_id', message: 'the id "constructor" is reserved' },
        ],
      },
    });
  });

  it('withNullPrototypes restores them after a structured-clone-like copy, and otherwise returns its argument', () => {
    const doc = sampleDocument();
    expect(withNullPrototypes(doc)).toBe(doc);
    for (const lost of ['nodes', 'resources'] as const) {
      const copy = { ...doc, [lost]: { ...doc[lost] } };
      const restored = withNullPrototypes(copy);
      expectNoInheritedLookups(restored);
      expect(restored).toEqual(doc);
    }
    expect(Object.getPrototypeOf(nullRecord())).toBeNull();
  });
});
