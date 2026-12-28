import { z } from 'zod';
import { NUMBER_RANGES } from './limits';
import { ColorSchema, CoordinateSchema, LengthSchema, numberIn } from './primitives';

/** A ruler guide. `vertical` guides sit at x = position, `horizontal` ones at y = position. Addressed by index. */
export const GuideSchema = z
  .strictObject({ orientation: z.enum(['vertical', 'horizontal']), position: CoordinateSchema })
  .meta({ id: 'Guide' });
export type Guide = z.infer<typeof GuideSchema>;

export const MarginsSchema = z
  .strictObject({
    top: LengthSchema,
    right: LengthSchema,
    bottom: LengthSchema,
    left: LengthSchema,
  })
  .meta({ id: 'Margins' });
export type Margins = z.infer<typeof MarginsSchema>;

/** Column width is derived: (width − left − right − (columns − 1) · gutter) / columns. */
export const LayoutGridSchema = z
  .strictObject({
    visible: z.boolean(),
    columns: numberIn(NUMBER_RANGES.gridColumns),
    gutter: LengthSchema,
    margins: MarginsSchema,
    color: ColorSchema,
  })
  .meta({ id: 'LayoutGrid' });
export type LayoutGrid = z.infer<typeof LayoutGridSchema>;

export const SquareGridSchema = z
  .strictObject({ visible: z.boolean(), size: numberIn(NUMBER_RANGES.squareGridSize), color: ColorSchema })
  .meta({ id: 'SquareGrid' });
export type SquareGrid = z.infer<typeof SquareGridSchema>;

/** `{}` is valid and means "none"; factories never write it. */
export const GridSettingsSchema = z
  .strictObject({ layout: LayoutGridSchema.optional(), square: SquareGridSchema.optional() })
  .meta({ id: 'GridSettings' });
export type GridSettings = z.infer<typeof GridSettingsSchema>;
