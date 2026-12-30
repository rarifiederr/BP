import {
  createDocument,
  createNode,
  deserialize,
  sequentialIds,
  serialize,
  withNullPrototypes,
  type BpDocument,
} from '@bp/model';
import { sampleDocument } from '@bp/model/testing';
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

describe('ids next to the reserved ones still edit and undo (#243)', () => {
  const load = (id: string): BpDocument => {
    const doc = sampleDocument();
    doc.nodes[id] = createNode('rectangle', { id });
    doc.pages[0]!.children.push(id);
    const loaded = deserialize(serialize(doc));
    if (!loaded.ok) {
      throw new Error(`"${id}" must load`);
    }
    return loaded.doc;
  };

  it.each(['toString', 'hasOwnProperty'])('a node "%s": rename, undo, redo and a cancelled gesture', (id) => {
    const editor = createEditor({ document: load(id), registry: testRegistry(), validate: 'every' });
    const before = editor.getState().document;
    expect(editor.dispatch('node.rename', { id, name: 'z' })).toEqual({ ok: true, recorded: true });
    const renamed = editor.getState().document;
    expect(renamed.nodes[id]?.name).toBe('z');
    expect(editor.undo()).toBe(true);
    expect(editor.getState().document).toEqual(before);
    expect(editor.redo()).toBe(true);
    expect(editor.getState().document).toEqual(renamed);
    editor.beginGesture();
    expect(editor.dispatch('node.rename', { id, name: 'y' }).ok).toBe(true);
    editor.cancelGesture();
    expect(editor.getState().document).toEqual(renamed);
  });
});

describe('node.insert refuses reserved ids (#243)', () => {
  const tap = {
    id: 'constructor',
    trigger: { type: 'tap' as const },
    action: { type: 'previous' as const },
  };

  it.each([
    ['a node id "prototype"', createNode('rectangle', { id: 'prototype' })],
    ['an interaction id "constructor"', createNode('rectangle', { id: 'r', interactions: [tap] })],
  ])('%s', (_name, node) => {
    const editor = createEditor({ document: createDocument(sequentialIds('d')), registry: testRegistry() });
    const before = editor.getState();
    const result = editor.dispatch('node.insert', { parentId: before.document.pages[0]!.id, node });
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
    expect(editor.getState()).toBe(before);
  });

  it('accepts the same node with ids that are not reserved', () => {
    const editor = createEditor({ document: createDocument(sequentialIds('d')), registry: testRegistry() });
    const node = createNode('rectangle', { id: 'r', interactions: [{ ...tap, id: 'x' }] });
    const parentId = editor.getState().document.pages[0]!.id;
    expect(editor.dispatch('node.insert', { parentId, node })).toEqual({ ok: true, recorded: true });
  });
});

describe('editor.load gives nodes and resources without a prototype (#243)', () => {
  const plain = (): BpDocument => {
    const doc = sampleDocument();
    return { ...doc, nodes: { ...doc.nodes }, resources: { ...doc.resources } };
  };
  const make = (document: BpDocument) => createEditor({ document, registry: testRegistry() });

  it.each([
    ['createEditor', (document: BpDocument) => make(document)],
    [
      'reset',
      (document: BpDocument) => {
        const editor = make(sampleDocument());
        editor.reset(document);
        return editor;
      },
    ],
  ])('%s', (_name, open) => {
    const copied = open(plain()).getState().document;
    expect(Object.getPrototypeOf(copied.nodes)).toBeNull();
    expect(Object.getPrototypeOf(copied.resources)).toBeNull();
    expect(copied).toEqual(sampleDocument());

    const document = sampleDocument();
    expect(open(document).getState().document).toBe(document);
  });
});
