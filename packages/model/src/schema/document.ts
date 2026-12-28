import { z } from 'zod';
import { GridSettingsSchema, GuideSchema } from './grid';
import { atMost, NUMBER_RANGES } from './limits';
import { CharacterStyleSchema, NodeSchema } from './nodes';
import {
  ColorSchema,
  IdSchema,
  NodeIdSchema,
  LengthSchema,
  numberIn,
  PluginDataSchema,
  ResourceIdSchema,
  SCHEMA_VERSION,
} from './primitives';

export const PageSchema = z
  .strictObject({
    id: IdSchema,
    name: z.string().max(...atMost('maxNameLength')),
    /** Z-ordered roots (bottom first): artboards and loose pasteboard objects. */
    children: z.array(NodeIdSchema).max(...atMost('maxNodes')),
    /** In page coordinates; creation order. */
    guides: z
      .array(GuideSchema)
      .max(...atMost('maxGuides'))
      .optional(),
  })
  .meta({ id: 'Page' });
export type Page = z.infer<typeof PageSchema>;

export const RESOURCE_KINDS = ['image', 'video', 'lottie', 'font'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Binary metadata; the bytes live in the .bp container (#8), never in the model. */
export const ResourceSchema = z
  .strictObject({
    id: ResourceIdSchema,
    kind: z.enum(RESOURCE_KINDS),
    mime: z.string().max(...atMost('maxMimeLength')),
    byteLength: numberIn(NUMBER_RANGES.byteLength),
    width: LengthSchema.optional(),
    height: LengthSchema.optional(),
  })
  .meta({ id: 'Resource' });
export type Resource = z.infer<typeof ResourceSchema>;

/** A named color; name '' = the panel shows the hex value. */
export const ColorAssetSchema = z
  .strictObject({ id: IdSchema, name: z.string().max(...atMost('maxNameLength')), color: ColorSchema })
  .meta({ id: 'ColorAsset' });
export type ColorAsset = z.infer<typeof ColorAssetSchema>;

export const CharacterStyleAssetSchema = z
  .strictObject({ id: IdSchema, name: z.string().max(...atMost('maxNameLength')), style: CharacterStyleSchema })
  .meta({ id: 'CharacterStyleAsset' });
export type CharacterStyleAsset = z.infer<typeof CharacterStyleAssetSchema>;

/** Panel contents, in panel order. `components` lists symbolMaster ids; unlisted masters are still components. */
export const AssetsSchema = z
  .strictObject({
    colors: z.array(ColorAssetSchema).max(...atMost('maxColorAssets')),
    characterStyles: z.array(CharacterStyleAssetSchema).max(...atMost('maxCharacterStyleAssets')),
    components: z.array(NodeIdSchema).max(...atMost('maxNodes')),
  })
  .meta({ id: 'Assets' });
export type Assets = z.infer<typeof AssetsSchema>;

/** A named Preview starting point. */
export const FlowSchema = z
  .strictObject({ id: IdSchema, name: z.string().max(...atMost('maxNameLength')), startArtboardId: NodeIdSchema })
  .meta({ id: 'Flow' });
export type Flow = z.infer<typeof FlowSchema>;

/** The whole document, normalized: pages list root ids, `nodes` holds every node of every page. */
export const DocumentSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Stable document id (autosave/recovery key). */
  id: IdSchema,
  pages: z
    .array(PageSchema)
    .min(1)
    .max(...atMost('maxPages')),
  /** No prototype in a created or validated document, but structured clone adds one: see `withNullPrototypes`. */
  nodes: z.record(NodeIdSchema, NodeSchema),
  /** As `nodes`: no prototype; see `withNullPrototypes`. */
  resources: z.record(ResourceIdSchema, ResourceSchema),
  pluginData: PluginDataSchema.optional(),
  assets: AssetsSchema.optional(),
  /** Menu order; document-wide, a flow may start on any page. */
  flows: z
    .array(FlowSchema)
    .max(...atMost('maxFlows'))
    .optional(),
  /** Where Preview opens when nothing is selected; independent of `flows`. */
  homeArtboardId: NodeIdSchema.optional(),
  /** Copied into an artboard's `grid` when its grid is turned on. */
  gridDefaults: GridSettingsSchema.optional(),
});
/** Named `BpDocument` to avoid clashing with the DOM `Document` type. */
export type BpDocument = z.infer<typeof DocumentSchema>;
