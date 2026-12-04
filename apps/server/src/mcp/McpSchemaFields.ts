import * as Context from "effect/Context";
import * as Predicate from "effect/Predicate";
import type { Tool } from "effect/ai";

interface FieldSelection {
  readonly path: ReadonlyArray<string>;
  readonly keys: ReadonlyArray<string>;
}

export const AdvertisedDescriptions = Context.Service<ReadonlyArray<FieldSelection>>(
  "t3/mcp/AdvertisedDescriptions",
);

/** Input keys to omit from tool discovery. Use `records[].key` for a key in array items. */
export const AcceptedUnadvertisedArguments = Context.Service<ReadonlyArray<string>>(
  "t3/mcp/AcceptedUnadvertisedArguments",
);

export const isOpenRest = (value: unknown) => {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const [rest] = value;
  return (
    Predicate.isObject(rest) &&
    rest.type === "object" &&
    Object.keys(rest).length === 2 &&
    Predicate.isObject(rest.additionalProperties) &&
    Object.keys(rest.additionalProperties).length === 0
  );
};

const shapeKeywords = new Set([
  "type",
  "enum",
  "const",
  "required",
  "properties",
  "items",
  "anyOf",
  "allOf",
  "oneOf",
  "additionalProperties",
]);

const bareShape = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(bareShape);
  if (!Predicate.isObject(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => shapeKeywords.has(key))
      .map(([key, value]) => [
        key,
        key === "properties" && Predicate.isObject(value)
          ? Object.fromEntries(
              Object.entries(value).map(([name, property]) => [name, bareShape(property)]),
            )
          : key === "enum" || key === "const"
            ? value
            : bareShape(value),
      ]),
  );
};

const schemaAt = (tool: Tool.Any, schema: unknown, path: ReadonlyArray<string>, label: string) => {
  const target = path.reduce<unknown>(
    (node, key) => (Predicate.isObject(node) ? node[key] : undefined),
    schema,
  );
  if (!Predicate.isObject(target) || !Predicate.isObject(target.properties))
    throw new Error(`No object for ${tool.name} at ${label}.`);
  return { target, properties: target.properties };
};

export const presentFields = (
  tool: Tool.Any,
  schema: unknown,
  describedFields: ReadonlyArray<FieldSelection> | undefined,
) => {
  for (const { path, keys } of describedFields ?? []) {
    const { properties } = schemaAt(tool, schema, path, path.join("."));
    for (const key of Object.keys(properties))
      if (!keys.includes(key)) properties[key] = bareShape(properties[key]);
  }
  for (const path of Context.getOrUndefined(tool.annotations, AcceptedUnadvertisedArguments) ??
    []) {
    const [root = "", child] = path.split("[].");
    const { target, properties } = schemaAt(
      tool,
      schema,
      child === undefined ? [] : ["properties", root, "items"],
      path,
    );
    const key = child ?? root;
    delete properties[key];
    if (Array.isArray(target.required)) {
      const remaining = target.required.filter((name) => name !== key);
      if (remaining.length === 0) delete target.required;
      else target.required = remaining;
    }
  }
};
