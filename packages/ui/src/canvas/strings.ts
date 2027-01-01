// User-facing text over the canvas. Moves to the catalog with i18n (#54).

export const CANVAS_NOTICE = {
  /** The last frame left content out because it ran out of its node-visit budget (#286). */
  incomplete: 'Some content isn’t shown. This document is too large to draw completely.',
} as const;
