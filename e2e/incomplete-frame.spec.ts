import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { writeBp } from '../packages/io/src/index';
import { createNode, type BpDocument } from '../packages/model/src/index';
import { canvasOrigin } from './support/canvas';
import { fixtureDoc, rect } from './support/doc';
import { hooks } from './support/hooks';
import { idle, open, pageErrors, setViewport } from './support/page';
import { downloads } from './support/pickers';

// The canvas notice for a frame that ran out of its work budget (issues #286, #287). The documents are generated, opened
// through File > Open, and drawn against the app's real budget.

const TEXT = 'Some content isn’t shown. This document is too large to draw completely.';

/**
 * A 100 x 100 repeat grid of a group of 201 rectangles, all but one hidden: 10,000 cells of 202 nodes each, at 1 unit a
 * visit, is more than the 2,000,000 units of work a frame may do, while only one small rectangle per cell is painted.
 */
function overBudgetDoc(): BpDocument {
  const ids = Array.from({ length: 201 }, (_, i) => `r${i}`);
  return fixtureDoc({
    roots: ['g'],
    nodes: [
      createNode('repeatGrid', {
        id: 'g',
        columns: 100,
        rows: 100,
        width: 200,
        height: 200,
        colGap: 0,
        rowGap: 0,
        children: ['cell'],
      }),
      createNode('group', { id: 'cell', children: ids }),
      ...ids.map((id, i) => rect(id, 0, 0, 2, 2, { visible: i === 0 })),
    ],
  });
}

const normalDoc = (): BpDocument => fixtureDoc({ roots: ['a'], nodes: [rect('a', 20, 20, 100, 60)] });

/** Writes `doc` as `name` and opens it with Ctrl+O; resolves once it is the open document and drawn. */
async function openFile(page: Page, info: TestInfo, name: string, doc: BpDocument): Promise<void> {
  const file = info.outputPath(name);
  await writeFile(file, await writeBp(doc, new Map()));
  await downloads.open(page, file, () => page.keyboard.press('Control+O'));
  await expect(page.getByTestId('doc-title')).toHaveText(name);
  await expect(page.getByTestId('error-dialog-message')).toBeHidden();
  await idle(page);
  const nodes = await page.evaluate(
    () => Object.keys((JSON.parse(window.__bpTest!.document.json()) as { nodes: object }).nodes).length,
  );
  expect(nodes).toBe(Object.keys(doc.nodes).length);
}

test.beforeEach(async ({ page }) => {
  await downloads.install(page);
  await open(page, { os: 'windows' });
});

test('opening a normal document shows no notice', async ({ page }, info) => {
  await openFile(page, info, 'normal.bp', normalDoc());

  await expect(page.getByTestId('canvas-notice-message')).toHaveCount(0);
  await expect(page.getByTestId('canvas-notice')).toHaveText('');
  expect(pageErrors.get(page)).toEqual([]);
});

test('opening an over-budget document shows the notice until a complete frame', async ({ page }, info) => {
  await openFile(page, info, 'over-budget.bp', overBudgetDoc());

  const region = page.getByTestId('canvas-notice');
  await expect(page.getByRole('status').filter({ hasText: TEXT })).toHaveAttribute('data-testid', 'canvas-notice');
  await expect(region).toHaveAttribute('aria-live', 'polite');
  await expect(page.getByTestId('canvas-notice-message')).toBeVisible();
  await expect(page.getByTestId('canvas-notice-message')).toHaveText(TEXT);

  // Panned away, the grid is culled and the frame is complete.
  await setViewport(page, { zoom: 1, panX: 5000, panY: 5000 });
  await expect(page.getByTestId('canvas-notice-message')).toHaveCount(0);
  await expect(region).toHaveText('');

  // Back again, it is over budget again.
  await setViewport(page, { zoom: 1, panX: 0, panY: 0 });
  await expect(page.getByTestId('canvas-notice-message')).toHaveText(TEXT);

  // A new normal document clears it too.
  await openFile(page, info, 'normal.bp', normalDoc());
  await expect(page.getByTestId('canvas-notice-message')).toHaveCount(0);
  expect(pageErrors.get(page)).toEqual([]);
});

test('the notice sits at the bottom centre of the canvas and lets pointer input through', async ({ page }, info) => {
  await openFile(page, info, 'over-budget.bp', overBudgetDoc());
  await setViewport(page, { zoom: 1, panX: 0, panY: 0 });
  const message = page.getByTestId('canvas-notice-message');
  await expect(message).toBeVisible();
  // The toast surface and on-toast text, at 12 px Source Sans 3.
  await expect(message).toHaveCSS('font-size', '12px');
  await expect(message).toHaveCSS('font-family', /^"?Source Sans 3/);
  await expect(message).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(message).toHaveCSS('background-color', 'rgb(44, 44, 44)');

  const box = (await message.boundingBox())!;
  const canvas = (await page.getByTestId('canvas').boundingBox())!;
  const origin = await canvasOrigin(page);
  expect(Math.abs(box.x + box.width / 2 - (origin.x + canvas.width / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(origin.y + canvas.height - (box.y + box.height) - 16)).toBeLessThanOrEqual(1);

  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const hit = await page.evaluate((p) => document.elementFromPoint(p.x, p.y)?.getAttribute('data-testid'), centre);
  expect(hit).toBe('canvas');

  // A real wheel over the notice reaches the canvas: it pans the grid out of view, which also removes the notice.
  await page.mouse.move(centre.x, centre.y);
  await page.mouse.wheel(3000, 3000);
  await expect.poll(() => hooks(page, (h) => h.viewport())).not.toEqual({ zoom: 1, panX: 0, panY: 0 });
  await expect(message).toHaveCount(0);
  expect(pageErrors.get(page)).toEqual([]);
});
