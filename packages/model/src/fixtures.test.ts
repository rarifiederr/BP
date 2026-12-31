/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { withNullPrototypes } from './safe-keys';
import { migrate } from './migrate';
import { MIGRATIONS } from './migrations';
import { SCHEMA_VERSION } from './schema';
import { deserialize, serialize } from './serialize';
import { sampleDocument } from './testing/sample';

// Version fixtures (ADR 0002 §5): fixtures/v<N>/*.json are never edited once v<N+1> exists.
const FIXTURES = import.meta.glob<string>('../fixtures/v*/*.json', { eager: true, query: '?raw', import: 'default' });
// Optional per-step expectations: fixtures/v<N>/expected-v<N+1>/<name>.json.
const EXPECTED = import.meta.glob<string>('../fixtures/v*/expected-v*/*.json', {
  eager: true,
  query: '?raw',
  import: 'default',
});

const entries = Object.entries(FIXTURES).map(([path, json]) => {
  const match = /\/v(\d+)\/([^/]+)\.json$/.exec(path);
  if (!match) {
    throw new Error(`unexpected fixture path ${path}`);
  }
  return { path, json, version: Number(match[1]), name: match[2] as string };
});

describe('version fixtures', () => {
  it('has fixtures for every version up to the current one', () => {
    const versions = new Set(entries.map((e) => e.version));
    for (let v = 1; v <= SCHEMA_VERSION; v++) {
      expect(versions.has(v), `fixtures/v${v}`).toBe(true);
    }
  });

  it.each(entries)('$path loads as a valid current document', ({ json, version }) => {
    const result = deserialize(json);
    if (!result.ok) {
      throw new Error(JSON.stringify(result.error, null, 2));
    }
    expect(result.doc.schemaVersion).toBe(SCHEMA_VERSION);
    expect(result.migratedFrom).toBe(version === SCHEMA_VERSION ? undefined : version);
  });

  it.each(entries.filter((e) => e.version === SCHEMA_VERSION))('$path loads unchanged (identity path)', ({ json }) => {
    expect(deserialize(json)).toStrictEqual({ ok: true, doc: withNullPrototypes(JSON.parse(json)) });
  });

  it.each(entries.filter((e) => e.version < SCHEMA_VERSION))(
    '$path matches its expected next-version output, where provided',
    ({ path, json, version, name }) => {
      const expectedPath = path.replace(/\/[^/]+\.json$/, `/expected-v${version + 1}/${name}.json`);
      const expected = EXPECTED[expectedPath];
      if (expected === undefined) {
        return;
      }
      const result = migrate(JSON.parse(json), MIGRATIONS, version + 1);
      expect(result).toStrictEqual({ ok: true, doc: JSON.parse(expected), from: version });
    },
  );

  // v1 only: once v2 exists the v1 fixture is frozen while sampleDocument() moves on, so this
  // skips itself. Whoever bumps SCHEMA_VERSION can repoint it at a v2 copy of the fixture.
  it.runIf(SCHEMA_VERSION === 1)('sampleDocument() matches v1/document-level-2b.json', () => {
    const fixture = entries.find((e) => e.version === 1 && e.name === 'document-level-2b');
    expect(fixture).toBeDefined();
    expect(JSON.parse(serialize(sampleDocument()))).toStrictEqual(JSON.parse(fixture!.json));
  });
});
