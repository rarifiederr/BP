import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The e2e test hooks (`window.__bpTest` and friends) stay out of production builds only because each
// hook path checks `import.meta.env.MODE === 'e2e'`. This builds both apps' frontends the way a release
// does (`vite build`, which `tauri build` also runs) and fails if any hook got in (#284).
//
// A hook can leak in two ways, and minification hides different things in each:
// - A dynamic `import()` made unconditional emits a `test-hooks-*` or `keymap-test-hooks-*` chunk.
// - A static import puts the code in the main chunk: no telltale file name, and function names such as
//   `attachTestHooks` or `registerKeymap` are renamed or inlined. The `__bpTest` property name survives,
//   but the document and keymap hook modules never mention it. So the builds write source maps, which
//   list every module that ended up in the output, whatever its code was renamed to.
//
// For the release and Tauri bundle workflow (M6, #57): build from a clean checkout in production mode,
// run this check (`pnpm test`) before bundling, never upload `dist-e2e` (or any `--mode e2e` output),
// and get a Security review of the workflow.

const root = path.join(import.meta.dirname, '..');
const vite = path.join(root, 'node_modules/vite/bin/vite.js');
const run = promisify(execFile);

/** In the code: property names and strings survive minification, `attachTestHooks` only sometimes. */
const MARKERS = ['__bpTest', '__bpFrames', 'bpRenderer', 'attachTestHooks'];
/** In an emitted file's name, or the path of a module listed in a source map. */
const HOOK_FILE = /test-hooks/;

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'bp-prod-build-'));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Builds an app's frontend into a temporary folder, so that nobody's `dist` is touched. */
async function build(app: string, mode: 'production' | 'e2e') {
  const outDir = path.join(tmp, `${app}-${mode}`);
  await run(process.execPath, [vite, 'build', '--mode', mode, '--outDir', outDir, '--sourcemap'], {
    cwd: path.join(root, 'apps', app),
    // Vitest sets NODE_ENV=test, which would make this a development build (`import.meta.env.DEV`).
    env: { ...process.env, NODE_ENV: 'production' },
    maxBuffer: 16 * 1024 * 1024,
  });
  return outDir;
}

/** Every trace of the test hooks in a build, as `<file>: <what>`. */
async function findHooks(outDir: string) {
  const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  const found: string[] = [];
  let modules = 0;
  for (const file of files) {
    const name = path.relative(outDir, file).split(path.sep).join('/');
    if (HOOK_FILE.test(name)) {
      found.push(`${name}: file name`);
    }
    const content = await readFile(file, 'utf8');
    if (name.endsWith('.map')) {
      // Only `sources`: `sourcesContent` is the original code, with the `MODE === 'e2e'` branches.
      const { sources } = JSON.parse(content) as { sources: string[] };
      modules += sources.length;
      found.push(...sources.filter((s) => HOOK_FILE.test(s)).map((s) => `${name}: module ${path.basename(s)}`));
    } else {
      found.push(...MARKERS.filter((m) => content.includes(m)).map((m) => `${name}: ${m}`));
    }
  }
  return { found, modules };
}

// Each build takes seconds, more on a slow CI machine: well past the default test timeout.
const TIMEOUT = 180_000;

describe('e2e test hooks in builds', () => {
  it.each(['web', 'desktop'])(
    'are not in the production build of apps/%s',
    async (app) => {
      const { found, modules } = await findHooks(await build(app, 'production'));
      expect(modules, 'modules listed in source maps').toBeGreaterThan(0);
      expect(found).toEqual([]);
    },
    TIMEOUT,
  );

  // Guards the check itself: if a hook is renamed, the patterns above must follow it.
  it(
    'are found in an e2e build, so the check can see them',
    async () => {
      const { found } = await findHooks(await build('web', 'e2e'));
      const what = new Set(found.map((f) => f.slice(f.indexOf(': ') + 2)));
      expect([...what]).toEqual(expect.arrayContaining([...MARKERS, 'file name', 'module test-hooks.ts']));
      expect([...what]).toContain('module keymap-test-hooks.ts');
    },
    TIMEOUT,
  );
});
