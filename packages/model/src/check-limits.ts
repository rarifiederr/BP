import { DOCUMENT_LIMITS, type DocumentLimit } from './schema/limits';

/** Where a document breaks a limit of {@link DOCUMENT_LIMITS}. */
export interface LimitViolation {
  path: (string | number)[];
  message: string;
}

/**
 * The first limit `input` breaks, or null. It takes untrusted input of any shape: whatever isn't what the schema expects
 * is skipped, for zod to report. `strings: false` checks only the sizes of records and arrays.
 */
export function findLimitViolation(input: unknown, { strings = true } = {}): LimitViolation | null {
  const path: (string | number)[] = [];
  let found: LimitViolation | null = null;

  const fail = (message: string): void => {
    found ??= { path: [...path], message };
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
  const stops = list('maxStops');
  const paint = object((p) => at('stops', p.stops, stops));
  const dash = list('maxDash');
  const stroke = object((s) => {
    at('paint', s.paint, paint);
    at('dash', s.dash, dash);
  });
  const characterStyle = object((s) => {
    at('fontFamily', s.fontFamily, text('maxFontLength'));
    at('fontStyle', s.fontStyle, text('maxFontLength'));
  });
  const fills = list('maxFills', paint);
  const strokes = list('maxStrokes', stroke);
  const effects = list('maxEffects');
  const longText = text('maxTextLength');
  /** The props a node and a symbol-state override share. */
  const overridable = (o: Record<string, unknown>): void => {
    at('fills', o.fills, fills);
    at('strokes', o.strokes, strokes);
    at('effects', o.effects, effects);
    at('text', o.text, longText);
  };
  const cell = object((c) => at('text', c.text, text('maxTextLength')));

  // The visitors are built once, not per node: this walk runs over every node of every load.
  const name = text('maxNameLength');
  const d = text('maxPathDataLength');
  const runs = list(
    'maxRuns',
    object((run) => at('style', run.style, characterStyle)),
  );
  const ids = list('maxNodes');
  const stack = object((s) => at('gaps', s.gaps, ids));
  const layout = object((l) => at('stack', l.stack, stack));
  const guides = list('maxGuides');
  const key = text('maxTriggerKeyLength');
  const utterance = text('maxUtteranceLength');
  const trigger = object((t) => {
    at('key', t.key, key);
    at('utterance', t.utterance, utterance);
  });
  const interactions = list(
    'maxInteractions',
    object((i) => at('trigger', i.trigger, trigger)),
  );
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
    at('resources', doc.resources, values(object((r) => at('mime', r.mime, text('maxMimeLength')))));
    at(
      'pages',
      doc.pages,
      list(
        'maxPages',
        object((p) => {
          at('name', p.name, text('maxNameLength'));
          at('children', p.children, list('maxNodes'));
          at('guides', p.guides, list('maxGuides'));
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
