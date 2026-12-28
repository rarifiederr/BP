import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { writeBp } from '../packages/io/src/index';
import { createNode, DOCUMENT_LIMITS, solidPaint } from '../packages/model/src/index';
import { WEB_PORT } from './ports';
import { artboard, fixtureDoc } from './support/doc';
import { downloads } from './support/pickers';
import { appReady } from './support/ready';

// Document limits (issue #81, slice 81b). The path-data pattern runs in the browser's own regex engine, whose stack
// limit differs from Node's, so a path at the cap has to open in all three engines. The file is generated, not committed.

const max = DOCUMENT_LIMITS.maxPathDataLength;

/** `M 0 0` and as many copies of `segment` as fit, the last padded with `pad` to exactly the cap. */
function pathData(segment: string, pad: string): string {
  const start = 'M 0 0';
  const d = start + segment.repeat(Math.floor((max - start.length) / segment.length));
  return d + pad.repeat(max - d.length);
}

const path = (id: string, d: string) =>
  createNode('path', { id, name: id, d, fills: [solidPaint('#ff0000ff')], strokes: [] });

test('a file with path data at the cap opens', async ({ page }, info) => {
  // Cubics are what the pattern backtracks over most; closes give the most segments.
  const cubics = pathData(' C 1 1 1 1 1 1', '1');
  const closes = pathData(' Z', ' ').trimEnd();
  const doc = fixtureDoc({
    roots: ['board'],
    nodes: [artboard('board', 0, 0, 200, 100, ['cubics', 'closes']), path('cubics', cubics), path('closes', closes)],
  });
  const file = info.outputPath('limits.bp');
  await writeFile(file, await writeBp(doc, new Map()));

  const problems: string[] = [];
  page.on('pageerror', (err) => problems.push(err.message));
  await downloads.install(page);
  await page.goto(`http://127.0.0.1:${WEB_PORT}/?os=windows&home=0`);
  // The canvas, and with it the hooks, can come after the app takes input.
  await page.waitForFunction(() => window.__bpTest !== undefined);
  await appReady(page);
  await downloads.open(page, file, () => page.keyboard.press('Control+O'));

  await expect(page.getByTestId('doc-title')).toHaveText('limits.bp');
  await expect(page.getByTestId('error-dialog-message')).toBeHidden();
  const lengths = await page.evaluate(async () => {
    await window.__bpTest!.whenIdle();
    const { nodes } = JSON.parse(window.__bpTest!.document.json()) as { nodes: Record<string, { d?: string }> };
    return [nodes.cubics?.d?.length, nodes.closes?.d?.length];
  });
  expect(lengths).toEqual([cubics.length, closes.length]);
  expect(problems).toEqual([]);
});
