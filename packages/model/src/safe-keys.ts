// Keys and records that must not reach `Object.prototype` (#83).
import type { BpDocument } from './schema';

/** No object in a document may have an own member with this name. */
export const FORBIDDEN_KEY = '__proto__';

export const FORBIDDEN_KEY_MESSAGE = `the key "${FORBIDDEN_KEY}" is not allowed`;

/**
 * `JSON.parse` reviver for untrusted text: zod would silently drop a `__proto__` member, and a consumer that copies it
 * with a plain assignment would replace a prototype. Throws a `SyntaxError`.
 */
export function rejectProtoKey(key: string, value: unknown): unknown {
  if (key === FORBIDDEN_KEY) {
    throw new SyntaxError(FORBIDDEN_KEY_MESSAGE);
  }
  return value;
}

/** An object on the way down from the root, linked to the one that holds it. */
interface Visit {
  value: object;
  key: string;
  parent: Visit | undefined;
}

/**
 * The path of the first own {@link FORBIDDEN_KEY} member in `input`, at any depth, or null: {@link rejectProtoKey} for
 * values that did not come from `JSON.parse`. Follows enumerable string keys, as JSON and structured clone carry them.
 * Iterative, so depth can't overflow the stack, and each object is visited once, so a cycle ends. O(size of input).
 */
export function findForbiddenKey(input: unknown): string[] | null {
  const seen = new Set<object>();
  const stack: Visit[] = [];
  const push = (value: unknown, key: string, parent: Visit | undefined): void => {
    if (typeof value === 'object' && value !== null && !seen.has(value)) {
      seen.add(value);
      stack.push({ value, key, parent });
    }
  };
  push(input, '', undefined);
  for (let visit = stack.pop(); visit !== undefined; visit = stack.pop()) {
    const { value } = visit;
    if (Object.hasOwn(value, FORBIDDEN_KEY)) {
      const path = [FORBIDDEN_KEY];
      for (let at = visit; at.parent !== undefined; at = at.parent) {
        path.push(at.key);
      }
      return path.reverse();
    }
    for (const key of Object.keys(value)) {
      push((value as Record<string, unknown>)[key], key, visit);
    }
  }
  return null;
}

/** A copy of `source` with no prototype, so that only its own members can be looked up. */
export function nullRecord<T>(source?: Readonly<Record<string, T>>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}

/**
 * `doc` with null-prototype `nodes` and `resources`, so `doc.nodes['constructor']` is undefined. `createDocument` and
 * `validateDocument` (so `deserialize` and `readBp`) return such documents, and editing commands, undo and redo keep
 * them so. Structured clone (`postMessage`) does not: call this on the receiving side. Returns `doc` itself when there
 * is nothing to do.
 */
export function withNullPrototypes(doc: BpDocument): BpDocument {
  if (Object.getPrototypeOf(doc.nodes) === null && Object.getPrototypeOf(doc.resources) === null) {
    return doc;
  }
  return { ...doc, nodes: nullRecord(doc.nodes), resources: nullRecord(doc.resources) };
}
