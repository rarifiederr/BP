import type { Patch } from 'immer';
import type { Selection } from './selection';

export interface HistoryEntry {
  /** Monotonically increasing; used for dirty tracking. */
  readonly id: number;
  readonly label: string;
  readonly patches: readonly Patch[];
  readonly inversePatches: readonly Patch[];
  readonly selectionBefore: Selection;
  readonly selectionAfter: Selection;
}

export interface HistoryLimits {
  maxEntries: number;
  maxPatchOps: number;
}

/** Cost of an entry: its op count, a deterministic proxy for memory. */
export function entryCost(entry: Pick<HistoryEntry, 'patches' | 'inversePatches'>): number {
  return entry.patches.length + entry.inversePatches.length;
}

/** Undo and redo stacks with the memory cap. Mutable and private to the editor. */
export class History {
  private readonly undoStack: HistoryEntry[] = [];
  private readonly redoStack: HistoryEntry[] = [];
  private cost = 0;
  /** Id of the most recently evicted entry (0 if none): the state under an empty undo stack. */
  baseId = 0;
  private limits: HistoryLimits;

  constructor(limits: HistoryLimits) {
    this.limits = limits;
  }

  get undoTop(): HistoryEntry | undefined {
    return this.undoStack[this.undoStack.length - 1];
  }
  get redoTop(): HistoryEntry | undefined {
    return this.redoStack[this.redoStack.length - 1];
  }
  get undoSize(): number {
    return this.undoStack.length;
  }
  get redoSize(): number {
    return this.redoStack.length;
  }
  get totalCost(): number {
    return this.cost;
  }

  /** Records a new entry: clears redo, then evicts the oldest entries over the caps. */
  push(entry: HistoryEntry): void {
    this.clearRedo();
    this.undoStack.push(entry);
    this.cost += entryCost(entry);
    this.evict();
  }

  popUndo(): HistoryEntry | undefined {
    const entry = this.undoStack.pop();
    if (entry) {
      this.redoStack.push(entry);
    }
    return entry;
  }

  popRedo(): HistoryEntry | undefined {
    const entry = this.redoStack.pop();
    if (entry) {
      this.undoStack.push(entry);
    }
    return entry;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.cost = 0;
    this.baseId = 0;
  }

  clearRedo(): void {
    for (const e of this.redoStack) {
      this.cost -= entryCost(e);
    }
    this.redoStack.length = 0;
  }

  /** Drops the oldest undo entries until within the caps; the newest entry always stays. */
  private evict(): void {
    let drop = 0;
    while (
      drop < this.undoStack.length - 1 &&
      (this.undoStack.length - drop > this.limits.maxEntries || this.cost > this.limits.maxPatchOps)
    ) {
      const dropped = this.undoStack[drop] as HistoryEntry;
      this.cost -= entryCost(dropped);
      this.baseId = dropped.id;
      drop++;
    }
    if (drop > 0) {
      this.undoStack.splice(0, drop);
    }
  }
}

const key = (path: readonly (string | number)[]) => JSON.stringify(path);

/**
 * Compacts each run of consecutive `replace` ops in one list, keeping the last op per path. Every other op stays where it
 * is and ends the run, since `add` and `remove` can shift array indices; so does a `replace` of `length`, which can
 * truncate an array. A run also ends before a path that is a strict prefix of one already in it, or has one there, so
 * the ops kept from a run are independent. Returns `ops` itself when nothing was dropped.
 */
function compactRuns(ops: readonly Patch[], order: 'firstSeen' | 'lastSeen'): readonly Patch[] {
  const out: Patch[] = [];
  const run = new Map<string, Patch>();
  /** Keys of every strict prefix of the paths in `run`. */
  const prefixes = new Set<string>();
  const endRun = () => {
    for (const p of run.values()) {
      out.push(p);
    }
    run.clear();
    prefixes.clear();
  };
  for (const p of ops) {
    if (p.op !== 'replace' || p.path[p.path.length - 1] === 'length') {
      endRun();
      out.push(p);
      continue;
    }
    const k = key(p.path);
    const own = p.path.map((_, n) => key(p.path.slice(0, n)));
    if (prefixes.has(k) || own.some((prefix) => run.has(prefix))) {
      endRun();
    }
    if (order === 'lastSeen') {
      run.delete(k); // re-insert to keep the order of last occurrence
    }
    run.set(k, p);
    for (const prefix of own) {
      prefixes.add(prefix);
    }
  }
  endRun();
  return out.length === ops.length ? ops : out;
}

/**
 * Shrinks a gesture's patches by dropping `replace` ops that a later one in the same run overwrites (see
 * `compactRuns`). Each list is compacted in its own application order, so applying it gives the same result as before.
 * `inversePatches` is newest-first, so the op kept per path restores the earliest value.
 */
export function compactPatches(
  patches: readonly Patch[],
  inversePatches: readonly Patch[],
): { patches: readonly Patch[]; inversePatches: readonly Patch[] } {
  return {
    patches: compactRuns(patches, 'lastSeen'),
    inversePatches: compactRuns(inversePatches, 'firstSeen'),
  };
}

/** Default op count a gesture may reach before it is first compacted. */
const GESTURE_COMPACT_FLOOR = 1024;

/**
 * The patches of an open gesture, bounded by `maxOps`. Compacted with {@link compactPatches} whenever the op count passes
 * both `compactFloor` and twice the count left by the last compaction, and always before a dispatch is refused for
 * passing `maxOps`. Each compaction is O(ops held). While the compacted size is below about half of `maxOps` that is
 * amortized O(1) per added op. Above it the amortized bound does not hold: compaction may run on most dispatches, each
 * costing up to O(`maxOps`).
 */
export class GesturePatches {
  private forward: Patch[] = [];
  /** One chunk per addition, oldest first, so adding never shifts the earlier ones. */
  private inverseChunks: (readonly Patch[])[] = [];
  private inverseCount = 0;
  private compactedSize = 0;
  private readonly maxOps: number;
  private readonly compactFloor: number;

  constructor(maxOps: number, { compactFloor = GESTURE_COMPACT_FLOOR }: { compactFloor?: number } = {}) {
    if (!Number.isInteger(compactFloor) || compactFloor < 1) {
      throw new RangeError(`compactFloor must be a positive integer, got ${compactFloor}`);
    }
    this.maxOps = maxOps;
    this.compactFloor = compactFloor;
  }

  get isEmpty(): boolean {
    return this.forward.length === 0;
  }

  /**
   * Adds one dispatch's patches. Returns false, changing nothing, if the gesture would hold more than `maxOps` ops
   * even after compaction.
   */
  add(patches: readonly Patch[], inversePatches: readonly Patch[]): boolean {
    const size = this.forward.length + this.inverseCount + patches.length + inversePatches.length;
    if (size <= this.maxOps && size <= Math.max(this.compactFloor, 2 * this.compactedSize)) {
      // Not `push(...patches)`: a large spread overflows the call stack.
      for (const p of patches) {
        this.forward.push(p);
      }
      this.inverseChunks.push(inversePatches);
      this.inverseCount += inversePatches.length;
      return true;
    }
    const next = compactPatches(this.forward.concat(patches), inversePatches.concat(this.inverse()));
    const nextSize = next.patches.length + next.inversePatches.length;
    if (nextSize > this.maxOps) {
      return false;
    }
    this.forward = next.patches as Patch[];
    this.inverseChunks = [next.inversePatches];
    this.inverseCount = next.inversePatches.length;
    this.compactedSize = nextSize;
    return true;
  }

  /** The inverse patches, newest addition first (the order they apply in). */
  inverse(): Patch[] {
    const out: Patch[] = [];
    for (let i = this.inverseChunks.length - 1; i >= 0; i--) {
      for (const p of this.inverseChunks[i] as readonly Patch[]) {
        out.push(p);
      }
    }
    return out;
  }

  /** The gesture as the patches of one history entry. */
  compacted(): { patches: readonly Patch[]; inversePatches: readonly Patch[] } {
    return compactPatches(this.forward, this.inverse());
  }
}
