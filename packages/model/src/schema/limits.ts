/**
 * Upper bounds on everything in a document that can grow without bound (ADR 0002 "Document limits"). They are part of
 * what a valid document is, so they are not configurable. Every non-exact string or array `.max()` in the schema must
 * use this table. String lengths are what zod and JSON Schema count: Unicode code points.
 */
export const DOCUMENT_LIMITS = Object.freeze({
  /** Keys of `nodes`; also the longest list of node ids (`children`, `gaps`, `components`). */
  maxNodes: 500_000,
  /** Keys of `resources`. */
  maxResources: 10_000,
  maxPages: 1_000,
  /** Node, page, color asset, character-style asset, flow and symbol-state names. */
  maxNameLength: 4_096,
  /** A text node's `text`, and the `text` of symbol-state and repeat-grid cell overrides. */
  maxTextLength: 1_048_576,
  maxRuns: 100_000,
  /** Path `d`. Also keeps `PATH_DATA_PATTERN` away from the regex engine's stack limit (~10M characters on V8). */
  maxPathDataLength: 2_097_152,
  /** `fontFamily` and `fontStyle`. */
  maxFontLength: 256,
  maxMimeLength: 255,
  maxTriggerKeyLength: 64,
  maxUtteranceLength: 1_024,
  /** Gradient stops of one paint. */
  maxStops: 1_000,
  maxDash: 64,
  maxFills: 100,
  maxStrokes: 100,
  maxEffects: 100,
  /** Per node. */
  maxInteractions: 100,
  /** Per page or artboard. */
  maxGuides: 10_000,
  /** Per symbol master. */
  maxStates: 1_000,
  maxColorAssets: 10_000,
  maxCharacterStyleAssets: 10_000,
  maxFlows: 1_000,
  /** Provisional until #53: `pluginData` plugin ids and inner keys. */
  maxPluginKeyLength: 256,
  /** Provisional until #53. */
  maxPluginValueLength: 1_048_576,
});
export type DocumentLimit = keyof typeof DOCUMENT_LIMITS;

/** The argument of a schema's `.max()`: `abort` makes a failing length skip the checks after it (the regexes). */
export const atMost = (limit: DocumentLimit) => [DOCUMENT_LIMITS[limit], { abort: true }] as const;
