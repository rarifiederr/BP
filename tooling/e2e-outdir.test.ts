import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The `--mode e2e` web build has the test hooks (`window.__bpTest`). It must not be written to
// `apps/web/dist`, where the production build goes and a release step would pick it up (#101).
// A computed path keeps `tsc` from pulling the config into this project; e2e/ typechecks it.
const configPath = path.join(import.meta.dirname, '..', 'playwright.config.ts');

describe('E2E web server output directory', () => {
  it('builds the web app into dist-e2e and previews from there', async () => {
    const { default: config } = (await import(configPath)) as { default: { webServer: { command: string }[] } };
    const web = config.webServer.filter((server) => server.command.includes('--filter @bp/web '));
    expect(web).toHaveLength(1);

    const steps = web[0]!.command.split('&&');
    for (const verb of ['vite build', 'vite preview']) {
      const step = steps.find((s) => s.includes(verb));
      // Without --outDir, Vite uses `dist`.
      const outDirs = [...(step ?? '').matchAll(/--outDir[ =](\S+)/g)].map((m) => m[1]);
      expect(outDirs, verb).toEqual(['dist-e2e']);
    }
  });
});
