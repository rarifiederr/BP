import { createDocument, createNode, sequentialIds, withNullPrototypes, type BpDocument } from '@bp/model';
import { describe, expect, it } from 'vitest';
import { createEditor, type Editor } from './editor';
import { testRegistry } from './testing';

const expectNoInheritedLookups = (doc: BpDocument) => {
  for (const key of ['constructor', 'toString', '__proto__']) {
    expect(doc.nodes[key]).toBeUndefined();
    expect(doc.resources[key]).toBeUndefined();
  }
};

const insert = (editor: Editor, id: string) =>
  editor.dispatch('node.insert', {
    parentId: editor.getState().document.pages[0]!.id,
    node: createNode('rectangle', { id }),
  });

describe('commands keep nodes and resources without a prototype (#83)', () => {
  it('through insert, delete, a gesture, undo and redo', () => {
    const editor = createEditor({
      document: createDocument(sequentialIds('d')),
      registry: testRegistry(),
      validate: 'every',
    });
    const check = () => expectNoInheritedLookups(editor.getState().document);
    check();
    expect(insert(editor, 'a').ok).toBe(true);
    check();
    expect(editor.dispatch('node.delete', { ids: ['a'] }).ok).toBe(true);
    check();
    while (editor.undo()) {
      check();
    }
    while (editor.redo()) {
      check();
    }
    editor.beginGesture();
    expect(insert(editor, 'b').ok).toBe(true);
    editor.cancelGesture();
    check();
    expect(withNullPrototypes(editor.getState().document)).toBe(editor.getState().document);
  });

  it.each(['__proto__', 'constructor', 'toString'])('node.insert still refuses the id "%s"', (id) => {
    const editor = createEditor({ document: createDocument(sequentialIds('d')), registry: testRegistry() });
    const result = insert(editor, id);
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
    expectNoInheritedLookups(editor.getState().document);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });
});
