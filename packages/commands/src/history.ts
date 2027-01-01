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
 * Shrinks a gesture's patches when every op is a `replace` and no path is a strict prefix of
 * another: keeps the last forward patch and the earliest inverse patch per path.
 */
export function compactPatches(
  patches: readonly Patch[],
  inversePatches: readonly Patch[],
): { patches: readonly Patch[]; inversePatches: readonly Patch[] } {
  const all = [...patches, ...inversePatches];
  if (all.length === 0 || !all.every((p) => p.op === 'replace')) {
    return { patches, inversePatches };
  }
  const keys = new Set(all.map((p) => key(p.path)));
  for (const p of all) {
    for (let n = 1; n < p.path.length; n++) {
      if (keys.has(key(p.path.slice(0, n)))) {
        return { patches, inversePatches };
      }
    }
  }
  const lastForward = new Map<string, Patch>();
  for (const p of patches) {
    lastForward.delete(key(p.path)); // re-insert to keep order of last occurrence
    lastForward.set(key(p.path), p);
  }
  // Inverse patches are newest-first, so the earliest change is the last one listed per path.
  const firstInverse = new Map<string, Patch>();
  for (const p of inversePatches) {
    firstInverse.set(key(p.path), p);
  }
  return { patches: [...lastForward.values()], inversePatches: [...firstInverse.values()] };
}

/** Op count a gesture may reach before it is first compacted. */
const GESTURE_COMPACT_FLOOR = 1024;

/**
 * The patches of an open gesture, bounded in memory. Compacted with {@link compactPatches} whenever the op count passes
 * `GESTURE_COMPACT_FLOOR` and twice the count left by the last compaction (amortized O(1) per op), and always before a
 * dispatch is refused for passing `maxOps`.
 */
export class GesturePatches {
  private forward: Patch[] = [];
  /** One chunk per addition, oldest first, so adding never shifts the earlier ones. */
  private inverseChunks: (readonly Patch[])[] = [];
  private inverseCount = 0;
  private compactedSize = 0;
  private readonly maxOps: number;

  constructor(maxOps: number) {
    this.maxOps = maxOps;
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
    if (size <= this.maxOps && size <= Math.max(GESTURE_COMPACT_FLOOR, 2 * this.compactedSize)) {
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
