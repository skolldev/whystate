import type { JsonValue } from './json-patch.ts';

/**
 * Turns app state (or method arguments) into JSON for the wire. Never throws:
 * a value that can't be serialized becomes an `Unserializable` marker.
 *
 * For now this is a plain JSON round trip, so `Date`s become strings and
 * `Map`s become `{}`. The type-tagging serializer (ADR 7) replaces it.
 */
export function serialize(value: unknown): JsonValue {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? null : (JSON.parse(json) as JsonValue);
  } catch (error) {
    return { $type: 'Unserializable', reason: error instanceof Error ? error.message : String(error) };
  }
}
