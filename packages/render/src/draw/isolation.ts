import type { BpDocument, Node, NodeId } from '@bp/model';

const MAX_DEPTH = 256;

/** Whether the node blends with what is below it (anything but `normal` and `passThrough`). */
export function blends(node: Node): boolean {
  return node.blendMode !== 'normal' && node.blendMode !== 'passThrough';
}

const cache = new WeakMap<BpDocument, ReadonlySet<NodeId>>();
const NONE: ReadonlySet<NodeId> = new Set();

/**
 * Whether the subtree of `id` blends. `seen` holds that answer per node, so a node is walked once even in an
 * unvalidated document with shared children (#287). A node still being walked answers `true`, so a cycle counts
 * as blending: an extra layer is safer than a missing one.
 */
function visit(doc: BpDocument, id: NodeId, out: Set<NodeId>, seen: Map<NodeId, boolean>, depth: number): boolean {
  const known = seen.get(id);
  if (known !== undefined) {
    return known;
  }
  const node = doc.nodes[id];
  if (node === undefined || depth > MAX_DEPTH) {
    return false;
  }
  seen.set(id, true);
  let below = false;
  if ('children' in node) {
    for (const child of node.children) {
      // Visit every child: a short-circuit would leave later subtrees out of the set.
      if (visit(doc, child, out, seen, depth + 1)) {
        below = true;
      }
    }
  }
  if (below && node.blendMode === 'normal' && 'children' in node) {
    out.add(id);
  }
  const result = below || blends(node);
  seen.set(id, result);
  return result;
}

/**
 * The containers (groups, artboards, ...) with `normal` blend that need an isolating layer, because a
 * descendant uses a real blend mode. Without it the descendant would blend with what lies below the container.
 * One O(n) pass per document object; documents with no blend mode at all take a fast path.
 */
export function isolatingContainers(doc: BpDocument): ReadonlySet<NodeId> {
  let set = cache.get(doc);
  if (set === undefined) {
    set = compute(doc);
    cache.set(doc, set);
  }
  return set;
}

function compute(doc: BpDocument): ReadonlySet<NodeId> {
  let any = false;
  for (const id in doc.nodes) {
    const node = doc.nodes[id];
    if (node !== undefined && blends(node)) {
      any = true;
      break;
    }
  }
  if (!any) {
    return NONE;
  }
  const out = new Set<NodeId>();
  const seen = new Map<NodeId, boolean>();
  for (const page of doc.pages) {
    for (const child of page.children) {
      visit(doc, child, out, seen, 0);
    }
  }
  return out;
}
