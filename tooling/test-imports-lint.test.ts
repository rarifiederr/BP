import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// `pnpm lint` runs `.oxlintrc.test-imports.json` to keep test-only modules out of
// production code (#87). These tests run the real config on throwaway files.
const root = path.join(import.meta.dirname, '..');
const CONFIG = '.oxlintrc.test-imports.json';
const oxlint = path.join(root, 'node_modules/oxlint/bin/oxlint');

/** Every `./testing` subpath any workspace package exports, e.g. `@bp/model/testing`. */
const testingExports = readdirSync(path.join(root, 'packages')).flatMap((dir) => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'packages', dir, 'package.json'), 'utf8')) as {
    name: string;
    exports: Record<string, string>;
  };
  return Object.keys(pkg.exports)
    .filter((key) => key.split('/').includes('testing'))
    .map((key) => path.posix.join(pkg.name, key));
});

const forbidden = [
  "import fc from 'fast-check';",
  "import type { Arbitrary } from 'fast-check';",
  "export const lazy = import('fast-check');",
  ...testingExports.map((id, i) => `import * as helpers${i} from '${id}';`),
  "export * from './testing';",
  "import { a } from '../testing/sample';",
];

const productionFiles = [
  'packages/model/src/prod.ts',
  'packages/ui/src/deep/prod.tsx',
  'apps/web/src/prod.ts',
  'apps/desktop/src/prod.tsx',
];

const testOnlyFiles = [
  'packages/model/src/prod.test.ts',
  'packages/ui/src/deep/prod.test.tsx',
  'packages/io/src/container/prod.bench.ts',
  'packages/model/src/testing/helper.ts',
  'e2e/prod.spec.ts',
];

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'bp-lint-'));
  copyFileSync(path.join(root, CONFIG), path.join(dir, CONFIG));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes `source` to `file` in the temp tree and lints just that file. */
function lint(file: string, source: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), `${source}\n`);
  return spawnSync(process.execPath, [oxlint, '-c', CONFIG, '--no-error-on-unmatched-pattern', file], {
    cwd: dir,
    encoding: 'utf8',
  });
}

describe('test-only imports lint rule', () => {
  it('finds the testing entry points to check', () => {
    expect(testingExports).toEqual(expect.arrayContaining(['@bp/model/testing', '@bp/commands/testing']));
  });

  it.each(productionFiles)('rejects every test-only import in %s', (file) => {
    const result = lint(file, forbidden.join('\n'));
    expect(result.status).toBe(1);
    expect(result.stdout.match(/no-restricted-imports/g)).toHaveLength(forbidden.length);
  });

  it.each(testOnlyFiles)('allows them in %s', (file) => {
    const result = lint(file, forbidden.join('\n'));
    expect(result).toMatchObject({ status: 0 });
    expect(result.stdout).not.toContain('no-restricted-imports');
  });

  it('allows look-alike specifiers in production code', () => {
    const result = lint(
      'packages/ui/src/look-alike.ts',
      "import { render } from '@testing-library/react';\nimport { b } from './testing-utils';",
    );
    expect(result).toMatchObject({ status: 0 });
  });

  it('is part of `pnpm lint`', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      scripts: { lint: string };
    };
    expect(scripts.lint).toContain(`oxlint -c ${CONFIG}`);
    execFileSync(process.execPath, [oxlint, '-c', CONFIG], { cwd: root });
  });
});
