# ADR 0002: Scene-graph schema, validation and migrations

- **Status:** Accepted
- **Date:** 2026-12-11
- **Issue:** #5
- **Deciders:** System Architect persona; final approval by Lance on merge

## Context

Every package reads the document: `commands` patches it with Immer, `render` draws it, `io` stores it in `.bp` files (#8), plugins (#53) will script it. [ARCHITECTURE.md](../ARCHITECTURE.md#document-model) already fixes the basics (plain JSON, normalized nodes, `schemaVersion`, forward migrations). This ADR pins down the concrete shape, how it is validated on load, how it is serialized and migrated, and how it is tested, so `packages/model` can be implemented without guessing. Behavior is modeled on what XD users see (#2); no XD file format or code is used.

## Decision

### 1. Document shape (normalized)

```ts
type NodeId = string; // also PageId, ResourceId, AssetId…: /^[A-Za-z0-9_-]{1,64}$/, minus RESERVED_IDS (#243)

interface BpDocument {
  // "BpDocument", not "Document", to avoid clashing with the DOM type
  schemaVersion: 1; // literal of SCHEMA_VERSION
  id: string; // stable document id (autosave/recovery key)
  pages: Page[]; // ordered; at least one
  nodes: Record<NodeId, Node>; // every node of every page; key === node.id
  resources: Record<ResourceId, Resource>; // binary metadata; bytes live in the .bp container (#8), never in the model
  pluginData?: PluginData;
  // slice 2, all optional (absent = empty/none):
  assets?: {
    colors: ColorAsset[];
    characterStyles: CharacterStyleAsset[];
    components: NodeId[]; /* symbolMaster ids, panel order */
  };
  flows?: Flow[]; // { id, name, startArtboardId }
  homeArtboardId?: NodeId;
  gridDefaults?: GridSettings; // default layout/square grid for new artboards
}
interface Page {
  id: string;
  name: string;
  children: NodeId[]; // z-ordered roots: artboards + loose pasteboard objects (bottom first)
  guides?: Guide[]; // slice 2
}
interface Resource {
  id: ResourceId; // = lowercase hex SHA-256 of the bytes (dedup)
  kind: 'image' | 'video' | 'lottie' | 'font';
  mime: string;
  byteLength: number;
  width?: number;
  height?: number;
}
type PluginData = Record<string /* plugin id */, Record<string, string>>; // reserved for #53
```

- **No parent pointers are stored.** The parent index is derived in O(n) after load and maintained by the store (#6); storing both would let them disagree.
- **Ids.** `type IdGenerator = () => string`. Every factory (`createDocument`, `createNode`…) takes an `ids?: IdGenerator`. Default: 16 random base62 chars from `globalThis.crypto.getRandomValues` (~95 bits; no dependency). Tests use `sequentialIds(prefix)` → `n1`, `n2`, … so fixtures and snapshots are deterministic. Ids are opaque; nothing parses them.
- Coordinates are document px, y down. A node's `transform` maps its local space to its parent's (page for roots).

### 2. Nodes

`Node` is a discriminated union on `type`. All nodes share `BaseProps`; "styled" nodes add fills/strokes.

```ts
type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number]; // x' = a·x + c·y + e
type Color = string; // '#rrggbbaa', lowercase (canonical, diffable)
type BlendMode =
  | 'normal'
  | 'passThrough' /* groups only */
  | 'darken'
  | 'multiply'
  | 'colorBurn'
  | 'lighten'
  | 'screen'
  | 'colorDodge'
  | 'overlay'
  | 'softLight'
  | 'hardLight'
  | 'difference'
  | 'exclusion'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

interface BaseProps {
  id: NodeId;
  name: string;
  visible: boolean;
  locked: boolean;
  transform: Matrix; // translate/rotate/scale/skew; the inspector decomposes it
  transform3d?: { rotateX: number; rotateY: number; z: number }; // degrees, px
  opacity: number; // 0..1
  blendMode: BlendMode;
  effects: Effect[];
  constraints?: { left: boolean; right: boolean; top: boolean; bottom: boolean; fixWidth: boolean; fixHeight: boolean }; // absent = auto
  exportMark?: boolean; // "Mark for Export"
  interactions?: Interaction[];
  pluginData?: PluginData;
}
interface Styled {
  fills: Paint[];
  strokes: Stroke[];
}
interface Container {
  children: NodeId[];
  layout?: Layout;
}

type Paint = { visible: boolean } & (
  | { type: 'solid'; color: Color }
  | { type: 'linear'; start: [number, number]; end: [number, number]; stops: GradientStop[] } // points in 0..1 of the bbox
  | { type: 'radial'; center: [number, number]; radius: [number, number]; stops: GradientStop[] }
  | { type: 'angular'; center: [number, number]; angle: number; stops: GradientStop[] }
  | { type: 'image'; resourceId: ResourceId; scaleMode: 'cover' | 'contain' | 'stretch' }
);
type GradientStop = { offset: number; color: Color }; // offset 0..1, sorted
interface Stroke {
  visible: boolean;
  paint: Paint;
  width: number;
  align: 'inside' | 'center' | 'outside';
  cap: 'butt' | 'round' | 'square';
  join: 'miter' | 'round' | 'bevel';
  miterLimit: number;
  dash: number[];
  dashOffset: number;
}
type Effect = { visible: boolean } & (
  | { type: 'dropShadow' | 'innerShadow'; color: Color; x: number; y: number; blur: number }
  | { type: 'backgroundBlur'; amount: number; brightness: number; opacity: number }
  | { type: 'objectBlur'; amount: number }
);
interface Layout {
  padding?: { enabled: boolean; top: number; right: number; bottom: number; left: number };
  stack?: {
    axis: 'horizontal' | 'vertical';
    spacing: number;
    gaps?: number[]; /* per-gap override, length = children − 1 */
  };
}
interface Interaction {
  id: string;
  trigger:
    | { type: 'tap' | 'drag' | 'hover' }
    | { type: 'time'; delay: number } // seconds
    | { type: 'keypress'; key: string }
    | { type: 'voice'; utterance: string };
  action:
    | {
        type: 'transition' | 'autoAnimate' | 'overlay';
        destinationId: NodeId;
        animation: 'none' | 'dissolve' | `${'slide' | 'push'}${'Left' | 'Right' | 'Up' | 'Down'}`;
        easing: 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' | 'snap' | 'bounce' | 'wind';
        duration: number; // seconds
      }
    | { type: 'previous' }
    | { type: 'scrollTo'; destinationId: NodeId };
}
```

**Triggers (#87).** `trigger` is a discriminated union on `type`: `time` has `delay`, `keypress` has `key` and `voice` has `utterance`, each required, and `tap`, `drag` and `hover` have no parameter. A missing parameter, or one that belongs to another type, is a schema issue. A trigger is therefore never left to a default that a consumer would have to invent, and a parameter that would be ignored is never stored. This narrows v1 without a migration, which §5 allows before the first public release.

| `type`            | Extends                 | Own props                                                                                                                                                                                                                                       | Slice |
| ----------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `artboard`        | Base, Styled, Container | `width`, `height`, `clipContent: boolean`; slice 2 optional: `viewportHeight` (scrolling), `grid`, `guides`                                                                                                                                     | 1     |
| `group`           | Base, Container         | `maskId?: NodeId` (a child used as the clip shape; "Mask with Shape")                                                                                                                                                                           | 1     |
| `rectangle`       | Base, Styled            | `width`, `height`, `cornerRadius: [tl, tr, br, bl]`                                                                                                                                                                                             | 1     |
| `ellipse`         | Base, Styled            | `width`, `height`                                                                                                                                                                                                                               | 1     |
| `polygon`         | Base, Styled            | `width`, `height`, `sides` (int 3..100), `cornerRadius`, `starRatio` (0..1, 1 = plain polygon)                                                                                                                                                  | 1     |
| `line`            | Base, `strokes`         | `x1`, `y1`, `x2`, `y2` (local)                                                                                                                                                                                                                  | 1     |
| `path`            | Base, Styled            | `d` (SVG path data restricted to absolute `M L C Q Z`, single spaces), `fillRule: 'nonzero' \| 'evenodd'`                                                                                                                                       | 1     |
| `text`            | Base, `strokes`         | `text: string`; `runs: { length: number; style: CharacterStyle }[]` (UTF-16 lengths, sum = `text.length`); `frame: { type: 'point' } \| { type: 'area'; width; height } \| { type: 'autoHeight'; width }`; `align`, `paragraphSpacing`          | 1     |
| `image`           | Base, `strokes`         | `width`, `height`, `resourceId`, `scaleMode`, `crop?: { x; y; width; height }`                                                                                                                                                                  | 1     |
| `booleanGroup`    | Base, Styled, Container | `op: 'union' \| 'subtract' \| 'intersect' \| 'exclude'`; 1+ shape children (slice 2a notes)                                                                                                                                                     | 2     |
| `repeatGrid`      | Base, Container         | `width`, `height`, `columns`, `rows`, `colGap`, `rowGap`, the template cell is its only child (no `cellId`; slice 2a notes); `overrides: Record<string /* "col,row" */, Record<NodeId, CellOverride>>` for per-cell text/image data             | 2     |
| `symbolMaster`    | Base, Container         | `states: { id; name; overrides: Record<NodeId, NodeOverride> }[]`, `defaultStateId`                                                                                                                                                             | 2     |
| `symbolInstance`  | Base, Container         | `masterId`, `stateId`; its children are materialized copies, each carrying `sourceId` (the master node it mirrors); an override = a prop that differs from the source, listed in `overridden: Record<NodeId, OverriddenProps>` (slice 2a notes) | 2     |
| `scrollGroup`     | Base, Container         | `axis: 'vertical' \| 'horizontal' \| 'both'`, `viewport: { x; y; width; height }`                                                                                                                                                               | 2     |
| `video`, `lottie` | Base, `strokes`         | `width`, `height`, `resourceId`, `autoplay`, `loop`                                                                                                                                                                                             | 2     |

`CharacterStyle = { fontFamily; fontStyle; fontSize; color: Color; letterSpacing /* 1/1000 em */; lineHeight?: number /* px, absent = auto */; underline; strikethrough; textTransform: 'none' | 'uppercase' | 'lowercase' | 'titlecase'; baseline: 'normal' | 'superscript' | 'subscript' }`. Text color lives in runs, so `text` has no `fills`. Required fields are always present; optional fields are **omitted, never `undefined`**, so JSON round-trips exactly. Absent optional props mean the documented default.

### 3. Validation on load: zod v4

**Chosen: `zod` 4.x** (MIT, zero dependencies; pin the exact version, Security reviews the new runtime dependency). The zod schemas in `packages/model/src/schema/` are the single source of truth:

- TS types are `z.infer<…>` (no hand-written duplicates); `Node` is `z.discriminatedUnion('type', […])`; every object is `z.strictObject` (unknown keys are errors, so typos and newer-version data fail loudly rather than being silently dropped; extension data goes in `pluginData`).
- Because nodes are normalized (children are ids), the schema has **no recursion**, which keeps zod inference and `toJSONSchema` simple and fast.
- `z.toJSONSchema(DocumentSchema)` is written to `packages/model/schema/bp-document.schema.json` by a script; a unit test fails if the committed file drifts. It documents the format for `io`, plugins and external tools.
- Rejected: hand-written validators + hand-written types + hand-written JSON Schema. No dependency, but three artifacts that drift; error-path reporting would be ours to build. ajv + JSON Schema as the source: weaker TS inference and a larger dependency.

**Referential checks** (`checkReferences(doc)`, plain O(n) code run after the shape check, since zod can't express them):

1. Every `nodes` key equals its node's `id`; page ids, interaction ids and asset ids are unique.
2. Every id in a `children`, `maskId`, `masterId`, `sourceId`, `destinationId`, `homeArtboardId`, flow or asset list exists and has the allowed type.
3. Each node has exactly one parent (one page or container lists it once); no node is unlisted (orphan). With 3 and a DFS from page roots using a visited set, cycles are impossible and reported if found.
4. Placement: `artboard` only in `page.children`; only container types have `children`; `maskId` is one of the group's children.
5. Text `runs` lengths are positive and sum to `text.length`; gradient stops are sorted; every `resourceId` exists in `resources`.

**Errors.** `type ValidationIssue = { path: string; code: string; message: string }`, with `path` a JSON Pointer (RFC 6901, e.g. `/nodes/r1/fills/0/color`) built from zod's `issue.path`; messages are human-readable (`expected '#rrggbbaa' color, got "red"`). At most 50 issues are returned. Validation runs on load, in tests and (dev builds only) as an assertion after each command; never per frame.

### 4. Serialization and load pipeline

`model` owns document JSON ↔ object; `io` (#8) wraps that string plus resource bytes in the `.bp` container.

```ts
function serialize(doc: BpDocument, opts?: { pretty?: boolean }): string;
type LoadError =
  | { kind: 'json'; message: string }
  | { kind: 'versionTooNew'; found: number; supported: number } // "made with a newer Blank Page"
  | { kind: 'versionInvalid' | 'migrationMissing'; message: string }
  | { kind: 'schema' | 'reference'; issues: ValidationIssue[] };
function deserialize(
  json: string,
): { ok: true; doc: BpDocument; migratedFrom?: number } | { ok: false; error: LoadError };
```

- **Canonical JSON:** object keys sorted by code-unit order at every level, arrays kept in order, numbers via `JSON.stringify` (shortest round-tripping form), `-0` written as `0`, non-finite numbers rejected by the schema. Compact by default; `pretty` (2-space) for fixtures. Same document ⇒ byte-identical output (stable diffs, hashing, golden tests). Sorting costs O(n log k) and is covered by the #55 save benchmark.
- **deserialize = `JSON.parse` → `migrate` → shape validation → `checkReferences`.** Migration runs on untyped JSON; only the final result is validated against the current schema. Nothing is repaired silently.

### In-memory records (#83)

- `doc.nodes` and `doc.resources` have **null prototypes** in every document returned by `createDocument` or `validateDocument`, and therefore by `deserialize` and `readBp`. Immer edits, undo and redo preserve them.
- **Structured clone does not.** Every receiver of a document sent through `postMessage` (today the read worker's caller) calls `withNullPrototypes`.
- A document assembled by hand (spread, raw `JSON.parse`) doesn't have them until it is validated. This is defense in depth: **`Object.hasOwn` / `ownNode` stays the required lookup rule.** Records keyed by node id inside a node (`overridden`, `overrides`) are still plain objects.
- An own `__proto__` member at any depth is refused: by `rejectProtoKey` for JSON text (a `json` error, or `corrupt` for a `.bp` manifest) and by `findForbiddenKey` for objects given to `validateDocument` (`forbidden_key`).
- The ids `__proto__`, `constructor` and `prototype` are reserved, because Immer's `applyPatches` can't patch through them: see "Reserved ids (#243)".

### 5. Migrations

```ts
interface Migration {
  from: number;
  to: number;
  migrate(doc: Record<string, unknown>): Record<string, unknown>;
} // to = from + 1, pure, must not mutate input
const MIGRATIONS: readonly Migration[] = []; // src/migrations/index.ts; one file per step: v1-to-v2.ts …
function migrate(
  raw: unknown,
  registry = MIGRATIONS,
  target = SCHEMA_VERSION,
): { ok: true; doc: unknown; from: number } | { ok: false; error: LoadError };
```

- Reads `schemaVersion` (must be an integer ≥ 1, else `versionInvalid`); `> target` → `versionTooNew`; then applies steps `from → target` in order; a gap → `migrationMissing`. Each step sets `schemaVersion` itself.
- **Fixtures:** `packages/model/fixtures/v<N>/*.json` (pretty canonical JSON). v1 fixtures are written now and **never edited once a v2 exists**. A test loads every fixture under every `v*/` and asserts it deserializes to a valid current document (and, per step, matches `fixtures/v<N>/expected-v<N+1>/` where provided).
- **Now (current version stays 1):** the real registry is empty and is tested via the identity path (v1 fixtures load unchanged). The framework itself is tested with a **synthetic, test-only chain** passed as `registry`/`target` (`v1→v2` renames a field, `v2→v3` adds one): asserts order, purity (inputs deep-frozen), `migratedFrom`, `versionTooNew` and gap detection. No fake migration ships in the product registry.
- **Version policy:** until the first public release (#60), additive changes stay at v1 without a migration (no files exist in the wild). After it, **every** schema change bumps `SCHEMA_VERSION` with a migration and fixture, even additive ones, so older apps report `versionTooNew` instead of a strict-key error. Changing any document limit (below) counts as a schema change and bumps `SCHEMA_VERSION` too.

### 6. Slicing and forward compatibility

- **Slice 1 (this run):** ids, all shared props and paint/stroke/effect/interaction/layout types, `Document`, `Page`, `Resource`, node types `artboard`, `group`, `rectangle`, `ellipse`, `polygon`, `line`, `path`, `text`, `image`; validation, references, serialize/deserialize, migration framework, fixtures, arbitraries, tests.
- **Slice 2 (later PRs), split in two:**
  - **2a:** node types `booleanGroup`, `repeatGrid`, `symbolMaster`, `symbolInstance`, `scrollGroup`, `video`, `lottie`, plus the `sourceId` base prop and the checks they need. See "Implementation notes (slice 2a)".
  - **2b:** document-level fields `assets`, `flows`, `homeArtboardId`, `gridDefaults`, page `guides`, artboard `grid`/`guides`/`viewportHeight`, and the document-level reference table (#88 note D). See "Implementation notes (slice 2b)".
- Slice 2 is **purely additive**: new members of the `type` union and new optional fields (absent = empty), so every slice-1 document stays valid and no migration is needed. One deliberate exception in 2a: `wrong_resource_kind` also applies to slice-1 `image` nodes and image paints. That is allowed pre-release (§5), and every existing fixture already complies. Placement rules and reference checks are table-driven (`CONTAINER_TYPES`, `REF_FIELDS`, `RESOURCE_FIELDS`, `PLACEMENT_CHECKS`) so slice 2 adds rows, not new code paths. Consumers `switch` on `type` with an exhaustive `never` check, so the compiler lists every place a new type must be handled.

### 7. Package layout and API

```
packages/model/src/ids.ts            IdGenerator, randomIds, sequentialIds
packages/model/src/schema/*.ts       zod schemas + inferred types (primitives, paint, nodes, document)
packages/model/src/validate.ts       validateDocument(unknown) → { ok, doc } | { ok: false, issues }; checkReferences
packages/model/src/serialize.ts      serialize, deserialize, canonicalStringify
packages/model/src/migrate.ts        migrate(); src/migrations/ registry
packages/model/src/factories.ts      createDocument, createPage, createNode(type, props, ids)
packages/model/src/testing/          fast-check arbitraries, exported as `@bp/model/testing` (tests only)
packages/model/fixtures/v1/          version fixtures      packages/model/schema/  generated JSON Schema
```

`model` gains `zod` (dependency) and `fast-check` (devDependency); it still imports nothing from the workspace.

## Document limits (#81, slice 81b)

Every string, array and record that can grow without bound has a cap, sized so that no realistic document is rejected. They are a second line of defense behind the byte caps and the read worker's timeout (ADR 0012). `DOCUMENT_LIMITS` (`packages/model/src/schema/limits.ts`) is the single table; it isn't configurable, because it is part of what a valid document is. **Rule:** every non-exact string or array `.max()` in the schema is a document limit (a test walks the JSON Schema).

| Limit                                                        | Value                 | Note                         |
| ------------------------------------------------------------ | --------------------- | ---------------------------- |
| Keys of `nodes`; id lists (`children`, `gaps`, `components`) | 500,000               | 25× the #55 budget.          |
| Keys of `resources`                                          | 10,000                | Equals `io`'s `maxEntries`.  |
| `pages`                                                      | 1,000                 |                              |
| `name` (node, page, asset, flow, symbol state)               | 4,096                 |                              |
| `text` (node and overrides)                                  | 1,048,576             |                              |
| `runs`                                                       | 100,000               |                              |
| Path `d`                                                     | 2,097,152             | About 68,000 cubic segments. |
| `fontFamily`, `fontStyle` / `mime`                           | 256 / 255             | RFC 6838 for `mime`.         |
| `trigger.key` / `trigger.utterance`                          | 64 / 1,024            |                              |
| `stops` / `dash`                                             | 1,000 / 64            |                              |
| `fills`, `strokes`, `effects` (node and override)            | 100 each              |                              |
| `interactions` per node                                      | 100                   |                              |
| `guides` (page, artboard)                                    | 10,000                |                              |
| `states` per master                                          | 1,000                 |                              |
| `assets.colors`, `assets.characterStyles`                    | 10,000 each           |                              |
| `flows`                                                      | 1,000                 |                              |
| `pluginData`: plugin id / inner key / value                  | 256 / 256 / 1,048,576 | Provisional until #53.       |

String lengths are Unicode code points, which is what zod and JSON Schema `maxLength` count. Ids, colors, resource ids and cell keys are bounded by their patterns. Other records (`overrides`, `overridden`, cell overrides) aren't capped yet.

- A broken limit is a `schema` issue with code `limit_exceeded`. `checkDocumentLimits(doc)` finds one without zod, for writers.
- zod parses every element of a record or array before it checks the length, so `validateDocument` first walks the raw input for record and array sizes, and returns the single `limit_exceeded` issue without running zod.
- Path data is matched one segment at a time (`isPathData`), not with the single `PATH_DATA_PATTERN`, which stays as the JSON Schema `pattern`: on long data V8 throws `RangeError` (~10M characters) and JavaScriptCore (WebKit) silently fails to match valid data (from about 260k).
- It then parses the document with its nodes left as `unknown`, and node by node, stopping at 50 issues. The order of issues is shell first.

## Numeric bounds (#82)

**Decision (option 1 of #82):** every number in the schema has a finite lower and upper bound, so no single value can turn the renderer's math into `Infinity` or `NaN`. The bounds are sized so that no realistic document is rejected. Products of several bounded values stay finite in float64 and, after the view matrix, in CanvasKit's float32 (max ≈ 3.4e38). Nesting can still multiply transforms without limit, so the renderer keeps a few guards (below).

### Where the bounds live

A sibling table `NUMBER_LIMITS` in `packages/model/src/schema/limits.ts`, re-exported from `@bp/model`. It is not merged into `DOCUMENT_LIMITS`, because that table holds caps on _sizes_ (one maximum, used by `atMost` and the size walker), while these are _ranges_ on values, with their own issue code. Like `DOCUMENT_LIMITS`, it is frozen, not configurable, and changing a value is a schema change (§5). The fixed integer ranges already in the schema move into it too, so every bound is in one of the two tables.

Named schemas in `primitives.ts` replace `NumberSchema` and `NonNegativeSchema`, which are removed so that no unbounded number is left:

| Schema                 | Range                 | Used for                                                                                                                                                                                                                                                               |
| ---------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CoordinateSchema`     | ±`maxCoordinate`      | Matrix `e`, `f`; line `x1`…`y2`; guide `position`; viewport `x`, `y`; `Point` (gradient points); padding; stack `spacing` and `gaps`; `dashOffset`; shadow `x`, `y`; `transform3d.z`; every number in path `d`.                                                        |
| `LengthSchema`         | 0..`maxCoordinate`    | `width`, `height` (nodes, area and auto-height text, viewport, symbol overrides, resource metadata); `cornerRadius` (rectangle, polygon); `colGap`, `rowGap`; layout grid `gutter` and `margins`; stroke `width` and `dash` entries; `lineHeight`; `paragraphSpacing`. |
| `PositiveLengthSchema` | > 0..`maxCoordinate`  | `viewportHeight`.                                                                                                                                                                                                                                                      |
| `MatrixLinearSchema`   | ±`maxMatrixLinear`    | Matrix `a`, `b`, `c`, `d`.                                                                                                                                                                                                                                             |
| `AngleSchema`          | ±`maxAngle` (degrees) | Angular gradient `angle`; `transform3d.rotateX`, `rotateY`.                                                                                                                                                                                                            |
| `SecondsSchema`        | 0..`maxSeconds`       | Trigger `delay`; action `duration`.                                                                                                                                                                                                                                    |
| `UnitSchema`           | 0..1 (unchanged)      | Opacity, stop `offset`.                                                                                                                                                                                                                                                |

Field-specific ranges, written in place with the table's values:

| `NUMBER_LIMITS` key | Value      | Applies to                                                                  | Why                                                                                                                                   |
| ------------------- | ---------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `maxCoordinate`     | 10,000,000 | See `CoordinateSchema`, `LengthSchema`; square grid `size` is 1..this.      | 10 km at 1 px = 1 mm; far beyond any artboard. A 1e7 rectangle × a 1e4 scale is 1e11, exact to about 1e-5 in float64.                 |
| `maxMatrixLinear`   | 10,000     | Matrix `a`…`d`.                                                             | Sizes live in `width`/`height`, so real scales are near 1. Two nested levels at the cap with a 1e7 coordinate stay below 2^53 (1e15). |
| `maxAngle`          | 360        | `AngleSchema`.                                                              | Writers normalize angles; nothing needs more than one turn either way.                                                                |
| `maxSeconds`        | 3,600      | `SecondsSchema`.                                                            | Preview timers: `setTimeout` fires at once above 2^31 ms (24.8 days).                                                                 |
| `maxBlur`           | 1,000      | Shadow `blur`; background and object blur `amount` (0..this).               | #108 comment. The renderer still clamps the sigma to `MAX_SIGMA` (32).                                                                |
| `maxBrightness`     | 100        | Background blur `brightness` (±this).                                       | Percent; matches the renderer's `MAX_BRIGHTNESS`.                                                                                     |
| `maxMiterLimit`     | 100        | Stroke `miterLimit` (0..this).                                              | Stroke reach is `width × miterLimit` (≤ 1e9).                                                                                         |
| `maxFontSize`       | 10,000     | `fontSize` (> 0..this).                                                     | Bounds the text-size estimate and glyph sizes.                                                                                        |
| `maxLetterSpacing`  | 10,000     | `letterSpacing` (±this, in 1/1000 em: ±10 em).                              |                                                                                                                                       |
| `maxGridColumns`    | 100        | Layout grid `columns` (1..this, integer). Moved from `grid.ts`.             | Unchanged value.                                                                                                                      |
| `maxGridCount`      | 1,000      | Repeat grid `columns` and `rows` (1..this, integer). Moved from `nodes.ts`. | Unchanged value.                                                                                                                      |
| `maxGridCells`      | 10,000     | `columns × rows` (the `grid_too_large` check). Replaces `MAX_GRID_CELLS`.   | Unchanged value.                                                                                                                      |
| `maxPolygonSides`   | 100        | Polygon `sides` (3..this, integer).                                         | Unchanged value.                                                                                                                      |

Integers that only count things keep their existing bounds: a text run's `length` is 1..`DOCUMENT_LIMITS.maxTextLength` (new upper bound), and resource `byteLength` stays `z.int().min(0)` (zod caps it at `Number.MAX_SAFE_INTEGER`; io's byte caps bound the real size).

**Path data.** `PATH_DATA_PATTERN` can't bound magnitudes and accepts `1e400`, which `Number()` turns into `Infinity`. `isPathData` additionally checks that every number is within ±`maxCoordinate`, with the same issue code as other numbers. The pattern stays the JSON Schema `pattern`, and the JSON Schema `description` of `d` states the range (JSON Schema can't express it).

**`effects` count.** `maxEffects` stays 100. The renderer's per-node cap (`MAX_SHADOWS_PER_KIND` = 4 drop and 4 inner shadows drawn, later ones ignored; the first background blur; object blurs combined into one sigma) bounds the drawing cost whatever the count, so the file format doesn't have to copy renderer tuning. A schema cap of 4 would reject files that render correctly, and every later renderer change would become a schema change. 100 keeps the loop over effects trivial.

**Rule (tested):** in the generated JSON Schema, every `number` and `integer` has a finite lower bound (`minimum` or `exclusiveMinimum`) and a finite `maximum`. Every bound is 0, 1, 3 (polygon sides), a value of `NUMBER_LIMITS` or its negative, `DOCUMENT_LIMITS.maxTextLength` (run length) or `Number.MAX_SAFE_INTEGER` (integers only).

### Issues, migration and writers

- **Issue code.** A zod `too_big` or `too_small` on a number becomes a `schema` issue with code `out_of_range` and the message `expected a number from <min> to <max>, got <value>` (`describe` the value; say "above 0" for exclusive minimums). The string and array cases stay `limit_exceeded`.
- **No `SCHEMA_VERSION` bump, no migration.** BP is unreleased (§5): no `.bp` files exist outside development, so narrowing at v1 is allowed, as in slice 2a (`wrong_resource_kind`) and #81 (document limits). Every v1 fixture is already in range; the largest values are a translation of 381 and `rotateX` 10. After the first public release, changing any value in `NUMBER_LIMITS` bumps the version (§5).
- **Writers.** `writeBp` must not write a file that `readBp` refuses (#233). `findLimitViolation` gains a `numbers` option (default `true`) and checks every numeric field against its range, returning a violation with code `out_of_range`. `checkDocumentLimits` therefore also reports numbers, and `writeBp` throws `invalid_document` for `out_of_range` (`too_large` stays for `limit_exceeded`). The pre-zod pass in `validateDocument` passes `numbers: false`: numbers can't make zod collect millions of issues, so zod checks them node by node as usual. The walker repeats the schema's field list, so a drift test (below) checks that the two agree on every numeric field.
- **Follow-up (outside `model`, not in #82):** commands that compute numbers (drag, resize, rotate, nudge, typed values in the Property Inspector) must clamp to these ranges, so that autosave never meets `invalid_document`. Model exports the ranges for that. `clampTo(range, value)` does it; `node.move` uses it and moves its nodes as one block that stops at the edge (#239). Commands added later must clamp too.

### Renderer guards still needed

Bounded inputs make each node's own math finite. These cases remain:

1. **Nested transforms.** World matrices are products along the parent chain (up to `MAX_DEPTH` = 256), so 1e4 per level can still overflow. `drawNode` and hit-testing already skip a node whose world determinant is zero or not finite. Add one shared `isRenderableMatrix(m)` in `matrix.ts`: every entry finite, determinant finite and non-zero, and every entry within ±`MAX_WORLD_ENTRY` = 1e18, so that the entry × a 1e7 coordinate × zoom·dpr (≤ 64 × 4) stays well within float32 (about 2.6e27). Use it in `drawNode`, hit-testing and `bounds.ts` (`boundsInSpace`). Bounds of a node with an unusable matrix are `null`, never `NaN`.
2. **Path parsing.** `parsePathData` stops at the first non-finite number, as it already does at an unknown command. This is defense in depth for documents that commands build before validation.
3. **Tiny dashes.** A bounded dash can still be tiny (for example `[0.001, 0.001]` on a 1e7 rectangle: about 2e10 segments). Skia gives up above 1,000,000 segments, and far fewer already stall a frame. Add `MAX_DASH_SEGMENTS` = 10,000 per stroke: when the outline's perimeter estimate (`2 × (width + height)` of its local box) divided by the dash period exceeds it, the stroke is drawn solid. Dashes that small look solid at any zoom where the whole shape is visible.
4. **Effects.** The existing clamps (`MAX_SIGMA`, `MAX_OFFSET`, `MAX_BRIGHTNESS`, `MAX_SHADOWS_PER_KIND`) stay. Some are now redundant, but they're cheap.
5. **Not needed:** stroke reach (≤ 1e9), repeat grids (1,000 × 2e7 = 2e10), text size estimates (at most `maxTextLength` lines × a 1e7 line height = 1e13), grid overlays (already capped per frame) and zero sizes (valid, and already handled where a division could happen) all stay finite.

### Tests (#62)

**Model (Vitest):**

- Each named schema and field-specific range: the bounds are accepted; just outside them (for example `max * (1 + 1e-12)`, `-max`, `0` for exclusive minimums, `1e308`) is rejected with `out_of_range` at the right pointer and a message naming the range and the value.
- A document with `width: 1e308`, a matrix entry of `1e308` and shadow `x: 1e308` is rejected by `validateDocument` / `deserialize` with those issues; no `RangeError`.
- Path `d`: `M 10000000 0` is accepted; `M 10000001 0` and `M 1e400 0` are rejected with `out_of_range`.
- The one-table rule above, by walking `z.toJSONSchema(DocumentSchema)` (like the `DOCUMENT_LIMITS` test).
- Drift between the walker and the schema: for every numeric leaf of every v1 fixture, set it just above its maximum and just below its minimum; `validateDocument` and `checkDocumentLimits` both report `out_of_range` at the same path. In-range fixtures give `null`.
- The pre-zod pass ignores numbers (`numbers: false`): an out-of-range number gives zod's per-node issue, not an early single issue.
- `arbNumber`, `arbNonNegative`, `fontSize` and square grid `size` arbitraries generate only in-range values (renamed after the new schemas); the existing property "every generated document validates" keeps passing.
- v1 fixtures load unchanged; `packages/model/schema/bp-document.schema.json` is regenerated and its drift test passes.

**io:** `writeBp` refuses a document with an out-of-range number (`invalid_document`); `readBp` of a hand-made file with `width: 1e308` rejects with `invalid_document`.

**Render:** `isRenderableMatrix` (non-finite, singular, above `MAX_WORLD_ENTRY`); 100 nested groups each scaled by 1e4 draw without throwing, the recording backend receives no non-finite number, bounds are `null` (not `NaN`) and hit-testing returns nothing; `parsePathData` stops at a non-finite number; a 1e7 rectangle with dash `[0.001, 0.001]` is recorded without a dash, and a normal dash is kept.

### Settled while implementing #82

Smallest choices made where the note above was silent or didn't fit the code:

- **Ranges as data.** `limits.ts` also exports `NUMBER_RANGES` (one `{ min, max, exclusiveMin?, int? }` per named schema and field-specific range, built from `NUMBER_LIMITS`), `rangeMessage` and `inRange`. `numberIn(range)` in `primitives.ts` builds every number schema from it, and the limit walker reads the same table, so the schema and the walker can't disagree on a value. Integer ranges use `z.int({ abort: true })`, so a value beyond the safe-integer range gets one `out_of_range` issue (with this message), not zod's second one. A fraction stays zod's `invalid_type`.
- **Exclusive minimums** read `expected a number above 0 and at most <max>, got <value>`.
- **Path data.** `isPathData` stays a pure format check (it must keep agreeing with `PATH_DATA_PATTERN`, which accepts any magnitude). A separate `pathDataOutOfRange(d)` returns the first number outside ±`maxCoordinate` as written (cut to 40 characters); the schema and the walker both run it after the format check, so a malformed path is only `invalid_format`.
- **The walker** checks numeric fields by name wherever they appear on a node (as it already did for strings), not per node type; a field a type doesn't have is zod's `unrecognized_keys` anyway. The drift test reads each field's range back from zod's message and pushes the value one past each end.
- **Renderer.** There is no `nodeWorldMatrix`; `worldTransform` keeps returning a `Matrix`, and `boundsInSpace` returns `null` when its matrix (at any level) isn't renderable, which covers `worldBounds` and `localBounds`. Hit-testing carries the world matrix down with the point and checks it in `toLocal`, so the leaf fast path still rejects by box before allocating. The dash rule counts periods (the sum of the dash pattern, doubled when it has an odd length).
- **Arbitraries.** `arbNumber`/`arbNonNegative` became `arbInRange(range)`, `arbCoordinate`, `arbLength`, `arbMatrixLinear`, `arbAngle` and `arbSeconds`. Because `fc.double` favors its bounds, generated translations often sit at ±`maxCoordinate`. The `commands` property test runs on them as they are, because commands clamp (#239).
- **Save message.** `writeBp`'s `invalid_document` gets its own save text in `ui` (`file-errors.ts`): "This document contains a size, position or other value that Blank Page can't save. Undo your recent changes and try again."
- **Existing tests whose data changed** (none is about extreme numbers): the `maxTextLength` row splits the over-long text into two runs (one run can't exceed the text limit now), the worst-case path helper lengthens the first number with leading zeros instead of digits, and the rejection rows for number ranges expect `out_of_range` instead of `too_small`/`too_big`.

## Reserved ids (#243)

A document whose node id is `constructor` validates and loads, but undoing an edit inside that node throws. Immer 11.2.14's `applyPatches` refuses a non-final path segment that is exactly `__proto__` or `constructor` (and `prototype` on a function). Inverse patches for `nodes.constructor.name` pass through that segment. Slice 243a (#250) made undo, redo and cancel atomic, so the failure no longer corrupts history, but the undo still fails. This section closes the cause.

### Decision

- **Reserved:** exactly `__proto__`, `constructor` and `prototype`, compared case-sensitively and as the whole id, which is how Immer compares them. `Constructor`, `constructors`, `toString` and `hasOwnProperty` stay valid, since Immer patches through them. They're exported from `primitives.ts` as the frozen tuple `RESERVED_IDS`.
- **Where:** in `IdSchema` itself, so the rule covers every id kind and every place an id appears: node ids (`nodes` keys, `node.id`, every reference), page, interaction, symbol state, asset, flow and document ids, and the keys of records keyed by node id (`states[].overrides`, `overridden`, the inner keys of repeat grid `overrides`). Today only node-id keys can appear in a patch path, because the other id kinds sit in arrays that patches address by index. One rule is simpler and stays safe if a record is later keyed by another id kind. `ResourceIdSchema` (64 hex characters) and cell keys (`col,row`) can't spell these names, so they don't change. `node.insert` already parses nodes with `NodeSchema`, so it now refuses `prototype` too, which its `id in Object.prototype` check misses.
- **How:** a second `.regex()` on `IdSchema`, `RESERVED_ID_PATTERN = /^(?!(?:__proto__|constructor|prototype)$)/`, after `ID_PATTERN`. It is a regex, not `.refine()`, because zod 4.6.7 writes two regexes as `allOf: [{ pattern }, { pattern }]` in the JSON Schema, so external tools see the rule (checked), and a refinement would be invisible there. It isn't folded into `ID_PATTERN` either, because the message would then wrongly say the id doesn't match `[A-Za-z0-9_-]{1,64}`. The message is `the id "constructor" is reserved` (through `describe`). `fromZodIssues` maps an `invalid_format` issue with this `pattern`, whether on its own or inside an `invalid_key` issue (record keys), to code **`reserved_id`**, at the id's pointer (`/nodes/constructor`, `/pages/0/children/2`, `/nodes/n5/overridden/constructor`).
- **No `SCHEMA_VERSION` bump and no migration.** §5 allows narrowing at v1 before the first public release, as slice 2a (`wrong_resource_kind`), #81 and #82 did. There are no tags or releases. BP never generates these ids (`randomIds` makes 16 characters, `sequentialIds` makes `n1`…), `node.insert` already refuses `__proto__` and `constructor`, and no fixture uses them, so only hand-made files are affected. Those are refused with a clear issue, which #243's "Expected" allows. This replaces the v1→v2 plan in the #242 Architect review, which missed §5. After the first release, the same change would need v2 and a migration, and "Migration design" below records it.
- **Load:** `deserialize` returns `{ kind: 'schema' }` with `reserved_id` issues. `readBp` returns `invalid_document`, which the UI shows with the existing "damaged" text. One exception: an artboard's id is also listed in the manifest's `artboards` (`NodeIdSchema`), so the strict manifest parse fails first with `corrupt`. That's the same user-facing text, and it's accepted. Newer files are unchanged (`versionTooNew` / `newer_version`).
- **`editor.load()` calls `withNullPrototypes` (yes):** `doc = freeze(withNullPrototypes(next), true)`. This makes one sink for `createEditor` and `reset`, whatever their caller (tests, hand-built documents, future `postMessage` receivers). It returns its argument when the records are already null-prototype, so the production paths (`readBp`, `createDocument`) keep document identity and pay nothing. It doesn't fix #243 itself, since Immer checks the segment string, not the prototype. The editor still accepts unvalidated documents, and for those, 243a's atomic undo is the defense.

### Tests (#62)

- **`primitives.test.ts`:** `IdSchema` rejects each reserved id with `reserved_id` and the message above. It accepts `Constructor`, `constructors`, `_proto_`, `toString` and `hasOwnProperty`.
- **`validate.test.ts` rejection rows:** a `constructor` node (key, `id`, page child) gives `reserved_id` at `/nodes/constructor` and `/pages/0/children/<i>`, with no other codes. One row each for a page id `__proto__`, an interaction id, a state id plus `defaultStateId`, a flow id, a document id `prototype`, and an `overridden` key. Update the message snapshot.
- **#243 repro, refused:** `deserialize(serialize(doc))` of a document with rectangle `constructor` fails with `reserved_id`. This replaces `safe-keys.test.ts` "keeps an id like "constructor" that a document really has". `readBp` of such a file gives `invalid_document` whose `loadError` holds `reserved_id`, and with an artboard `constructor` it gives `corrupt`.
- **The rule's boundary works (commands):** a document with nodes `toString` and `hasOwnProperty` loads through `deserialize`. `node.rename`, then `undo`, then `redo` give the expected document each time, and so does a gesture that is cancelled.
- **`node.insert`** refuses a node id `prototype` and an interaction id `constructor` (`invalid_args`).
- **`editor.load`:** `createEditor` and `reset` with plain-prototype records give a document whose `nodes` and `resources` have null prototypes. With records that already have null prototypes, `getState().document` is the document passed in.
- **JSON Schema:** regenerate it. The `Id` def has both patterns. v1 fixtures and the arbitrary-document property still pass unchanged.
- 243a's `atomic.test.ts` keeps its assertions. Only its helper changes: it used to load its document through `deserialize`, which now refuses it, so it builds the document without validation and still covers patch failures.

### Migration design (not built; for a post-release equivalent)

A v1→v2 step on raw JSON before validation would rename each reserved id to `<id>-<k>`, with the smallest `k ≥ 1` not already used by any id of any kind in the document, assigned in canonical (sorted-key) traversal order, so the result is deterministic and matches `ID_PATTERN`. It would rewrite: `nodes` keys and `nodes.*.id`; `pages[].children[]`; container `children[]`; group `maskId`; `interactions[].action.destinationId`; instance `masterId`; any node's `sourceId`; master `states[].overrides` keys; instance `overridden` keys; repeat grid `overrides[cell]` keys; `homeArtboardId`; `flows[].startArtboardId`; `assets.components[]`. Ids that nothing references are rewritten in place: `pages[].id`, `interactions[].id`, asset and flow ids, and the document `id`. For state ids it would rewrite `states[].id`, `defaultStateId` and the `stateId` of that master's instances. On the io side, the v1 manifest's `artboards[].id` and `pageId` would have to parse under the old pattern, and `writeBp` rewrites them on the next save. Guides (by index), selection (not saved) and resources (hex) hold no ids. The step must be total and pure: rewrite only values of the expected shape, leave everything else for the validator, never throw, and never mutate its input.

### Out of scope

- `pluginData` keys (on the document and on nodes) may be `constructor`. A future command that patches inside them would hit the same Immer refusal. Decide this with #53.
- Other `Object.prototype` names: `node.insert` refuses them and the schema accepts them. That's harmless, because the stricter writer never produces a file the reader refuses.
- `writeBp` running full validation (#233 covers limits only), a specific UI message for reserved ids, and the plugin API's id checks (#53).

## Test approach (#62, Vitest)

- **Arbitraries** (`arbDocument({ maxNodes })`): generate a tree shape first (each new node picks a parent among earlier containers or a page root), then props per type; ids from `sequentialIds`; numbers from `fc.double({ noNaN: true, noDefaultInfinity: true })` with `-0` mapped to `0`; colors from 4 bytes; optional fields either omitted or set, never `undefined`.
- **Properties:** every generated document validates; `deserialize(serialize(d))` is `ok` and `toStrictEqual(d)` (the #5 acceptance criterion); `serialize` is idempotent through a round trip; key order of the input object does not change output.
- **Rejection:** table-driven malformed documents (bad color, unknown key, wrong `type`, missing field, dangling child, two parents, cycle, orphan, artboard inside group, run lengths ≠ text length, missing resource, too-new version) assert `kind`, `path` and `code`; a snapshot of messages keeps them readable.
- **Migrations:** fixtures + synthetic chain as in §5. **Schema drift:** generated JSON Schema equals the committed file.
- Fixture files sit outside `src/` (`rootDir`); tests load them with Vitest's `import.meta.glob('../fixtures/v*/*.json', { eager: true })` (add `vite/client` types to the test file).

## Implementation notes (slice 1)

Details settled while implementing slice 1; they refine the decision above without changing it.

- **Versions:** `zod` 4.6.7 (dependency) and `fast-check` 4.11.0 (devDependency), both pinned exactly.
- **Unspecified enums:** text `align` is `'left' | 'center' | 'right'`. Path data `d` is empty or starts with `M`. `passThrough` is enforced by the schema (groups use `GroupBlendMode`), not by `checkReferences`.
- **Errors:** `validateDocument` failures also carry `kind: 'schema' | 'reference'` so `deserialize` can build the `LoadError` directly. Shape issues use zod's `code` (`invalid_type`, `invalid_format`, `unrecognized_keys` (one issue per key, the key appended to `path`), `invalid_union`, `invalid_key`, `too_small`, `too_big`, `out_of_range` (a number outside its range), `invalid_value`, `reserved_id` (see "Reserved ids")); reference issues use `key_mismatch`, `duplicate_id`, `dangling_ref`, `wrong_ref_type`, `multiple_parents`, `orphan`, `cycle`, `artboard_not_root`, `mask_not_child`, `gaps_length_mismatch` (`layout.stack.gaps`, when present, must have children − 1 entries), `run_length_mismatch`, `stops_unsorted`, `missing_resource`. Descendants of an orphan or a cycle are not reported again; only the root cause is. Interaction destinations of `transition`/`autoAnimate`/`overlay` must be artboards; `scrollTo` may target any node.
- **Bounded errors:** paths and messages never echo unbounded input: pointer segments are cut to 64 chars + `…`, echoed values go through `describe()` (40 chars, JSON-quoted), and control characters (C0, DEL, C1, U+2028/2029) are written as `\uXXXX`, so a hostile file can't flood the error dialog or forge log lines.
- **`__proto__`:** zod's record parsing silently drops a `"__proto__"` member, so `deserialize` rejects that key (escaped or not) as a `json` error instead of losing data.
- **Migrations:** a step whose output does not set `schemaVersion` to its `to` is reported as `versionInvalid`.
- **JSON Schema:** reusable schemas carry `.meta({ id })`, so the generated file uses named `$defs` (`Node`, `Paint`, `Artboard`…). The drift test is a Vitest file snapshot of the Prettier-formatted output; `pnpm schema:generate` rewrites it.
- **Fixtures** are written with `serialize(doc, { pretty: true })` and then formatted by Prettier (which may put short arrays on one line), so they have canonical key order but are not byte-identical to `serialize` output. Tests compare parsed values, never bytes.
- **Test helpers:** `@bp/model/testing` also exports `sampleDocument()`, a small deterministic document with every slice-1 node type, used by the rejection table and the fixtures.
- **Performance:** the unit suite checks that a 10k-node document validates but asserts no timing (it would be flaky on shared CI runners); the < 100 ms budget stays with the #55 benchmark.

## Implementation notes (slice 2a)

Design for the seven new node types (§6). **Out of scope, slice 2b:** `assets`, `flows`, `homeArtboardId`, `gridDefaults`, page guides, artboard `grid`/`guides`/`viewportHeight`, and the document-level ref table. Everything here is additive at v1 (§5), except `wrong_resource_kind` (see §6). Rules start strict on purpose: loosening a rule later never breaks a file, but tightening one does.

### Changes to §2

- **`symbolMaster` is not Styled.** An XD component is a group of layers with no fill of its own; a background is a child shape. That way the master and its instances are both group-like, and drawing an instance just means drawing its children.
- **`repeatGrid` has no `cellId`.** The template cell is the grid's only child. A `cellId` that has to agree with `children` would be the kind of redundancy §1 avoids for parent pointers.
- **`overridden` values are objects, not `string[]`.** `{ text: true, fills: true }` can't hold duplicates, so it needs no uniqueness check.

### Shapes (`schema/nodes.ts`)

```text
// Props a master state, an instance or a repeat-grid cell may override. Shared by all three.
const OVERRIDABLE_PROPS = ['visible', 'opacity', 'transform', 'fills', 'strokes', 'effects', 'width', 'height', 'text', 'resourceId'] as const;
NodeOverride   = strictObject({ visible?: boolean; opacity?: Unit; transform?: Matrix; fills?: Paint[]; strokes?: Stroke[];
                                effects?: Effect[]; width?: NonNegative; height?: NonNegative; text?: string; resourceId?: ResourceId })
OverriddenProps = strictObject({ [k in OVERRIDABLE_PROPS]?: z.literal(true) })
CellOverride   = strictObject({ text?: string; resourceId?: ResourceId })      // XD data drop: text and images only
CellKey        = /^(0|[1-9][0-9]{0,3}),(0|[1-9][0-9]{0,3})$/                    // "col,row", zero-based
SymbolState    = strictObject({ id: Id; name: string; overrides: record(NodeId, NodeOverride) })
Viewport       = strictObject({ x: number; y: number; width: NonNegative; height: NonNegative })

booleanGroup   Base(BlendMode) + Styled + children: array(NodeId).min(1)          + op: enum(union, subtract, intersect, exclude)
repeatGrid     Base(GroupBlendMode) + children: array(NodeId).length(1) + width, height: NonNegative
               + columns, rows: int 1..1000 + colGap, rowGap: NonNegative + overrides: record(CellKey, record(NodeId, CellOverride))
symbolMaster   Base(GroupBlendMode) + Container + states: array(SymbolState).min(1) + defaultStateId: Id
symbolInstance Base(GroupBlendMode) + Container + masterId: NodeId + stateId: Id + overridden: record(NodeId, OverriddenProps)
scrollGroup    Base(GroupBlendMode) + Container + axis: enum(vertical, horizontal, both) + viewport: Viewport
video, lottie  Base(BlendMode) + strokes + width, height: NonNegative + resourceId + autoplay: boolean + loop: boolean
BaseProps      + sourceId?: NodeId   // only on nodes inside a symbolInstance (see below)
```

- **No `layout` on `booleanGroup` or `repeatGrid`.** Stacks and padding mean nothing there. The `gaps_length_mismatch` row reads `layout` only when the node has it (`'layout' in node`).
- **`passThrough`** (`GroupBlendMode`) is allowed on the group-like containers `repeatGrid`, `symbolMaster`, `symbolInstance` and `scrollGroup`. It is not allowed on `booleanGroup`, which paints one merged shape.
- New schemas get `.meta({ id })`: `BooleanGroup`, `RepeatGrid`, `CellOverride`, `SymbolMaster`, `SymbolState`, `NodeOverride`, `OverriddenProps`, `SymbolInstance`, `ScrollGroup`, `Viewport`, `Video`, `Lottie`. Add them to the union **after** `image`, and add every container type to `CONTAINER_TYPES`.
- Child counts are checked by the schema (zod `too_small`/`too_big`), so they need no new codes. That's why `createNode` throws a `TypeError`, as it already does for `image`, when a required reference is missing: `booleanGroup` without `children`, `repeatGrid` without exactly one child, `symbolInstance` without `masterId`/`stateId`, and `video`/`lottie` without `resourceId`. The `symbolMaster` default is one state, `{ id: ids(), name: 'Default State', overrides: {} }`, which is also its `defaultStateId`.
- **No upper bound on `columns × rows` in zod.** The product is checked by `grid_too_large` (at most 10,000 cells). That keeps the render-time expansion inside #55.

### Semantics the validator relies on

- **booleanGroup:** children are operands in z-order. The first child is the base for `subtract`. Children's own paints are ignored, and the result is painted with the group's `fills`/`strokes`. One child is allowed, because the result is just that child's shape. That leaves the group valid while someone edits it: deleting an operand doesn't have to collapse the group in the same command.
- **repeatGrid:** cells are **not materialized**, unlike symbols, because there can be up to 10,000 of them. Cell `(c, r)` is the template translated by `c·(cellWidth + colGap)` and `r·(cellHeight + rowGap)`, where the cell size is the template's bounds, and the whole grid is clipped to `width`/`height`. `"0,0"` is the template itself, so it can't take an override. A `text` override takes the target's first run style (`DEFAULT_CHARACTER_STYLE` if it has no runs).
- **Symbols are materialized (this confirms the risk in "Consequences").** An instance's descendants are full copies with their own ids. Each copy carries `sourceId`, the id of the node it mirrors **in the master of its nearest `symbolInstance` ancestor**. A nested instance's copies therefore point into the nested master, not into the outer master. Each copy already has its state and instance overrides applied, so the renderer and hit-testing just walk the children. `overridden` only records which props are pinned, so master edits don't overwrite them. The validator checks structure, never values.
- **States:** the `defaultStateId` state has empty `overrides`, because the master's stored props _are_ the default state. A `NodeOverride` `text` follows the same first-run-style rule as `CellOverride`. `runs` is not overridable in 2a (adding it later is additive).
- **scrollGroup:** children are clipped to `viewport` (local coordinates). The scroll offset is runtime-only and is never saved.

### `validate.ts`

**Context for checks (#88 note D).** `PLACEMENT_CHECKS[].check` and `RESOURCE_FIELDS[].collect` become `(node, ctx)`. `ctx: CheckContext = { hasNode, nodeAt, reached(id), isDescendant(id, ancestorId), nearest(id, type) }`. The reachability DFS fills it in O(n): pre/post-order numbers make `isDescendant` O(1), and the nearest `symbolInstance`/`symbolMaster` ancestor is passed down as the DFS goes. Placement checks therefore move **after** the reachability pass. Rows skip unreached nodes (their orphan/cycle is the root cause) and skip refs that are already reported as `dangling_ref`/`wrong_ref_type`. Issue order changes, so update the message snapshot.

**#88 note B:** the `resourceId` row is keyed on `'resourceId' in node`, so it covers `image`, `video` and `lottie` without type checks. **#88 note C:** export named row types `RefField`, `ResourceField`, `PlacementCheck`, `CheckContext`, `Ref`, `ResourceRef` and `PlacementProblem` from `validate.ts`/`index.ts`. They describe validator internals, so they are not for re-export from the plugin API (#53).

| Table                | New rows                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONTAINER_TYPES`    | `booleanGroup`, `repeatGrid`, `symbolMaster`, `symbolInstance`, `scrollGroup`                                                                                                                                                                                                                                                                                          |
| `REF_FIELDS`         | `masterId` (allowed `['symbolMaster']`); `sourceId` (any); the keys of `states[i].overrides`, `overridden` and `overrides[cell]` (any; scope checked below). All of them can report `dangling_ref`/`wrong_ref_type`                                                                                                                                                    |
| `RESOURCE_FIELDS`    | `ResourceRef` gains `kind?: ResourceKind`. `resourceId`: kind = `node.type` (the kind names match). `fills`/`strokes` image paints: `'image'`. `states`: `NodeOverride.resourceId` (kind = target node's type via `ctx`) and image paints in override `fills`/`strokes`. `overrides`: `CellOverride.resourceId` (`'image'`). Override paints also get `stops_unsorted` |
| `PLACEMENT_CHECKS`   | every per-node code in the list below                                                                                                                                                                                                                                                                                                                                  |
| `checkSymbols` (new) | the document-level pass for `symbol_cycle` and `instance_structure_mismatch`. It runs last and skips instances whose master is dangling, of the wrong type or on a cycle                                                                                                                                                                                               |

**New reference codes** (existing codes are reused where they fit: `duplicate_id` for state ids repeated within one master, `dangling_ref`, `wrong_ref_type` and `missing_resource`):

- `wrong_resource_kind`: the resource exists, but its `kind` doesn't match the ref (for example, a `video` node pointing at an `image` resource, or an image paint pointing at a `font`).
- `child_type_not_allowed`: a `booleanGroup` child is not one of `rectangle`, `ellipse`, `polygon`, `path` or `booleanGroup`.
- `grid_too_large`: `columns × rows > 10000`.
- `nested_grid_too_large` (#101): a repeat grid inside other grids' templates draws `columns × rows` times the product of its grid ancestors' `columns × rows` cells; that product must be at most 10000 too, or nested grids would multiply draw work up to 10000^N. Reported at the innermost grid that pushes the product over the cap (not below an ancestor already over it, and not on a grid that is `grid_too_large` by itself). Instance copies are real nodes, so a grid reached through a component instance in a template counts. Computed with one memoized walk up the grid ancestors, O(grids).
- `cell_out_of_range`: an `overrides` key has `col ≥ columns`, `row ≥ rows`, or is `"0,0"`.
- `override_target_outside`: a `states[i].overrides` key is not a strict descendant of the master, an `overridden` key is not a strict descendant of the instance, or an `overrides[cell]` key is not the template or inside it.
- `override_not_applicable`: an override or `overridden` prop isn't a key of the target's type. For a repeat-grid cell, `text` needs a `text` target and `resourceId` needs an `image` target. Use one `NODE_KEYS: Record<NodeType, Set<string>>` derived from `NodeSchema.options`, never a hand-written list.
- `unknown_state`: `defaultStateId` is not one of the master's own states, or an instance's `stateId` is not one of its master's states.
- `default_state_overridden`: the default state has non-empty `overrides`.
- `master_nested`: a `symbolMaster` has a `symbolMaster`, `symbolInstance` or `repeatGrid` ancestor. Nesting a component goes through instances. A master inside a grid cell or an instance copy would duplicate the master.
- `source_outside_instance`: a node has `sourceId`, but no `symbolInstance` ancestor.
- `source_not_in_master`: `sourceId` is not a strict descendant of the master of the node's nearest instance.
- `instance_structure_mismatch`: the instance doesn't mirror its master. Starting at (instance, master) and recursing: `copy.children.map(c => sourceId of c)` must equal `source.children` (same order), every copy needs a `sourceId`, copy and source must have the same `type`, and nested instance copies must have the same `masterId` as their source. The walk does not go into a nested instance; that one is checked against its own master. Report the first mismatch per instance, at the copy's `children`.
- `symbol_cycle`: build the edges master → `masterId` of every instance among its descendants, then DFS. Every master on a cycle is reported once at `/nodes/<masterId>`. Direct (M contains an instance of M) and indirect (M1 → M2 → M1) cycles are both caught.

Every pass stays O(n + refs), within #55.

### Tests (#62)

- **Arbitraries.** `arbDocument` generates every type with these rules:
  - Resources are generated per kind. `image`/`video`/`lottie` nodes fall back to `rectangle` when there's no resource of that kind.
  - Candidate parents are filtered by the rules above: `booleanGroup` takes only the allowed shapes, `repeatGrid` never becomes a parent candidate, and `symbolMaster` never goes under a master, instance or grid.
  - `booleanGroup` and `repeatGrid` each get one forced child when created: a `rectangle` for the boolean, and a `group` for the grid so that later nodes can join the cell.
  - **Instances are built in the final `.map`, after props exist.** Masters are numbered in creation order. An instance may only reference a master with a lower number than its nearest enclosing master, which makes cycles impossible.
  - The master's subtree is copied with an id map (`${instanceId}_${id}`). The copy's `sourceId` is the original's `sourceId ?? id`. The map rewrites `maskId`, interaction ids and the keys of `overridden`/`overrides`, and keeps `destinationId`. Masters are processed in number order, so nested instances already exist when they get copied.
  - `stateId`, state overrides and `overridden` are picked with pre-drawn `fc.nat()` values from targets and props that apply.
  - Put the copy in a pure helper, `materializeInstance(doc, masterId, instanceId, ids)`, in `packages/model/src/symbols.ts`. Arbitraries and `sampleDocument` use it now, and #6's "make component" and master-edit commands will use it later.
- **Coverage.** A test checks that, with a fixed seed, every `NODE_TYPES` member appears in at least one of 200 generated documents, so the property tests really exercise all types. The existing properties (validate, round trip, idempotence, key order) stay as they are.
- **Sample and fixture.** Extend `sampleDocument()` with a new page `p2` and nodes `n11`+ only, so every existing path stays the same: artboard [master (rect bg, text), instance in a non-default state with one `overridden` text, repeatGrid [group [image, text]] with a `"1,0"` override, scrollGroup [booleanGroup [rect, ellipse], video, lottie]], plus `video`/`lottie` resources. Add **`fixtures/v1/all-node-types-2a.json`** from it (written the same way as the slice-1 fixtures). `all-node-types.json` is **not** edited.
- **Rejection table: one row per new code**, plus these:
  - `override_target_outside` and `override_not_applicable`: one row each for a state, an instance and a grid.
  - `unknown_state`: default and instance.
  - `cell_out_of_range`: col, row and `"0,0"`.
  - `instance_structure_mismatch`: missing copy, extra copy, reordered, type differs, missing `sourceId`, and nested `masterId` differs.
  - `symbol_cycle`: direct and indirect.
  - `wrong_resource_kind`: a video node, and an image paint on a font.
  - Shape rows: a `booleanGroup` with 0 children (`too_small`), a `repeatGrid` with 2 children (`too_big`), `columns: 0` and `1.5`, `colGap: -1`, cell key `"a,b"` (`invalid_key`), `passThrough` on `booleanGroup`, an unknown key in `NodeOverride`, `overridden` value `false`, and `states: []`.
- **Factories.** `createNode` gets a per-type props table so that every type passes `NodeSchema`, plus throw rows for the missing required references.
- **JSON Schema.** Regenerate with `pnpm schema:generate` and review the new `$defs` in the PR diff.

### Settled while implementing 2a

Smallest choices made where the note above was silent or ambiguous:

- **Skipping refs already reported** is generic: a placement problem whose path equals a path already reported as `dangling_ref`/`wrong_ref_type` is dropped. This also applies to the slice-1 `mask_not_child` row, so a dangling `maskId` now yields only `dangling_ref` (the "dangling mask" rejection row was updated). Resource rows still run on every node, as in slice 1; only placement rows skip unreached nodes. Placement rows also skip a node whose key differs from its id (`key_mismatch` is the root cause).
- **Issue paths:** `grid_too_large` and `master_nested` are reported at the node (`/nodes/<id>`). `instance_structure_mismatch` is reported at `/nodes/<copy>/children`, where `<copy>` is the instance or the copy inside it whose children differ; type and nested-`masterId` differences are reported at the parent copy's `children` too. Duplicate state ids are checked with the other id checks (step 1), at `/nodes/<masterId>/states/<i>/id`.
- **`CheckContext.nearest`** tracks `repeatGrid` as well as `symbolInstance` and `symbolMaster`, because `master_nested` needs it. `createCheckContext(doc)` is exported so tests and tools can call table rows directly. `TrackedAncestor` and `PathSegment` are exported with the other row types.
- **`materializeInstance(doc, masterId, instanceId, ids)`** takes `ids: (originalId) => string` (a plain `IdGenerator` also fits) and returns `{ children, nodes }`; the caller sets the instance's `children` and adds `nodes`. It copies the master's values as they are and does not apply state or instance overrides (that is the caller's job, as in `sampleDocument`). It throws a `TypeError` if `masterId` is not a symbolMaster or if `instanceId` is inside that master.
- **Schema exports:** `OVERRIDABLE_PROPS`, `NODE_KEYS`, `NUMBER_LIMITS`, `CELL_KEY_PATTERN` and `RESOURCE_KINDS`/`ResourceKind`.
- **Arbitraries:** node types get extra weight on `symbolMaster`/`symbolInstance` (otherwise few documents hold both). An instance outside any master may use any master, so masters are bound after the tree is built; an instance with no master it may use becomes a `group`. Half of the repeat-grid templates also get a forced `text` child so cell overrides have targets. An instance's `layout.stack.gaps`, when generated, is resized to its copies after materialization.
- **Sample:** the existing "duplicate page id" row now inserts its page at index 1 (`/pages/1/id` as before), because the sample has a second page.

### Open questions (not blocking; decide in review or later)

1. Can XD gaps be negative (overlapping cells)? 2a uses `NonNegative`; loosening it later is additive.
2. Can booleans take `text`/`line`/`group` operands? 2a says no; widening `child_type_not_allowed` later is additive.
3. Do instances need per-instance `runs` (style) overrides, or added children? Neither is in 2a; both would be additive.

## Implementation notes (slice 2b)

Design for the document-level fields (§6). Every new field is optional (absent = empty/none), so every existing fixture stays valid at v1 (§5) with no migration. Same rule as 2a: start strict, loosen later.

### Decisions

- **Flows and home are document-level, not per page.** XD has one canvas per document, and its flow list and home are document-wide. BP's pages only organize the canvas: interactions already cross pages (`destinationId` may name any artboard), and Preview and the flows menu list the whole document. Per-page lists would add a second home concept with no XD counterpart. A flow may start on any page.
- **`homeArtboardId` is independent of `flows`.** It is where Preview opens when no artboard is selected. It need not be a flow start, and a document may have a home and no flows. `flows` are the named starting points used for sharing and the flows menu.
- **Nodes don't reference assets.** Color and character-style assets are named values. Editing an asset is a command (#6) that replaces matching values in the document, which is what users see in XD. A link field on paints/runs (`assetId?`) would be additive later. Only `assets.components` holds references.
- **`assets.components` is panel order, not a registry.** Every master is a component, whether listed or not. Masters not listed appear after the listed ones, in DFS order from the page roots. Requiring every master to be listed would make the 2a fixture invalid, so it would not be additive.
- **Grids are copied, not linked.** Turning on an artboard grid copies `gridDefaults` (or built-in values when it's absent) into the artboard's `grid`. "Make Default" copies the artboard's `grid` into `gridDefaults`. Changing the defaults never changes existing artboards. Layout and square grids toggle independently, so both may be visible at once.
- **Layout-grid column width is derived, not stored:** `(artboard.width − left − right − (columns − 1) · gutter) / columns`, clamped at 0 when drawn. Storing it would be redundant (like `cellId` in 2a), and resizing an artboard would then need a cross-field fix-up.
- **Guides have no ids.** Commands address them by index. Page guides use page coordinates and span the pasteboard. Artboard guides use the artboard's local coordinates and are drawn only inside it. A guide outside the bounds is kept, so resizing never loses data.

### Shapes

New file `schema/grid.ts` (shared by `nodes.ts` and `document.ts`). Every object is a `strictObject` with `.meta({ id })` named as below.

```text
Guide          = { orientation: enum(vertical, horizontal); position: Number }   // vertical: x = position
LayoutGrid     = { visible: boolean; columns: int 1..100; gutter: NonNegative;
                   margins: { top, right, bottom, left: NonNegative }; color: Color }
SquareGrid     = { visible: boolean; size: number ≥ 1; color: Color }
GridSettings   = { layout?: LayoutGrid; square?: SquareGrid }                    // {} is valid and means absent; factories never write it
ColorAsset     = { id: Id; name: string; color: Color }                           // name '' = panel shows the hex value
CharacterStyleAsset = { id: Id; name: string; style: CharacterStyle }
Assets         = { colors: ColorAsset[]; characterStyles: CharacterStyleAsset[]; components: NodeId[] }
Flow           = { id: Id; name: string; startArtboardId: NodeId }

Document  + assets?: Assets; flows?: Flow[]; homeArtboardId?: NodeId; gridDefaults?: GridSettings
Page      + guides?: Guide[]
Artboard  + grid?: GridSettings; guides?: Guide[]; viewportHeight?: number > 0
```

- `margins` is its own `.meta({ id: 'Margins' })` object. Gradient color assets are not in 2b. If XD parity needs them, they become a new `assets.gradients` list (additive), so `ColorAsset` never turns into a union.
- Array order is meaningful and kept: `colors`, `characterStyles` and `components` are panel order, `flows` is menu order, and `guides` is creation order. `createDocument`, `createPage` and `createNode('artboard')` write none of the new fields.
- `viewportHeight` (vertical scrolling in Preview): the artboard scrolls when `viewportHeight < height`. Equal is written as absent, so there's one form. A command that makes `height ≤ viewportHeight` must drop `viewportHeight` in the same patch.

### `validate.ts`

**Document-level reference table (#88 note D).** Two new exported tables, run by `checkReferences` with no hand-written branches. Their paths are from the document root, not below `/nodes/<id>`.

```ts
export interface DocRefField {
  field: string;
  collect(doc: BpDocument): Ref[];
}
export interface DocCheck {
  code: string;
  check(doc: BpDocument, ctx: CheckContext): PlacementProblem[];
}
export const DOC_REF_FIELDS: readonly DocRefField[];
export const DOC_CHECKS: readonly DocCheck[];
```

`DOC_REF_FIELDS` runs right after `REF_FIELDS`, with the same `dangling_ref`/`wrong_ref_type` logic and the same `badRefs` set. `DOC_CHECKS` runs after `PLACEMENT_CHECKS` and before the per-node content checks, and it drops problems at paths in `badRefs`. Export both, plus `DocRefField` and `DocCheck`, from `index.ts`, like the 2a row types (not for the plugin API).

| Table              | New rows                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOC_REF_FIELDS`   | `homeArtboardId` → `['artboard']` at `/homeArtboardId`; `flows` → `['artboard']` at `/flows/<i>/startArtboardId`; `components` → `['symbolMaster']` at `/assets/components/<j>` |
| `DOC_CHECKS`       | `duplicate_flow_start`                                                                                                                                                          |
| `PLACEMENT_CHECKS` | `viewport_height_out_of_range`                                                                                                                                                  |
| step 1 (id checks) | `duplicate_id` for asset ids, flow ids and component entries (below)                                                                                                            |

**Uniqueness (step 1, existing `duplicate_id`):** color and character-style asset ids share one namespace, reported at the later entry (`/assets/colors/<i>/id` or `/assets/characterStyles/<i>/id`, with colors first). Flow ids are unique at `/flows/<i>/id`. A master listed twice in `components` is reported at the later `/assets/components/<j>`. Asset and flow ids may equal node or page ids, since nothing parses ids. Names may repeat: they are labels, not keys.

**New codes:**

- `duplicate_flow_start`: two flows start at the same artboard (in XD, an artboard holds at most one flow starting point). Reported at every later `/flows/<i>/startArtboardId`.
- `viewport_height_out_of_range`: `viewportHeight ≥ height`, at `/nodes/<id>/viewportHeight`. `> 0` is checked by zod (`out_of_range`).

Refs to unreached artboards or masters (orphans or cycles) aren't reported again; the orphan is the root cause. Both new passes are O(flows + components), within #55.

### Tests (#62)

- **Arbitraries.** Once the node types are known, `arbDocument` generates every new field with valid refs:
  - `assets` is omitted or set. Up to 3 colors and 2 character styles, with ids from `sequentialIds('a')`. `components` is `fc.shuffledSubarray` of the generated masters.
  - `flows`: only when artboards exist. `fc.uniqueArray` of artboard ids (at most 3, so starts are unique), with ids from `sequentialIds('f')`.
  - `homeArtboardId`: optional, any artboard.
  - `gridDefaults` and artboard `grid`: each grid type is omitted or set.
  - Page and artboard `guides`: up to 3 each.
  - `viewportHeight`: height × `fc.double({ min: 0.01, max: 0.99 })`, omitted unless `0 < v < height`.
- **Coverage.** Extend the 200-document coverage test to assert that every new optional field appears at least once: each of the three asset lists non-empty, `flows`, `homeArtboardId`, `gridDefaults.layout`/`.square`, page `guides`, and artboard `grid`/`guides`/`viewportHeight`.
- **Sample and fixture.** Add to `sampleDocument()` without changing existing paths or ids:
  - `assets`: color `c1` and character style `cs1`, `components: ['n12']`.
  - `flows`: `f1` "Main" starts at `n1`, `f2` "Components" starts at `n11`.
  - `homeArtboardId: 'n1'`, `gridDefaults` with both grid types, one guide on `p1`.
  - On `n1`: `grid` (layout grid only), two guides, and `viewportHeight` below its height.
  - Write **`fixtures/v1/document-level-2b.json`** from it. `all-node-types.json` and `all-node-types-2a.json` are **not** edited.
- **Rejection table, one row each:**
  - `dangling_ref`: `homeArtboardId`, a flow start, a component.
  - `wrong_ref_type`: `homeArtboardId` → rectangle, flow start → group, component → group.
  - `duplicate_id`: a color id reused by a character style, a flow id, a component listed twice.
  - `duplicate_flow_start`.
  - `viewport_height_out_of_range`: equal to `height`, and greater than `height`.
  - Shape rows: `viewportHeight: 0` (`out_of_range`), guide `orientation: 'diagonal'` (`invalid_value`), unknown key in `Guide`, `columns: 0` and `1.5`, `gutter: -1`, `size: 0.5`, color asset `"red"`, `assets` without `components` (`invalid_type`), an unknown key in `gridDefaults`.
- **JSON Schema.** Regenerate with `pnpm schema:generate` and review the new `$defs` (`Guide`, `LayoutGrid`, `Margins`, `SquareGrid`, `GridSettings`, `ColorAsset`, `CharacterStyleAsset`, `Assets`, `Flow`).

### Settled while implementing 2b

- **Where the shapes live:** `Guide`, `Margins`, `LayoutGrid`, `SquareGrid` and `GridSettings` are in `schema/grid.ts`. `ColorAsset`, `CharacterStyleAsset`, `Assets` and `Flow` are in `schema/document.ts`, not `grid.ts`, because `CharacterStyleAsset` needs `CharacterStyleSchema` from `nodes.ts`, which imports `grid.ts` (a cycle otherwise).
- **Doc-level paths:** `DOC_REF_FIELDS` rows return `Ref` with paths from the document root, and `DOC_CHECKS` rows return `PlacementProblem`s with root paths, so both reuse the 2a types.
- **`duplicate_flow_start`** compares start ids as written, so two flows both pointing at a dangling id get two `dangling_ref` issues and no duplicate (the later path is in `badRefs`).
- **Arbitraries** export `arbGuide` and `arbGridSettings`; the 200-document coverage check for the new fields is in `serialize.test.ts`.

### Follow-ups outside `model`

The store's delete commands (#6) must keep document-level refs valid in the same patch: deleting an artboard removes the flows that start there and clears `homeArtboardId`, and deleting a master removes it from `components`. The validator reports any miss as `dangling_ref` (dev-build assertion, §3).

## Consequences and risks

- One schema definition yields types, runtime validation and JSON Schema; adding a prop is one edit plus tests.
- Strict keys mean a file with unexpected data fails to open instead of losing data; the error names the path. Recovery tooling, if needed, can call `migrate` and show issues.
- zod adds roughly 15–20 kB gzipped to the app bundle; acceptable against #55, and `zod/mini` is a drop-in fallback if it is not.
- Load time on large documents (validation + reference pass) is O(n) and gets a #55 benchmark (target: 10k-node document validates in < 100 ms on CI hardware).
- Materialized symbol instances (slice 2) duplicate nodes, trading file size for uniform render/hit-test code; the slice-2 PR confirms this with the Engineer before implementation.
