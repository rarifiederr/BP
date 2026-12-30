import { createNode, sequentialIds, type BpDocument } from '@bp/model';
import { sampleDocument } from '@bp/model/testing';
import { applyPatches } from 'immer';
import { describe, expect, it, vi } from 'vitest';
import { createEditor, type Editor } from './editor';
import { testRegistry } from './testing';

// The real `applyPatches`, wrapped so one call can be made to throw.
vi.mock('immer', async (importOriginal) => {
  const immer = await importOriginal<typeof import('immer')>();
  return { ...immer, applyPatches: vi.fn<typeof immer.applyPatches>(immer.applyPatches) };
});

/**
 * An unvalidated document (loading refuses it) with a rectangle whose id Immer refuses as an intermediate patch path
 * segment (#243).
 */
function reservedIdDocument(): BpDocument {
  const doc = sampleDocument();
  doc.nodes['constructor'] = createNode('rectangle', { id: 'constructor' });
  doc.pages[0]!.children.push('constructor');
  return doc;
}

function make(document = reservedIdDocument()) {
  // Validation would refuse every edit of the reserved-id document.
  const validate = Object.hasOwn(document.nodes, 'constructor') ? 'off' : 'every';
  return createEditor({ document, registry: testRegistry(), ids: sequentialIds('x'), validate });
}

const rename = (editor: Editor, id: string, name: string) =>
  expect(editor.dispatch('node.rename', { id, name })).toEqual({ ok: true, recorded: true });

/** Runs `action`, which must throw `message`, and checks that nothing observable changed. */
function expectUntouched(editor: Editor, action: () => unknown, message: RegExp): void {
  const before = editor.getState();
  const listener = vi.fn<() => void>();
  const unsubscribe = editor.subscribe(listener);
  expect(action).toThrow(message);
  expect(listener).not.toHaveBeenCalled();
  unsubscribe();
  expect(editor.getState()).toBe(before);
  expect(editor.savePoint().document).toBe(before.document);
  // A selection change rebuilds the state from the history and document, which would expose a moved pointer.
  editor.setSelection({ ids: before.selection.ids.length > 0 ? [] : ['n2'] });
  const { selection: _now, ...rebuilt } = editor.getState();
  const { selection: _then, ...expected } = before;
  expect(rebuilt).toEqual(expected);
  expect(rebuilt.document).toBe(before.document);
}

const RESERVED = /reserved attributes/;

describe('undo and redo are atomic (#243)', () => {
  it('an undo that cannot apply throws and changes nothing, however often it is tried', () => {
    const editor = make();
    rename(editor, 'constructor', 'z');
    for (let i = 0; i < 2; i++) {
      expectUntouched(editor, () => editor.undo(), RESERVED);
    }
    expect(editor.getState()).toMatchObject({ canUndo: true, canRedo: false, undoLabel: 'Rename', dirty: true });
    expect(editor.redo()).toBe(false);
  });

  it('keeps the redo stack when the entry below it cannot be undone', () => {
    const editor = make();
    rename(editor, 'constructor', 'z');
    rename(editor, 'n2', 'Box');
    expect(editor.undo()).toBe(true);
    expectUntouched(editor, () => editor.undo(), RESERVED);
    expect(editor.getState()).toMatchObject({ canUndo: true, canRedo: true, redoLabel: 'Rename' });
    expect(editor.redo()).toBe(true);
    expect(editor.getState().document.nodes['n2']?.name).toBe('Box');
    expect(editor.getState().document.nodes['constructor']?.name).toBe('z');
  });

  it.each(['undo', 'redo'] as const)('%s: patches that throw change nothing and it can be retried', (direction) => {
    const editor = make(sampleDocument());
    rename(editor, 'n2', 'Box');
    if (direction === 'redo') {
      editor.undo();
    }
    vi.mocked(applyPatches).mockImplementationOnce(() => {
      throw new Error('injected');
    });
    expectUntouched(editor, () => editor[direction](), /injected/);
    expect(editor[direction]()).toBe(true);
    expect(editor.getState().document.nodes['n2']?.name === 'Box').toBe(direction === 'redo');
  });

  it('deleting the node itself still undoes and redoes', () => {
    const editor = make();
    const before = editor.getState().document;
    expect(editor.dispatch('node.delete', { ids: ['constructor'] }).ok).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(editor.getState().document).toEqual(before);
    expect(editor.redo()).toBe(true);
    expect(Object.hasOwn(editor.getState().document.nodes, 'constructor')).toBe(false);
  });
});

describe('cancelling a gesture restores the document it started from (#243)', () => {
  it.each(['cancelGesture', 'undo'] as const)('through %s, for a node Immer cannot patch back', (how) => {
    const editor = make();
    editor.setSelection({ ids: ['constructor'] });
    const before = editor.getState();
    editor.beginGesture();
    rename(editor, 'constructor', 'z');
    expect(editor.dispatch('node.move', { ids: ['constructor'], dx: 5, dy: 5 }).ok).toBe(true);
    const listener = vi.fn<Parameters<Editor['subscribe']>[0]>();
    editor.subscribe(listener);
    editor[how]();
    const after = editor.getState();
    expect(after.document).toBe(before.document);
    expect(after.selection).toEqual(before.selection);
    expect(after).toMatchObject({ inGesture: false, canUndo: false, canRedo: false, dirty: false });
    expect(listener).toHaveBeenCalledExactlyOnceWith(after, { source: 'cancel', patches: expect.any(Array) });
    expect(listener.mock.calls[0]![1].patches?.length).toBeGreaterThan(0);
  });
});
