import {
  DOCUMENT_LIMITS,
  inRange,
  NUMBER_RANGES,
  rangeMessage,
  type DocumentLimit,
  type NumberRangeName,
} from './schema/limits';
import { isPathData, pathDataOutOfRange, pathNumberMessage } from './schema/nodes';
import { describe } from './schema/primitives';

/** Where a document breaks a limit of {@link DOCUMENT_LIMITS} or a range of `NUMBER_LIMITS`. */
export interface LimitViolation {
  path: (string | number)[];
  code: 'limit_exceeded' | 'out_of_range';
  message: string;
}

/**
 * The first limit `input` breaks, or null. It takes untrusted input of any shape: whatever isn't what the schema expects
 * is skipped, for zod to report. `strings: false` skips string lengths and `numbers: false` skips number ranges.
 *
 * The walk repeats the schema's field list (a drift test in `numbers.test.ts` checks that both agree on every number).
 */
export function findLimitViolation(input: unknown, { strings = true, numbers = true } = {}): LimitViolation | null {
  const path: (string | number)[] = [];
  let found: LimitViolation | null = null;

  const fail = (message: string, code: LimitViolation['code'] = 'limit_exceeded'): void => {
    found ??= { path: [...path], code, message };
  };
  /** Runs `visit` with `key` appended to the path. */
  const at = (key: string | number, value: unknown, visit: (v: unknown) => void): void => {
    if (found !== null || value === undefined) {
      return;
    }
    path.push(key);
    visit(value);
    path.pop();
  };
  const text =
    (limit: DocumentLimit) =>
    (value: unknown): void => {
      const max = DOCUMENT_LIMITS[limit];
      // As zod: a string within the limit in UTF-16 units needs no count of its code points.
      if (strings && typeof value === 'string' && value.length > max && codePoints(value, max) > max) {
        fail(`longer than ${max} characters`);
      }
    };
  const list =
    (limit: DocumentLimit, item?: (v: unknown) => void) =>
    (value: unknown): void => {
      if (!Array.isArray(value)) {
        return;
      }
      const max = DOCUMENT_LIMITS[limit];
      if (value.length > max) {
        fail(`more than ${max} items`);
      } else if (item !== undefined) {
        for (let i = 0; i < value.length && found === null; i += 1) {
          at(i, value[i], item);
        }
      }
    };
  const object =
    (visit: (o: Record<string, unknown>) => void) =>
    (value: unknown): void => {
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        visit(value as Record<string, unknown>);
      }
    };
  const values = (visit: (v: unknown) => void) =>
    object((o) => {
      for (const key of Object.keys(o)) {
        at(key, o[key], visit);
      }
    });
  /** A number in `NUMBER_RANGES[name]`; anything that isn't a number is left to zod. */
  const num = (name: NumberRangeName) => {
    const range = NUMBER_RANGES[name];
    return (value: unknown): void => {
      if (numbers && typeof value === 'number' && !inRange(value, range)) {
        fail(rangeMessage(range, describe(value)), 'out_of_range');
      }
    };
  };
  /** An array whose items are numbers in the given ranges, in order (a tuple), or all in one range. */
  const tuple =
    (...items: NumberRangeName[]) =>
    (value: unknown): void => {
      if (numbers && Array.isArray(value)) {
        for (let i = 0; i < value.length && found === null; i += 1) {
          at(i, value[i], num(items[Math.min(i, items.length - 1)] as NumberRangeName));
        }
      }
    };
  /** `fields` of an object, each a number in its range. */
  const nums = (fields: Record<string, NumberRangeName>) => {
    const entries = Object.entries(fields).map(([field, name]) => [field, num(name)] as const);
    return (o: Record<string, unknown>): void => {
      if (numbers) {
        for (const [field, visit] of entries) {
          at(field, o[field], visit);
        }
      }
    };
  };

  const pluginData = object((plugins) => {
    for (const plugin of Object.keys(plugins)) {
      at(plugin, plugins[plugin], (entries) => {
        text('maxPluginKeyLength')(plugin);
        object((o) => {
          for (const key of Object.keys(o)) {
            at(key, o[key], (value) => {
              text('maxPluginKeyLength')(key);
              text('maxPluginValueLength')(value);
            });
          }
        })(entries);
      });
    }
  });
  const stops = list('maxStops', object(nums({ offset: 'unit' })));
  const point = tuple('coordinate');
  const paintNums = nums({ angle: 'angle' });
  const paint = object((p) => {
    for (const field of ['start', 'end', 'center', 'radius']) {
      at(field, p[field], point);
    }
    paintNums(p);
    at('stops', p.stops, stops);
  });
  const dash = list('maxDash', num('length'));
  const strokeNums = nums({ width: 'length', miterLimit: 'miterLimit', dashOffset: 'coordinate' });
  const stroke = object((s) => {
    at('paint', s.paint, paint);
    strokeNums(s);
    at('dash', s.dash, dash);
  });
  const characterStyleNums = nums({ fontSize: 'fontSize', letterSpacing: 'letterSpacing', lineHeight: 'length' });
  const characterStyle = object((s) => {
    at('fontFamily', s.fontFamily, text('maxFontLength'));
    at('fontStyle', s.fontStyle, text('maxFontLength'));
    characterStyleNums(s);
  });
  const fills = list('maxFills', paint);
  const strokes = list('maxStrokes', stroke);
  // Shadows have x, y and blur; background blur has amount, brightness and opacity; object blur has amount.
  const effects = list(
    'maxEffects',
    object(
      nums({
        x: 'coordinate',
        y: 'coordinate',
        blur: 'blur',
        amount: 'blur',
        brightness: 'brightness',
        opacity: 'unit',
      }),
    ),
  );
  const longText = text('maxTextLength');
  const matrix = tuple('matrixLinear', 'matrixLinear', 'matrixLinear', 'matrixLinear', 'coordinate');
  const overridableNums = nums({ opacity: 'unit', width: 'length', height: 'length' });
  /** The props a node and a symbol-state override share. */
  const overridable = (o: Record<string, unknown>): void => {
    overridableNums(o);
    at('transform', o.transform, matrix);
    at('fills', o.fills, fills);
    at('strokes', o.strokes, strokes);
    at('effects', o.effects, effects);
    at('text', o.text, longText);
  };
  const cell = object((c) => at('text', c.text, text('maxTextLength')));

  // The visitors are built once, not per node: this walk runs over every node of every load.
  const name = text('maxNameLength');
  const pathLength = text('maxPathDataLength');
  const d = (value: unknown): void => {
    pathLength(value);
    // As the schema: only data within the length and the format has its numbers checked.
    if (numbers && found === null && typeof value === 'string' && isPathData(value)) {
      const token = pathDataOutOfRange(value);
      if (token !== null) {
        fail(pathNumberMessage(token), 'out_of_range');
      }
    }
  };
  const runNums = nums({ length: 'runLength' });
  const runs = list(
    'maxRuns',
    object((run) => {
      runNums(run);
      at('style', run.style, characterStyle);
    }),
  );
  const ids = list('maxNodes');
  const gaps = list('maxNodes', num('coordinate'));
  const stackNums = nums({ spacing: 'coordinate' });
  const stack = object((s) => {
    stackNums(s);
    at('gaps', s.gaps, gaps);
  });
  const padding = object(nums({ top: 'coordinate', right: 'coordinate', bottom: 'coordinate', left: 'coordinate' }));
  const layout = object((l) => {
    at('padding', l.padding, padding);
    at('stack', l.stack, stack);
  });
  const guide = object(nums({ position: 'coordinate' }));
  const guides = list('maxGuides', guide);
  const margins = object(nums({ top: 'length', right: 'length', bottom: 'length', left: 'length' }));
  const layoutGridNums = nums({ columns: 'gridColumns', gutter: 'length' });
  const layoutGrid = object((g) => {
    layoutGridNums(g);
    at('margins', g.margins, margins);
  });
  const squareGrid = object(nums({ size: 'squareGridSize' }));
  const gridSettings = object((g) => {
    at('layout', g.layout, layoutGrid);
    at('square', g.square, squareGrid);
  });
  const key = text('maxTriggerKeyLength');
  const utterance = text('maxUtteranceLength');
  const triggerNums = nums({ delay: 'seconds' });
  const trigger = object((t) => {
    triggerNums(t);
    at('key', t.key, key);
    at('utterance', t.utterance, utterance);
  });
  const action = object(nums({ duration: 'seconds' }));
  const interactions = list(
    'maxInteractions',
    object((i) => {
      at('trigger', i.trigger, trigger);
      at('action', i.action, action);
    }),
  );
  const transform3d = object(nums({ rotateX: 'angle', rotateY: 'angle', z: 'coordinate' }));
  const box = object(nums({ x: 'coordinate', y: 'coordinate', width: 'length', height: 'length' }));
  const frame = object(nums({ width: 'length', height: 'length' }));
  const radii = tuple('length');
  const radius = num('length');
  /** A rectangle's four radii or a polygon's one. */
  const cornerRadius = (value: unknown): void => (Array.isArray(value) ? radii(value) : radius(value));
  const nodeNums = nums({
    viewportHeight: 'positiveLength',
    sides: 'polygonSides',
    starRatio: 'unit',
    x1: 'coordinate',
    y1: 'coordinate',
    x2: 'coordinate',
    y2: 'coordinate',
    paragraphSpacing: 'length',
    columns: 'gridCount',
    rows: 'gridCount',
    colGap: 'length',
    rowGap: 'length',
  });
  const stateOverrides = values(object(overridable));
  const states = list(
    'maxStates',
    object((s) => {
      at('name', s.name, name);
      at('overrides', s.overrides, stateOverrides);
    }),
  );
  const cells = values(values(cell));
  const node = object((n) => {
    at('name', n.name, name);
    overridable(n);
    nodeNums(n);
    at('transform3d', n.transform3d, transform3d);
    at('cornerRadius', n.cornerRadius, cornerRadius);
    at('frame', n.frame, frame);
    at('crop', n.crop, box);
    at('viewport', n.viewport, box);
    at('grid', n.grid, gridSettings);
    at('d', n.d, d);
    at('runs', n.runs, runs);
    at('children', n.children, ids);
    at('layout', n.layout, layout);
    at('guides', n.guides, guides);
    at('interactions', n.interactions, interactions);
    at('states', n.states, states);
    // A repeat grid's cells; `overridden` and the override records have no limit of their own.
    if (n.type === 'repeatGrid') {
      at('overrides', n.overrides, cells);
    }
    at('pluginData', n.pluginData, pluginData);
  });

  const named = object((o) => at('name', o.name, text('maxNameLength')));
  /** `nodes` and `resources`: counted without listing the keys. */
  const counted =
    (limit: DocumentLimit, noun: string) =>
    (value: unknown): void => {
      object((o) => {
        const max = DOCUMENT_LIMITS[limit];
        let count = 0;
        for (const key in o) {
          if (Object.hasOwn(o, key) && ++count > max) {
            fail(`more than ${max} ${noun}`);
            return;
          }
        }
      })(value);
    };

  object((doc) => {
    // Both counts before anything else, so an oversized record is what gets reported.
    at('nodes', doc.nodes, counted('maxNodes', 'nodes'));
    at('resources', doc.resources, counted('maxResources', 'resources'));
    at('nodes', doc.nodes, values(node));
    const resourceNums = nums({ byteLength: 'byteLength', width: 'length', height: 'length' });
    at(
      'resources',
      doc.resources,
      values(
        object((r) => {
          at('mime', r.mime, text('maxMimeLength'));
          resourceNums(r);
        }),
      ),
    );
    at(
      'pages',
      doc.pages,
      list(
        'maxPages',
        object((p) => {
          at('name', p.name, text('maxNameLength'));
          at('children', p.children, list('maxNodes'));
          at('guides', p.guides, guides);
        }),
      ),
    );
    at(
      'assets',
      doc.assets,
      object((a) => {
        at('colors', a.colors, list('maxColorAssets', named));
        at(
          'characterStyles',
          a.characterStyles,
          list(
            'maxCharacterStyleAssets',
            object((s) => {
              named(s);
              at('style', s.style, characterStyle);
            }),
          ),
        );
        at('components', a.components, list('maxNodes'));
      }),
    );
    at('flows', doc.flows, list('maxFlows', named));
    at('gridDefaults', doc.gridDefaults, gridSettings);
    at('pluginData', doc.pluginData, pluginData);
  })(input);

  return found;
}

/** The code points of `s`, counted no further than `max + 1`. */
function codePoints(s: string, max: number): number {
  let count = 0;
  for (let i = 0; i < s.length && count <= max; count += 1) {
    i += (s.codePointAt(i) as number) > 0xffff ? 2 : 1;
  }
  return count;
}
