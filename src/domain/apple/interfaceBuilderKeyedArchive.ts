import { plistUidValue } from "./plistUid.js";
import { z } from "zod";

import { jsonObjectSchema, type JsonValue } from "../jsonValue.js";
import { malformedInput } from "../parseFailure.js";

const objectNode = z.strictObject({
  id: z.string().min(1),
  kind: z.enum([
    "view_controller",
    "view",
    "control",
    "constraint",
    "layout_guide",
    "resource",
    "placeholder",
    "external_object",
    "other",
  ]),
  class_name: z.string().nullable(),
  name: z.string().min(1),
  attributes: jsonObjectSchema,
});

const connection = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["outlet", "action", "segue", "other"]),
  source_id: z.string().min(1),
  destination_id: z.string().nullable(),
  label: z.string().nullable(),
  attributes: jsonObjectSchema,
});

type InterfaceBuilderObject = z.infer<typeof objectNode>;
type InterfaceBuilderConnection = z.infer<typeof connection>;

const APPKIT_SINGLE_OBJECT_ANNOTATION_CONNECTORS = new Set([
  "NSIBHelpConnector",
  "NSNibAXAttributeConnector",
  "NSIBUserDefinedRuntimeAttributesConnector",
]);

/** UIKit runtime connection classes store their endpoints and labels under UI-prefixed keys. */
export const isUIKitRuntimeConnectionClass = (className: string): boolean =>
  /^UIRuntime\w*Connection$/u.test(className);

/** AppKit NIB connector classes and UIKit runtime connection records. */
export const isInterfaceBuilderConnectionClass = (className: string): boolean =>
  isUIKitRuntimeConnectionClass(className) ||
  // Keep unfamiliar AppKit connector records so projection can report their
  // missing owner as unresolved instead of silently dropping their identity.
  (className.startsWith("NS") && className.endsWith("Connector"));

/** These AppKit records annotate one object and only mean a connection if a source key is encoded. */
export const isSourceLessAppKitAnnotationConnector = (
  className: string,
  values: Readonly<Record<string, unknown>>,
): boolean =>
  APPKIT_SINGLE_OBJECT_ANNOTATION_CONNECTORS.has(className) &&
  !Object.hasOwn(values, "NSSource");

/** The connection class selects the source archive field namespace. */
export const interfaceBuilderConnectionFieldNames = (className: string) =>
  isUIKitRuntimeConnectionClass(className)
    ? { source: "UISource", destination: "UIDestination", label: "UILabel" }
    : { source: "NSSource", destination: "NSDestination", label: "NSLabel" };

/** Only Interface Builder's known placeholder records establish an authored class override. */
export const interfaceBuilderRuntimeClassName = (
  archivedClass: string | null,
  authoredName: (field: string) => string | null,
): string | null => {
  switch (archivedClass) {
    case "NSClassSwapper":
    case "NSCustomObject":
    case "NSCustomResource":
      return authoredName("NSClassName") ?? archivedClass;
    case "UIClassSwapper":
      return authoredName("UIClassName") ?? archivedClass;
    default:
      return archivedClass;
  }
};

/** A decoded plist is not an Interface Builder document merely because it is named .nib. */
export const requireInterfaceBuilderArchive = (value: unknown): void => {
  const root = record(value);
  if (root.$archiver === "NSKeyedArchiver" && Array.isArray(root.$objects))
    return;
  if (
    ["objects", "connections", "hierarchy", "classes"].some((facet) =>
      Object.hasOwn(root, `com.apple.ibtool.document.${facet}`),
    )
  )
    return;
  throw malformedInput(
    "interface-builder-archive",
    "Property list is not a recognized Interface Builder archive",
  );
};

/** Parse ibtool dictionaries or compiled keyed archives into typed records. */
export const parseInterfaceBuilderRecords = (
  value: unknown,
): {
  readonly objects: readonly InterfaceBuilderObject[];
  readonly connections: readonly InterfaceBuilderConnection[];
  readonly hierarchy: readonly unknown[];
  readonly classes: Readonly<Record<string, unknown>>;
  readonly objectCount: number;
  readonly omittedObjects: number;
  readonly omittedConnections: number;
  readonly unresolvedConnections: number;
  readonly omittedHierarchyReferences: number;
} => {
  requireInterfaceBuilderArchive(value);
  const root = record(value);
  const keyed = parseKeyedArchive(root);
  if (keyed !== null) return keyed;
  const objectsRaw = record(root["com.apple.ibtool.document.objects"]);
  const connectionsRaw = record(root["com.apple.ibtool.document.connections"]);
  const hierarchyRaw = root["com.apple.ibtool.document.hierarchy"];
  const classesRaw = record(root["com.apple.ibtool.document.classes"]);
  const objects: InterfaceBuilderObject[] = [];
  const connections: InterfaceBuilderConnection[] = [];
  let omittedConnections = 0;
  const classify = objectClassifier();
  const connectionKind = memoize(classifyConnection);
  const objectEntries = Object.entries(objectsRaw);
  for (const [id, raw] of objectEntries.slice(0, 20_000)) {
    const attributes = record(raw);
    const className = firstString(
      attributes["customClass"],
      attributes["class"],
      attributes["isa"],
    );
    const label = firstString(
      attributes["label"],
      attributes["title"],
      attributes["name"],
      className,
    );
    // class_name, name, and id already carry these values; repeating them in
    // attributes doubled them on every graph node.
    const carried = new Set<string>();
    if (attributes["customClass"] === className) carried.add("customClass");
    if (attributes["label"] === label) carried.add("label");
    if (attributes["objectID"] === id) carried.add("objectID");
    const name = label ?? id;
    const nodeAttributes = jsonSafeRecord(attributes, carried);
    const node: InterfaceBuilderObject = {
      id,
      kind: classify(className).kind,
      class_name: className,
      name,
      attributes: nodeAttributes,
    };
    objects.push(
      id.length === 0 || name.length === 0 ? objectNode.parse(node) : node,
    );
  }
  for (const [sourceId, rawConnections] of Object.entries(connectionsRaw)) {
    if (!Array.isArray(rawConnections)) continue;
    for (const [index, raw] of rawConnections.entries()) {
      if (connections.length >= 40_000) {
        omittedConnections += rawConnections.length - index;
        break;
      }
      const item = record(raw);
      const type = firstString(item.type, item.connectionType) ?? "unknown";
      const destination = firstString(
        item["destination-id"],
        item.destinationId,
      );
      const label = firstString(item.label, item.selector, item.identifier);
      const conn: InterfaceBuilderConnection = {
        id: `${sourceId}:connection:${index}`,
        kind: connectionKind(type),
        source_id: sourceId,
        destination_id: destination,
        label,
        attributes: jsonSafeRecord(item),
      };
      connections.push(sourceId.length === 0 ? connection.parse(conn) : conn);
    }
  }
  return {
    objects,
    connections,
    hierarchy: Array.isArray(hierarchyRaw) ? hierarchyRaw : [],
    classes: classesRaw,
    objectCount: objectEntries.length,
    omittedObjects: Math.max(0, objectEntries.length - 20_000),
    omittedConnections,
    unresolvedConnections: 0,
    omittedHierarchyReferences: 0,
  };
};

/** Archive references retain their binary marker identity through plist projection. */
const archiveUid = (value: unknown): number | undefined => {
  const uid = plistUidValue(value);
  return uid !== undefined && Number.isInteger(uid) ? uid : undefined;
};

const HIERARCHY_KEY =
  /(?:subviews|contentview|childviewcontrollers|children|views)$/iu;

/**
 * Read an NSKeyedArchiver object table without expanding it into a tree.
 * Archived objects reference each other freely, including cycles such as a
 * view and its superview, so inlining every reference grows exponentially.
 * A reference instead resolves to the referenced string, or to a stub that
 * names the referenced object; the hierarchy walk visits each object once.
 */
const keyedArchiveTable = (objectTable: readonly unknown[]) => {
  type ClassFacts = {
    readonly name: string | null;
    readonly rawSuperclasses: unknown[];
    readonly superclasses: ReadonlySet<string>;
  };
  const parseClassFacts = (value: unknown): ClassFacts | null => {
    const descriptor = record(value);
    const rawSuperclasses = Array.isArray(descriptor.$classes)
      ? descriptor.$classes
      : [];
    if (
      !Object.hasOwn(descriptor, "$classname") &&
      rawSuperclasses.length === 0
    )
      return null;
    return {
      name: firstString(descriptor.$classname),
      rawSuperclasses,
      superclasses: new Set(
        rawSuperclasses.filter(
          (name): name is string => typeof name === "string",
        ),
      ),
    };
  };
  // Many objects, and every reference to an object, share one descriptor.
  // Parse each descriptor once, whether it is addressed by UID or inline.
  const classFactsByDescriptor = new WeakMap<object, ClassFacts | null>();
  const classFactsOf = (descriptor: unknown): ClassFacts | null => {
    if (typeof descriptor !== "object" || descriptor === null) return null;
    const known = classFactsByDescriptor.get(descriptor);
    if (known !== undefined) return known;
    const facts = parseClassFacts(descriptor);
    classFactsByDescriptor.set(descriptor, facts);
    return facts;
  };
  const classFactsOfReference = (reference: unknown): ClassFacts | null => {
    const uid = archiveUid(reference);
    return classFactsOf(uid === undefined ? reference : objectTable[uid]);
  };
  const classFactsOfObject = (value: unknown) =>
    classFactsOfReference(record(value).$class);
  const classNameOf = (value: unknown): string | null =>
    classFactsOfObject(value)?.name ?? null;
  /** The string an archived string object holds, if it is one. */
  const archivedString = (target: unknown): string | undefined => {
    if (typeof target === "string") return target;
    const text = record(target)["NS.string"];
    return typeof text === "string" &&
      /^NS(?:Mutable)?String$/u.test(classNameOf(target) ?? "")
      ? text
      : undefined;
  };
  /** Only an encoded UID proves which archived object a connector names. */
  const objectReference = (...values: unknown[]): string | null => {
    for (const value of values) {
      const uid = archiveUid(value);
      if (
        uid !== undefined &&
        uid !== 0 &&
        Object.hasOwn(record(objectTable[uid]), "$class")
      )
        return String(uid);
    }
    return null;
  };
  const reference = (uid: number): unknown => {
    // UID 0 is the archived nil.
    const target = uid === 0 ? null : objectTable[uid];
    if (target === undefined || target === null) return null;
    if (typeof target !== "object") return target;
    const string = archivedString(target);
    if (string !== undefined) return string;
    return {
      archiveUID: uid,
      className: classNameOf(target),
    };
  };
  /** Resolve one object's own fields, leaving references to other objects as stubs. */
  const resolve = (value: unknown): unknown => {
    const uid = archiveUid(value);
    if (uid !== undefined) return reference(uid);
    if (Array.isArray(value)) return value.map(resolve);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, child]) => {
        // `$class` describes the archived object's type. Keep that derived fact
        // outside its serialized fields so an authored `className` key remains
        // ordinary application data.
        return key === "$class" ? [] : [[key, resolve(child)]];
      }),
    );
  };
  const hierarchy = (start: unknown) => {
    let omittedReferences = 0;
    const visited = new Set<number>();
    const root: unknown[] = [];
    const pending: { readonly value: unknown; readonly output: unknown[] }[] = [
      { value: start, output: root },
    ];
    while (pending.length > 0) {
      const entry = pending.pop();
      if (entry === undefined) break;
      const { value: reference, output } = entry;
      const uid = archiveUid(reference);
      // UID0 is archived nil, not a missing hierarchy object.
      if (uid === 0) continue;
      const value = uid === undefined ? reference : objectTable[uid];
      if (uid !== undefined) {
        if (value === undefined) {
          omittedReferences += 1;
          continue;
        }
        if (visited.has(uid)) continue;
        visited.add(uid);
      }
      if (value === null || typeof value !== "object") continue;
      let container: object = value;
      if (uid !== undefined && !Array.isArray(value)) {
        const item = record(value);
        container = item;
        if (archivedArrayClass(item.$class)) {
          const members = item["NS.objects"];
          if (!Array.isArray(members)) continue;
          container = members;
        }
      }
      if (Array.isArray(container)) {
        for (let index = container.length - 1; index >= 0; index -= 1) {
          const child = container[index];
          if (child !== undefined) pending.push({ value: child, output });
        }
        continue;
      }
      let children = output;
      if (uid === undefined) {
        // Inline dictionaries forward referenced children without inventing a parent ID.
        omittedReferences += 1;
      } else {
        children = [];
        output.push({ objectID: String(uid), children });
      }
      for (const [key, child] of Object.entries(container).reverse())
        if (HIERARCHY_KEY.test(key))
          pending.push({ value: child, output: children });
    }
    return { items: root, omittedReferences };
  };
  const archivedArrayClass = (classReference: unknown): boolean => {
    const superclasses = classFactsOfReference(classReference)?.superclasses;
    return (
      superclasses !== undefined &&
      (superclasses.has("NSArray") || superclasses.has("NSMutableArray"))
    );
  };
  const classTable = () =>
    Object.fromEntries(
      objectTable.flatMap((descriptor) => {
        const facts = classFactsOf(descriptor);
        return facts === null || facts.name === null
          ? []
          : [[facts.name, { superclasses: facts.rawSuperclasses }]];
      }),
    );
  return {
    resolve,
    hierarchy,
    classFactsOfObject,
    classTable,
    objectReference,
  };
};

/** Project class and connection objects from an NSKeyedArchiver object table. */
const parseKeyedArchive = (
  root: Record<string, unknown>,
): ReturnType<typeof parseInterfaceBuilderRecords> | null => {
  if (root.$archiver !== "NSKeyedArchiver" || !Array.isArray(root.$objects))
    return null;
  const objectTable: readonly unknown[] = root.$objects;
  const {
    resolve,
    hierarchy: toHierarchy,
    classFactsOfObject,
    classTable,
    objectReference,
  } = keyedArchiveTable(objectTable);
  const objects: InterfaceBuilderObject[] = [];
  const connections: InterfaceBuilderConnection[] = [];
  const classify = objectClassifier();
  let objectCount = 0;
  let omittedConnections = 0;
  let unresolvedConnections = 0;
  for (const [index, raw] of objectTable.entries()) {
    if (index === 0) continue;
    const resolved = record(resolve(raw));
    const classFacts = classFactsOfObject(raw);
    const archivedClassName = classFacts?.name ?? null;
    // An archived object names its class with its own `$class` reference;
    // when that reference cannot be resolved the object is still observed,
    // with an unknown class. Scalars and class descriptors are not objects.
    if (archivedClassName === null && !Object.hasOwn(record(raw), "$class"))
      continue;
    objectCount += 1;
    const fields = { ...resolved };
    const className = interfaceBuilderRuntimeClassName(
      archivedClassName,
      (field) => firstString(fields[field]),
    );
    if (className !== archivedClassName)
      fields.interface_builder_archived_class_name = archivedClassName;
    // Keep the unresolvable class reference itself, e.g. a dangling UID.
    if (className === null) fields.$class = record(raw).$class;
    // Authored objectID, object-id, id and archiveUID fields are data. Only
    // the original table position identifies an archived object.
    const objectId = String(index);
    const role = classify(className, classFacts?.superclasses);
    let safeAttributes: Record<string, JsonValue> | undefined;
    const getSafeAttributes = (): Record<string, JsonValue> => {
      safeAttributes ??= jsonSafeRecord(fields);
      return safeAttributes;
    };
    if (objects.length < 20_000)
      objects.push({
        id: objectId,
        kind: role.kind,
        class_name: className,
        name:
          firstString(
            fields.label,
            fields.title,
            fields.identifier,
            fields.accessibilityLabel,
            className,
          ) ?? `object ${String(index)}`,
        attributes: getSafeAttributes(),
      });
    if (className !== null && role.connection !== undefined) {
      const {
        controlAction,
        uiKit,
        fields: connectionFields,
        kind,
      } = role.connection;
      if (isSourceLessAppKitAnnotationConnector(className, fields)) continue;
      const rawFields = record(raw);
      const source = uiKit
        ? objectReference(rawFields[connectionFields.source])
        : objectReference(
            controlAction ? rawFields.destination : rawFields.source,
            rawFields[connectionFields.source],
            controlAction ? rawFields.to : rawFields.from,
            controlAction ? rawFields.target : rawFields.owner,
          );
      if (source === null) {
        // A recognized connector that cannot name its owner is an unresolved
        // connection, not an absent one, and cannot be represented as a
        // connection because connection identity requires a source.
        unresolvedConnections += 1;
        continue;
      }
      if (connections.length < 40_000) {
        const parsedConnection: InterfaceBuilderConnection = {
          id: `archive:${objectId}`,
          kind,
          source_id: source,
          destination_id: uiKit
            ? objectReference(rawFields[connectionFields.destination])
            : objectReference(
                controlAction ? rawFields.source : rawFields.destination,
                rawFields[connectionFields.destination],
                controlAction ? rawFields.from : rawFields.to,
                controlAction ? rawFields.owner : rawFields.target,
              ),
          label: uiKit
            ? firstString(fields[connectionFields.label])
            : firstString(
                fields.label,
                fields[connectionFields.label],
                fields.selector,
                fields.identifier,
                fields.action,
              ),
          attributes: getSafeAttributes(),
        };
        connections.push(
          source.length === 0
            ? connection.parse(parsedConnection)
            : parsedConnection,
        );
      } else omittedConnections += 1;
    }
  }
  const top = record(root.$top);
  // UIKit names its top-level collection explicitly. A present but undecoded
  // named root must not be replaced by an unrelated generic root alias.
  const hierarchy = toHierarchy(
    Object.hasOwn(top, "UINibTopLevelObjectsKey")
      ? top.UINibTopLevelObjectsKey
      : top.root,
  );
  const classes = classTable();
  return {
    objects,
    connections,
    hierarchy: hierarchy.items,
    classes,
    objectCount,
    omittedObjects: Math.max(0, objectCount - 20_000),
    omittedConnections,
    unresolvedConnections,
    omittedHierarchyReferences: hierarchy.omittedReferences,
  };
};

/** Borrow decoded dictionaries without copying away keys or UID source identity. */
export const record = (value: unknown): Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null)
    ? (value as Record<string, unknown>)
    : {};

/** First non-empty string among the candidates, otherwise null. */
export const firstString = (...values: unknown[]): string | null => {
  for (const value of values)
    if (typeof value === "string" && value.length > 0) return value;
  return null;
};

/**
 * Framework base classes whose presence in an archived `$classes` chain settles
 * an object's kind, most specific first: UIControl and NSControl are views.
 */
const archivedKindBases: readonly (readonly [
  InterfaceBuilderObject["kind"],
  readonly string[],
])[] = [
  [
    "view_controller",
    ["UIViewController", "NSViewController", "NSWindowController"],
  ],
  ["control", ["UIControl", "NSControl"]],
  ["view", ["UIView", "NSView", "UIWindow", "NSWindow"]],
];

const NO_SUPERCLASSES: ReadonlySet<string> = new Set();

/** Derive each distinct key's value once and reuse it for every later lookup. */
const memoize = <Key, Value>(derive: (key: Key) => Value) => {
  const values = new Map<Key, Value>();
  return (key: Key): Value => {
    const known = values.get(key);
    if (known !== undefined) return known;
    const value = derive(key);
    values.set(key, value);
    return value;
  };
};

/** What a class name alone settles about an object of that class. */
const classNameFacts = (className: string) => {
  const controlAction = /ControlConnector/iu.test(className);
  return {
    connectionClass: isInterfaceBuilderConnectionClass(className),
    kind: classNameKind(className),
    connection: {
      controlAction,
      uiKit: isUIKitRuntimeConnectionClass(className),
      // AppKit and UIKit archive the same endpoint roles under their own
      // class-specific field namespaces; the source is the outlet owner.
      fields: interfaceBuilderConnectionFieldNames(className),
      kind: controlAction ? ("action" as const) : classifyConnection(className),
    },
  };
};

/**
 * Classify an object by its declared superclass chain when the archive records
 * one, otherwise by its class name alone. Names are only a heuristic:
 * `UINavigationController` names no view controller and contains "control".
 *
 * Objects share class descriptors and class-name strings, so each distinct
 * name is read once per document and superclasses are tested by membership.
 * Reading them again for every object would scale with their product.
 */
const objectClassifier = () => {
  const nameFacts = memoize(classNameFacts);
  return (
    className: string | null,
    superclasses = NO_SUPERCLASSES,
  ): {
    readonly kind: InterfaceBuilderObject["kind"];
    /** How the object archives a connection, when its class is a connector. */
    readonly connection:
      | ReturnType<typeof classNameFacts>["connection"]
      | undefined;
  } => {
    const named = className === null ? undefined : nameFacts(className);
    const connector =
      named?.connectionClass === true || superclasses.has("NSNibConnector");
    return {
      kind: connector
        ? "other"
        : (archivedKindBases.find(([, bases]) =>
            bases.some((base) => superclasses.has(base)),
          )?.[0] ??
          named?.kind ??
          "other"),
      connection: connector ? named?.connection : undefined,
    };
  };
};

/** The kind a class name suggests when no archived superclass settles it. */
const classNameKind = (className: string): InterfaceBuilderObject["kind"] => {
  const value = className.toLowerCase();
  if (value.includes("constraint")) return "constraint";
  if (value.includes("layoutguide")) return "layout_guide";
  if (
    value.includes("placeholder") ||
    value.includes("firstresponder") ||
    value === "uiproxyobject"
  )
    return "placeholder";
  if (value.includes("external")) return "external_object";
  if (value.includes("viewcontroller") || value.includes("windowcontroller"))
    return "view_controller";
  if (
    value.includes("button") ||
    value.includes("control") ||
    value.includes("textfield") ||
    value.includes("slider") ||
    value.includes("menuitem") ||
    value.includes("colorwell")
  )
    return "control";
  if (
    value.includes("view") ||
    value.includes("window") ||
    value.includes("cell")
  )
    return "view";
  if (
    value.includes("image") ||
    value.includes("color") ||
    value.includes("font")
  )
    return "resource";
  return "other";
};

const classifyConnection = (
  type: string,
): InterfaceBuilderConnection["kind"] => {
  const value = type.toLowerCase();
  if (value.includes("outlet")) return "outlet";
  if (value.includes("action") || value.includes("eventconnection"))
    return "action";
  if (value.includes("segue")) return "segue";
  return "other";
};

const OMIT_JSON_VALUE = Symbol("omit-json-value");
const UNSERIALIZABLE_JSON_VALUE = Symbol("unserializable-json-value");

const sanitizeJsonValue = (
  item: unknown,
  seen: Set<object>,
): JsonValue | typeof OMIT_JSON_VALUE | typeof UNSERIALIZABLE_JSON_VALUE => {
  let current = item;
  if (
    current !== null &&
    (typeof current === "object" || typeof current === "function")
  ) {
    const toJson = (current as { readonly toJSON?: unknown }).toJSON;
    if (typeof toJson === "function")
      current = (toJson as () => unknown).call(current);
  }
  if (current === null) return null;
  const kind = typeof current;
  if (kind === "string" || kind === "boolean") return current as JsonValue;
  if (kind === "number")
    return Number.isFinite(current as number) ? (current as number) : null;
  if (kind === "undefined" || kind === "function" || kind === "symbol")
    return OMIT_JSON_VALUE;
  if (kind === "bigint") return UNSERIALIZABLE_JSON_VALUE;
  const obj = current as object;
  if (seen.has(obj)) return UNSERIALIZABLE_JSON_VALUE;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: JsonValue[] = new Array(obj.length);
      for (let index = 0; index < obj.length; index += 1) {
        const sanitized = sanitizeJsonValue(obj[index], seen);
        if (sanitized === UNSERIALIZABLE_JSON_VALUE)
          return UNSERIALIZABLE_JSON_VALUE;
        out[index] = sanitized === OMIT_JSON_VALUE ? null : sanitized;
      }
      return out;
    }
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(obj)) {
      const sanitized = sanitizeJsonValue(entry, seen);
      if (sanitized === UNSERIALIZABLE_JSON_VALUE)
        return UNSERIALIZABLE_JSON_VALUE;
      if (sanitized === OMIT_JSON_VALUE) continue;
      if (key === "__proto__")
        Object.defineProperty(out, key, {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      else out[key] = sanitized;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
};

const jsonSafeRecord = (
  value: Record<string, unknown>,
  omitKeys?: ReadonlySet<string>,
): Record<string, JsonValue> => {
  const out: Record<string, JsonValue> = {};
  const seen = new Set<object>();
  for (const [key, item] of Object.entries(value)) {
    if (omitKeys?.has(key) === true) continue;
    try {
      const sanitized = sanitizeJsonValue(item, seen);
      if (
        sanitized === OMIT_JSON_VALUE ||
        sanitized === UNSERIALIZABLE_JSON_VALUE
      )
        continue;
      if (key === "__proto__")
        Object.defineProperty(out, key, {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      else out[key] = sanitized;
    } catch (cause: unknown) {
      // Unserializable entries are omitted from the record.
      void cause;
      seen.clear();
    }
  }
  return out;
};
