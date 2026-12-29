import { clampTo, NUMBER_RANGES, type NodeId } from '@bp/model';
import { CommandError } from '../command';
import { defineCommand } from '../registry';
import { nodeDelete } from './delete';
import { nodeInsert } from './insert';
import { ownNode } from '../selection';

/**
 * Adds (`dx`, `dy`) to the translation of each node. The nodes move as one block: per axis, the shared delta is cut so
 * that the node nearest the edge of `NUMBER_RANGES.coordinate` stops there, which keeps the nodes' relative positions.
 * A move with nothing left of either delta changes nothing and is not recorded.
 */
export interface MoveArgs {
  ids: NodeId[];
  dx: number;
  dy: number;
}
export interface RenameArgs {
  id: NodeId;
  name: string;
}

declare module '../command' {
  interface CommandArgsMap {
    'node.move': MoveArgs;
    'node.rename': RenameArgs;
  }
}

const { coordinate } = NUMBER_RANGES;

/**
 * `delta` cut so that no value in `values` leaves the coordinate range. A value already outside it (only possible
 * without validation) allows no further movement outwards, and never reverses the move.
 */
function blockDelta(values: readonly number[], delta: number): number {
  let low = -Infinity;
  let high = Infinity;
  for (const v of values) {
    low = Math.max(low, coordinate.min - v);
    high = Math.min(high, coordinate.max - v);
  }
  return Math.min(Math.max(high, 0), Math.max(Math.min(low, 0), delta));
}

/** `value + delta`, exactly on the wall when the delta reaches it, and never past it through float rounding. */
function shifted(value: number, delta: number): number {
  if (delta >= coordinate.max - value) {
    return coordinate.max;
  }
  if (delta <= coordinate.min - value) {
    return coordinate.min;
  }
  return clampTo(coordinate, value + delta);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const nodeMove = defineCommand<MoveArgs>({
  type: 'node.move',
  label: 'Move',
  isArgs: (a): a is MoveArgs =>
    isObject(a) &&
    Array.isArray(a.ids) &&
    a.ids.length > 0 &&
    a.ids.every((id) => typeof id === 'string') &&
    Number.isFinite(a.dx) &&
    Number.isFinite(a.dy),
  run(draft, { ids, dx, dy }) {
    const nodes = [...new Set(ids)].map((id) => {
      const node = ownNode(draft.nodes, id);
      if (!node) {
        throw new CommandError('not_found', `node "${id}" not found`);
      }
      return node;
    });
    for (const [axis, requested] of [
      [4, dx],
      [5, dy],
    ] as const) {
      const delta = blockDelta(
        nodes.map((node) => node.transform[axis]),
        requested,
      );
      // An axis that doesn't move is left alone, so a blocked move records nothing.
      if (delta !== 0) {
        for (const node of nodes) {
          node.transform[axis] = shifted(node.transform[axis], delta);
        }
      }
    }
  },
});

export const nodeRename = defineCommand<RenameArgs>({
  type: 'node.rename',
  label: 'Rename',
  isArgs: (a): a is RenameArgs => isObject(a) && typeof a.id === 'string' && typeof a.name === 'string',
  run(draft, { id, name }) {
    const node = ownNode(draft.nodes, id);
    if (!node) {
      throw new CommandError('not_found', `node "${id}" not found`);
    }
    node.name = name;
  },
});

export const coreCommands = [nodeInsert, nodeMove, nodeRename, nodeDelete] as const;
