import { BinaryReader } from "../binaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { invariantViolation } from "../internalInvariant.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  BAML_FORMAT,
  type BamlDocument,
  type BamlElement,
  type BamlLimits,
  type BamlProperty,
} from "./baml.js";
import { readInt7 } from "./dotnetResources.js";
import {
  WPF_BAML_KNOWN_PROPERTIES,
  WPF_BAML_KNOWN_SOURCE,
  WPF_BAML_KNOWN_STRINGS,
  WPF_BAML_KNOWN_TYPES,
} from "./wpfBamlKnownTypes.js";

const RECORD_LAYOUTS = [
  ["Unknown", null],
  ["DocumentStart", 6],
  ["DocumentEnd", 0],
  ["ElementStart", 3],
  ["ElementEnd", 0],
  ["Property", "variable"],
  ["PropertyCustom", "variable"],
  ["PropertyComplexStart", 2],
  ["PropertyComplexEnd", 0],
  ["PropertyArrayStart", 2],
  ["PropertyArrayEnd", 0],
  ["PropertyIListStart", 2],
  ["PropertyIListEnd", 0],
  ["PropertyIDictionaryStart", 2],
  ["PropertyIDictionaryEnd", 0],
  ["LiteralContent", "variable"],
  ["Text", "variable"],
  ["TextWithConverter", "variable"],
  ["RoutedEvent", "variable"],
  ["ClrEvent", "variable"],
  ["XmlnsProperty", "variable"],
  ["XmlAttribute", "variable"],
  ["ProcessingInstruction", "variable"],
  ["Comment", "variable"],
  ["DefTag", "variable"],
  ["DefAttribute", "variable"],
  ["EndAttributes", 0],
  ["PIMapping", "variable"],
  ["AssemblyInfo", "variable"],
  ["TypeInfo", "variable"],
  ["TypeSerializerInfo", "variable"],
  ["AttributeInfo", "variable"],
  ["StringInfo", "variable"],
  ["PropertyStringReference", 4],
  ["PropertyTypeReference", 4],
  ["PropertyWithExtension", 6],
  ["PropertyWithConverter", "variable"],
  ["DeferableContentStart", 4],
  ["DefAttributeKeyString", "variable"],
  ["DefAttributeKeyType", 9],
  ["KeyElementStart", 9],
  ["KeyElementEnd", 0],
  ["ConstructorParametersStart", 0],
  ["ConstructorParametersEnd", 0],
  ["ConstructorParameterType", 2],
  ["ConnectionId", 4],
  ["ContentProperty", 2],
  ["NamedElementStart", 3],
  ["StaticResourceStart", 3],
  ["StaticResourceEnd", 0],
  ["StaticResourceId", 2],
  ["TextWithId", "variable"],
  ["PresentationOptionsAttribute", "variable"],
  ["LineNumberAndPosition", 8],
  ["LinePosition", 4],
  ["OptimizedStaticResource", 3],
  ["PropertyWithStaticResourceId", 4],
] as const;
type RecordName = (typeof RECORD_LAYOUTS)[number][0];
const RECORD = Object.fromEntries(
  RECORD_LAYOUTS.map(([name], index) => [name, index]),
) as Record<RecordName, number>;

const RUNTIME_NAME_USAGE = 3;
const EXTENSION_ID_MASK = 0x0fff;
const STATIC_EXTENSION_VALUE = 0x2000;
const TYPE_EXTENSION_VALUE = 0x4000;
const OPTIMIZED_TYPE_VALUE = 0x01;
const OPTIMIZED_STATIC_VALUE = 0x02;
const SERIALIZER_TYPE_VALUE = 0x4000;

const knownTypeId = (fullName: string): number => {
  const index = WPF_BAML_KNOWN_TYPES.findIndex(([name]) => name === fullName);
  if (index < 0)
    throw invariantViolation(`WPF known type ${fullName} is missing`);
  return index + 1;
};
const KNOWN = {
  binding: knownTypeId("System.Windows.Data.Binding"),
  dynamicResource: knownTypeId("System.Windows.DynamicResourceExtension"),
  relativeSource: knownTypeId("System.Windows.Data.RelativeSource"),
  staticResource: knownTypeId("System.Windows.StaticResourceExtension"),
  templateBinding: knownTypeId("System.Windows.TemplateBindingExtension"),
  staticExtension: knownTypeId("System.Windows.Markup.StaticExtension"),
  typeExtension: knownTypeId("System.Windows.Markup.TypeExtension"),
  dependencyPropertyConverter: knownTypeId(
    "System.Windows.Markup.DependencyPropertyConverter",
  ),
  booleanConverter: knownTypeId("System.ComponentModel.BooleanConverter"),
  enumConverter: knownTypeId("System.ComponentModel.EnumConverter"),
  stringConverter: knownTypeId("System.ComponentModel.StringConverter"),
  brushSerializer: knownTypeId("System.Windows.Markup.XamlBrushSerializer"),
} as const;

const BINDING_CONTAINERS: ReadonlySet<string> = new Set(
  [
    "System.Windows.Data.MultiBinding",
    "System.Windows.Data.PriorityBinding",
  ].filter((name) => knownTypeId(name) > 0),
);

const shortName = (fullName: string): string =>
  fullName.slice(fullName.lastIndexOf(".") + 1);

class RecordCursor {
  constructor(
    private readonly reader: BinaryReader,
    public offset: number,
    readonly end: number,
    private readonly field: string,
  ) {}

  #need(size: number): void {
    if (this.offset + size > this.end)
      throw malformedInput(BAML_FORMAT, `${this.field} overruns its record`, {
        offset: this.offset,
        field: this.field,
      });
  }

  u8(): number {
    this.#need(1);
    return this.reader.u8(this.offset++);
  }

  i16(): number {
    this.#need(2);
    const value = this.reader.i16(this.offset);
    this.offset += 2;
    return value;
  }

  i32(): number {
    this.#need(4);
    const value = this.reader.i32(this.offset);
    this.offset += 4;
    return value;
  }

  u32(): number {
    this.#need(4);
    const value = this.reader.u32(this.offset);
    this.offset += 4;
    return value;
  }

  string(): string {
    const length = readInt7(this.reader.bytes, this.offset);
    if (!length.ok)
      throw malformedInput(
        BAML_FORMAT,
        `${this.field} string length is not a valid 7-bit integer`,
        { offset: this.offset, field: this.field },
      );
    this.offset += length.value.size;
    this.#need(length.value.value);
    const text = decodeUtf8PreservingBomOrNull(
      this.reader.range(this.offset, length.value.value, this.field),
    );
    if (text === null)
      throw malformedInput(BAML_FORMAT, `${this.field} is not valid UTF-8`, {
        offset: this.offset,
        field: this.field,
      });
    this.offset += length.value.value;
    return text;
  }

  remaining(): number {
    return this.end - this.offset;
  }
}

type Frame =
  | {
      readonly kind: "element";
      readonly element: BamlElement;
      readonly statics: readonly string[] | null;
    }
  | { readonly kind: "property"; readonly name: string }
  | { readonly kind: "constructor" };

interface KeyEntry {
  key: string | null;
  readonly valuePosition: number;
  readonly statics: string[];
  attached: boolean;
}

interface DeferredSection {
  readonly end: number;
  readonly keys: KeyEntry[];
  keyDepth: number;
  values: Map<number, KeyEntry> | null;
}

export const decodeBaml = (
  bytes: Buffer,
  artifact: BamlDocument["artifact"],
  limits: Pick<BamlLimits, "max_records" | "max_elements" | "max_text_bytes">,
): BamlDocument => {
  const reader = new BinaryReader(bytes, true, BAML_FORMAT);
  if (bytes.length < 4)
    throw truncatedInput(BAML_FORMAT, "The BAML header is truncated", {
      offset: 0,
      field: "header",
      extent: { availableBytes: bytes.length, requiredBytes: 4 },
    });
  const featureBytes = reader.u32(0);
  if (featureBytes !== 12)
    throw malformedInput(
      BAML_FORMAT,
      "The file does not start with an MSBAML header",
      { offset: 0, field: "header" },
    );
  const featureEnd = 4 + featureBytes;
  if (bytes.length < featureEnd)
    throw truncatedInput(BAML_FORMAT, "The BAML header feature is truncated", {
      offset: 4,
      field: "header",
      extent: { availableBytes: bytes.length, requiredBytes: featureEnd },
    });
  if (reader.range(4, featureBytes, "header").toString("utf16le") !== "MSBAML")
    throw malformedInput(BAML_FORMAT, "The header feature is not MSBAML", {
      offset: 4,
      field: "header",
    });
  const headerBytes = featureEnd + 12;
  if (bytes.length < headerBytes)
    throw truncatedInput(
      BAML_FORMAT,
      `The BAML header needs ${String(headerBytes)} bytes; the file has ${String(bytes.length)}`,
      {
        offset: 0,
        field: "header",
        extent: { availableBytes: bytes.length, requiredBytes: headerBytes },
      },
    );
  const version = (at: number) =>
    `${String(reader.u16(at))}.${String(reader.u16(at + 2))}`;
  const format = {
    feature: "MSBAML" as const,
    reader_version: version(featureEnd),
    updater_version: version(featureEnd + 4),
    writer_version: version(featureEnd + 8),
  };
  if (format.reader_version !== "0.96")
    throw unsupportedInput(
      BAML_FORMAT,
      `BAML reader version ${format.reader_version} is not 0.96`,
      { offset: featureEnd, field: "header.reader_version" },
    );

  const assemblies = new Map<number, string>();
  const types = new Map<number, { name: string; assemblyId: number }>();
  const attributes = new Map<
    number,
    { ownerTypeId: number; name: string; usage: number }
  >();
  const strings = new Map<number, string>();
  const xmlNamespaces: BamlDocument["xml_namespaces"] = [];
  const clrMappings: BamlDocument["clr_mappings"] = [];
  const elements: BamlElement[] = [];
  const bindings: BamlDocument["bindings"] = [];
  const references: BamlDocument["resource_references"] = [];
  const recordCounts: Record<string, number> = {};
  const unresolved = new Set<string>();
  let className: string | null = null;
  let undecodedCustomValues = 0;
  let unbalanced = 0;
  let textBytes = 0;
  const charge = (...values: readonly (string | null | undefined)[]): void => {
    for (const value of values)
      if (value !== null && value !== undefined)
        textBytes += Buffer.byteLength(value, "utf8");
    if (textBytes > limits.max_text_bytes)
      throw decodeLimit(
        BAML_FORMAT,
        `The report needs more than max_text_bytes=${String(limits.max_text_bytes)} bytes of text`,
        { name: "max_text_bytes", maximum: limits.max_text_bytes },
      );
  };

  const typeName = (id: number): string => {
    if (id < 0) {
      const known = WPF_BAML_KNOWN_TYPES[-id - 1];
      if (known !== undefined) return known[0];
    } else {
      const declared = types.get(id);
      if (declared !== undefined) return declared.name;
    }
    unresolved.add(`type ${String(id)}`);
    return `#type${String(id)}`;
  };
  const propertyName = (id: number): string => {
    if (id < 0) {
      const known = WPF_BAML_KNOWN_PROPERTIES[-id - 1];
      const owner =
        known === null || known === undefined
          ? undefined
          : WPF_BAML_KNOWN_TYPES[known[0] - 1];
      if (known !== null && known !== undefined && owner !== undefined)
        return `${shortName(owner[0])}.${known[1]}`;
    } else {
      const declared = attributes.get(id);
      if (declared !== undefined)
        return `${shortName(typeName(declared.ownerTypeId))}.${declared.name}`;
    }
    unresolved.add(`property ${String(id)}`);
    return `#property${String(id)}`;
  };
  const stringValue = (id: number): string => {
    const value = id < 0 ? WPF_BAML_KNOWN_STRINGS.get(-id) : strings.get(id);
    if (value !== undefined) return value;
    unresolved.add(`string ${String(id)}`);
    return `#string${String(id)}`;
  };
  const assemblyName = (id: number): string | null =>
    assemblies.get(id) ?? null;
  const staticMember = (id: number): string =>
    id < 0 ? `SystemResourceKey#${String(-id)}` : propertyName(id);

  type ElementFrame = Extract<Frame, { kind: "element" }>;
  const frames: Frame[] = [];
  const elementFrames: ElementFrame[] = [];
  const bindingTargets: (string | null)[] = [];
  const bindingChildClauses = new Map<
    number,
    { converter?: BamlElement | string; relative_source?: BamlElement | string }
  >();
  const extensionChildren = new Map<
    number,
    { property: string; element: BamlElement }[]
  >();
  let keyRootDepth = 0;
  let bindingDepth = 0;
  const deferred: DeferredSection[] = [];
  const currentElement = (): ElementFrame | undefined => elementFrames.at(-1);
  const currentProperty = (): string | null => {
    const top = frames.at(-1);
    return top?.kind === "property" ? top.name : null;
  };
  const addProperty = (
    property: BamlProperty["property"],
    valueKind: BamlProperty["value_kind"],
    value: BamlProperty["value"],
    converter: BamlProperty["converter"] = null,
  ): void => {
    const element = currentElement()?.element;
    if (element === undefined) {
      unbalanced += 1;
      return;
    }
    charge(property, value, converter);
    element.properties.push({
      property,
      value_kind: valueKind,
      value,
      converter,
    });
  };
  const addContent = (text: string): void => {
    const element = currentElement()?.element;
    if (element === undefined) unbalanced += 1;
    else {
      charge(text);
      element.content.push(text);
    }
  };
  const reference = (
    property: string,
    kind: "StaticResource" | "DynamicResource",
    key: string,
  ): void => {
    const element = currentElement()?.element;
    if (element === undefined) return;
    charge(property, key);
    references.push({ element: element.index, property, kind, key });
  };
  const keySection = (): DeferredSection | undefined => {
    const section = deferred.at(-1);
    return section !== undefined && section.values === null
      ? section
      : undefined;
  };

  const openElement = (
    typeId: number,
    role: BamlElement["role"],
    recordStart: number,
  ): void => {
    if (elements.length >= limits.max_elements)
      throw decodeLimit(
        BAML_FORMAT,
        `The document has more than max_elements=${String(limits.max_elements)} elements`,
        { name: "max_elements", maximum: limits.max_elements },
        { offset: recordStart },
      );
    const parent = currentElement();
    const value = deferred.at(-1)?.values?.get(recordStart);
    const element: BamlElement = {
      index: elements.length,
      parent: parent?.element.index ?? null,
      depth: parent === undefined ? 0 : parent.element.depth + 1,
      type: typeName(typeId),
      property: currentProperty(),
      role,
      name: null,
      key: value?.key ?? null,
      uid: null,
      connection_id: null,
      properties: [],
      content: [],
    };
    if (value !== undefined) value.attached = true;
    bindingTargets.push(
      parent !== undefined && BINDING_CONTAINERS.has(parent.element.type)
        ? (bindingTargets[parent.element.index] ?? null)
        : element.property,
    );
    charge(element.type, element.property);
    elements.push(element);
    if (element.role !== "element") keyRootDepth += 1;
    if (element.type === typeName(-KNOWN.binding)) bindingDepth += 1;
    const frame: ElementFrame = {
      kind: "element",
      element,
      statics: value?.statics ?? parent?.statics ?? null,
    };
    frames.push(frame);
    elementFrames.push(frame);
  };
  const isConverterExtension = (type: string): boolean =>
    type === typeName(-KNOWN.staticResource) ||
    type === typeName(-KNOWN.dynamicResource) ||
    type === typeName(-KNOWN.staticExtension) ||
    type === typeName(-KNOWN.typeExtension);
  const isExtensionElement = (element: BamlElement): boolean =>
    element.property === "Binding.RelativeSource" ||
    element.property === "Binding.Converter" ||
    element.type === typeName(-KNOWN.relativeSource) ||
    isConverterExtension(element.type);
  const extensionTag = (element: BamlElement): string => {
    const type = shortName(element.type).replace(/Extension$/u, "");
    return type === "Type" ? "x:Type" : type === "Static" ? "x:Static" : type;
  };
  const visitExtension = (
    element: BamlElement,
    emit: (piece: string) => void,
  ): void => {
    const stack: (BamlElement | string)[] = [element];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (typeof item === "string") {
        emit(item);
        continue;
      }
      const children = extensionChildren.get(item.index) ?? [];
      const hasArgs =
        item.content.length > 0 ||
        item.properties.length > 0 ||
        children.length > 0;
      stack.push("}");
      let remaining =
        item.content.length + item.properties.length + children.length;
      const pushSep = (): void => {
        remaining -= 1;
        if (remaining > 0) stack.push(", ");
      };
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        stack.push(child.element, "=", shortName(child.property));
        pushSep();
      }
      for (let i = item.properties.length - 1; i >= 0; i -= 1) {
        const { property, value } = item.properties[i]!;
        stack.push(value ?? "?", "=", shortName(property));
        pushSep();
      }
      for (let i = item.content.length - 1; i >= 0; i -= 1) {
        stack.push(item.content[i]!);
        pushSep();
      }
      if (hasArgs) stack.push(" ");
      stack.push(extensionTag(item), "{");
    }
  };
  const extensionText = (element: BamlElement): string => {
    chargeExtension(element);
    const parts: string[] = [];
    visitExtension(element, (piece) => {
      parts.push(piece);
    });
    return parts.join("");
  };
  const chargeExtension = (element: BamlElement): void => {
    visitExtension(element, (piece) => {
      textBytes += Buffer.byteLength(piece, "utf8");
      if (textBytes > limits.max_text_bytes)
        throw decodeLimit(
          BAML_FORMAT,
          `The report needs more than max_text_bytes=${String(limits.max_text_bytes)} bytes of text`,
          { name: "max_text_bytes", maximum: limits.max_text_bytes },
          { field: "extension" },
        );
    });
  };
  const resolveChildClause = (
    value: BamlElement | string | undefined,
  ): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === "string") {
      charge(value);
      return value;
    }
    return extensionText(value);
  };
  const closeElement = (): void => {
    const top = frames.at(-1);
    if (top?.kind !== "element") {
      unbalanced += 1;
      while (frames.length > 0 && frames.at(-1)?.kind !== "element")
        frames.pop();
      if (frames.length === 0) return;
    }
    const frame = frames.pop() as ElementFrame;
    elementFrames.pop();
    const { element } = frame;
    const parentElement = elementFrames.at(-1)?.element;
    if (
      parentElement !== undefined &&
      element.property !== null &&
      (keyRootDepth > 0 ||
        (bindingDepth > 0 && isExtensionElement(parentElement)))
    ) {
      const children = extensionChildren.get(parentElement.index) ?? [];
      children.push({ property: element.property, element });
      extensionChildren.set(parentElement.index, children);
    }
    if (
      parentElement !== undefined &&
      parentElement.type === typeName(-KNOWN.binding) &&
      (element.property === "Binding.RelativeSource" ||
        element.property === "Binding.Converter")
    ) {
      const clauses = bindingChildClauses.get(parentElement.index) ?? {};
      if (element.property === "Binding.RelativeSource")
        clauses.relative_source = element;
      else
        clauses.converter = isConverterExtension(element.type)
          ? element
          : element.type;
      bindingChildClauses.set(parentElement.index, clauses);
    }
    if (element.role === "key") {
      const entry = keySection()?.keys.at(-1);
      if (entry !== undefined) entry.key = extensionText(element);
    } else if (element.role === "static-resource") {
      const entry = keySection()?.keys.at(-1);
      entry?.statics.push(element.content[0] ?? extensionText(element));
    } else if (element.type === typeName(-KNOWN.binding)) {
      const clause = (name: string): string | undefined => {
        const value = element.properties.find(
          ({ property }) => property === `Binding.${name}`,
        )?.value;
        return value === null || value === undefined ? undefined : value;
      };
      const childClauses = bindingChildClauses.get(element.index);
      const path = clause("Path") ?? element.content[0] ?? null;
      const elementName = clause("ElementName");
      const mode = clause("Mode");
      const converterProp = clause("Converter");
      const converter =
        converterProp === undefined
          ? resolveChildClause(childClauses?.converter)
          : (charge(converterProp), converterProp);
      const relativeSourceProp = clause("RelativeSource");
      const relativeSource =
        relativeSourceProp === undefined
          ? resolveChildClause(childClauses?.relative_source)
          : (charge(relativeSourceProp), relativeSourceProp);
      const target = bindingTargets[element.index] ?? null;
      charge(path, target, elementName, mode);
      bindings.push({
        element: element.index,
        property: target,
        kind: "Binding",
        path,
        ...(elementName === undefined ? {} : { element_name: elementName }),
        ...(mode === undefined ? {} : { mode }),
        ...(converter === undefined ? {} : { converter }),
        ...(relativeSource === undefined
          ? {}
          : { relative_source: relativeSource }),
      });
    } else if (
      element.type === typeName(-KNOWN.staticResource) ||
      element.type === typeName(-KNOWN.dynamicResource)
    ) {
      const key = element.content[0];
      if (
        key !== undefined &&
        element.property !== null &&
        element.parent !== null
      ) {
        charge(element.property, key);
        references.push({
          element: element.parent,
          property: element.property,
          kind:
            element.type === typeName(-KNOWN.staticResource)
              ? "StaticResource"
              : "DynamicResource",
          key,
        });
      }
    }
    if (element.role !== "element") keyRootDepth -= 1;
    if (element.type === typeName(-KNOWN.binding)) bindingDepth -= 1;
    if (keyRootDepth === 0 && bindingDepth === 0) extensionChildren.clear();
  };

  const customValue = (
    cursor: RecordCursor,
    serializerId: number,
  ): string | null => {
    const length = cursor.remaining();
    switch (serializerId) {
      case KNOWN.dependencyPropertyConverter: {
        if (length === 2) return propertyName(cursor.i16());
        const owner = cursor.i16();
        return `${shortName(typeName(owner))}.${cursor.string()}`;
      }
      case KNOWN.booleanConverter:
        return length === 1 ? (cursor.u8() === 0 ? "False" : "True") : null;
      case KNOWN.enumConverter:
        return length === 4 ? String(cursor.i32()) : null;
      case KNOWN.stringConverter:
        return cursor.string();
      case KNOWN.brushSerializer: {
        const kind = cursor.u8();
        if (kind === 1 && length === 5)
          return `#${cursor.u32().toString(16).toUpperCase().padStart(8, "0")}`;
        if (kind === 2) return cursor.string();
        return null;
      }
      default:
        return null;
    }
  };

  const closeSection = (section: DeferredSection): void => {
    const missing = section.keys.find(({ attached }) => !attached);
    if (missing !== undefined)
      throw malformedInput(
        BAML_FORMAT,
        `Dictionary key ${missing.key ?? "(element key)"} does not start a value element`,
        { offset: section.end, field: "DefAttributeKey.valuePosition" },
      );
  };

  let offset = featureEnd + 12;
  let records = 0;
  let ended = false;
  while (offset < bytes.length) {
    records += 1;
    if (records > limits.max_records)
      throw decodeLimit(
        BAML_FORMAT,
        `The document has more than max_records=${String(limits.max_records)} records`,
        { name: "max_records", maximum: limits.max_records },
        { offset },
      );
    const recordStart = offset;
    const type = reader.u8(offset);
    const layout = RECORD_LAYOUTS[type];
    if (layout === undefined || layout[1] === null)
      throw malformedInput(
        BAML_FORMAT,
        `Byte 0x${type.toString(16)} is not a BAML record type`,
        { offset, field: "record.type" },
      );
    const [name, width] = layout;
    let dataStart = offset + 1;
    let end: number;
    if (width === "variable") {
      const size = readInt7(bytes, dataStart);
      if (!size.ok)
        throw size.error === "truncated"
          ? truncatedInput(BAML_FORMAT, `${String(name)} size is truncated`, {
              offset: dataStart,
              field: "record.size",
              extent: {
                availableBytes: bytes.length - dataStart,
                requiredBytes: bytes.length - dataStart + 1,
              },
            })
          : malformedInput(
              BAML_FORMAT,
              `${String(name)} size is not a 7-bit integer`,
              {
                offset: dataStart,
                field: "record.size",
              },
            );
      if (size.value.value < size.value.size)
        throw malformedInput(BAML_FORMAT, `${String(name)} size is too small`, {
          offset: dataStart,
          field: "record.size",
        });
      end = dataStart + size.value.value;
      dataStart += size.value.size;
    } else {
      end = dataStart + width;
    }
    if (end > bytes.length)
      throw truncatedInput(BAML_FORMAT, `${String(name)} record is truncated`, {
        offset: recordStart,
        field: "record",
        extent: {
          availableBytes: bytes.length - recordStart,
          requiredBytes: end - recordStart,
        },
      });
    const recordName: RecordName = name;
    recordCounts[recordName] = (recordCounts[recordName] ?? 0) + 1;
    const cursor = new RecordCursor(reader, dataStart, end, recordName);

    while (deferred.length > 0 && recordStart >= deferred.at(-1)!.end)
      closeSection(deferred.pop()!);
    const section = keySection();
    if (
      section !== undefined &&
      section.keyDepth === 0 &&
      ![
        RECORD.DefAttributeKeyString,
        RECORD.DefAttributeKeyType,
        RECORD.KeyElementStart,
        RECORD.StaticResourceStart,
        RECORD.OptimizedStaticResource,
        RECORD.LineNumberAndPosition,
        RECORD.LinePosition,
      ].includes(type)
    ) {
      const values = new Map<number, KeyEntry>();
      for (const entry of section.keys) {
        const at = recordStart + entry.valuePosition;
        if (entry.valuePosition < 0 || at >= section.end)
          throw malformedInput(
            BAML_FORMAT,
            "A dictionary key's value position lies outside its deferred content",
            { offset: recordStart, field: "DefAttributeKey.valuePosition" },
          );
        values.set(at, entry);
      }
      section.values = values;
    }

    switch (type) {
      case RECORD.DocumentStart:
      case RECORD.EndAttributes:
      case RECORD.LineNumberAndPosition:
      case RECORD.LinePosition:
      case RECORD.ContentProperty:
      case RECORD.XmlAttribute:
      case RECORD.ProcessingInstruction:
      case RECORD.Comment:
      case RECORD.DefTag:
      case RECORD.StaticResourceId:
        break;
      case RECORD.DocumentEnd:
        ended = true;
        break;
      case RECORD.AssemblyInfo: {
        const assemblyId = cursor.i16();
        assemblies.set(assemblyId, cursor.string());
        break;
      }
      case RECORD.TypeInfo:
      case RECORD.TypeSerializerInfo: {
        const typeId = cursor.i16();
        const assemblyId = cursor.i16() & 0x0fff;
        types.set(typeId, { name: cursor.string(), assemblyId });
        break;
      }
      case RECORD.AttributeInfo: {
        const attributeId = cursor.i16();
        const ownerTypeId = cursor.i16();
        const usage = cursor.u8();
        attributes.set(attributeId, {
          ownerTypeId,
          usage,
          name: cursor.string(),
        });
        break;
      }
      case RECORD.StringInfo: {
        const stringId = cursor.i16();
        strings.set(stringId, cursor.string());
        break;
      }
      case RECORD.XmlnsProperty: {
        const prefix = cursor.string();
        const namespace = cursor.string();
        const ids: number[] = [];
        for (let left = cursor.i16(); left > 0; left -= 1)
          ids.push(cursor.i16());
        const names = ids.map(
          (assembly) =>
            assemblyName(assembly) ?? `#assembly${String(assembly)}`,
        );
        charge(prefix, namespace, ...names);
        xmlNamespaces.push({ prefix, namespace, assemblies: names });
        break;
      }
      case RECORD.PIMapping: {
        const xmlNamespace = cursor.string();
        const clrNamespace = cursor.string();
        const assembly = assemblyName(cursor.i16());
        charge(xmlNamespace, clrNamespace, assembly);
        clrMappings.push({
          xml_namespace: xmlNamespace,
          clr_namespace: clrNamespace,
          assembly,
        });
        break;
      }
      case RECORD.ElementStart:
      case RECORD.NamedElementStart: {
        const typeId = cursor.i16();
        openElement(typeId, "element", recordStart);
        break;
      }
      case RECORD.StaticResourceStart: {
        const typeId = cursor.i16();
        if (section !== undefined) section.keyDepth += 1;
        openElement(typeId, "static-resource", recordStart);
        break;
      }
      case RECORD.KeyElementStart: {
        const typeId = cursor.i16();
        cursor.u8();
        const valuePosition = cursor.i32();
        if (section !== undefined) {
          section.keys.push({
            key: null,
            valuePosition,
            statics: [],
            attached: false,
          });
          section.keyDepth += 1;
        }
        openElement(typeId, "key", recordStart);
        break;
      }
      case RECORD.ElementEnd:
        closeElement();
        break;
      case RECORD.KeyElementEnd:
      case RECORD.StaticResourceEnd:
        closeElement();
        if (section !== undefined && section.keyDepth > 0)
          section.keyDepth -= 1;
        break;
      case RECORD.DefAttributeKeyString:
      case RECORD.DefAttributeKeyType: {
        const valueId = cursor.i16();
        const isType = type === RECORD.DefAttributeKeyType;
        if (isType) cursor.u8();
        const valuePosition = cursor.i32();
        if (section !== undefined) {
          const key = isType
            ? `{x:Type ${typeName(valueId)}}`
            : stringValue(valueId);
          charge(key);
          section.keys.push({
            key,
            valuePosition,
            statics: [],
            attached: false,
          });
        }
        break;
      }
      case RECORD.OptimizedStaticResource: {
        const flags = cursor.u8();
        const valueId = cursor.i16();
        const key =
          (flags & OPTIMIZED_TYPE_VALUE) !== 0
            ? `{x:Type ${typeName(valueId)}}`
            : (flags & OPTIMIZED_STATIC_VALUE) !== 0
              ? `{x:Static ${staticMember(valueId)}}`
              : stringValue(valueId);
        section?.keys.at(-1)?.statics.push(key);
        break;
      }
      case RECORD.DeferableContentStart: {
        const size = cursor.i32();
        const sectionEnd = end + size;
        const outer = deferred.at(-1);
        if (
          size < 0 ||
          sectionEnd > bytes.length ||
          (outer !== undefined && sectionEnd > outer.end)
        )
          throw malformedInput(
            BAML_FORMAT,
            "Deferred content extends past its document or enclosing section",
            { offset: recordStart, field: recordName },
          );
        deferred.push({ end: sectionEnd, keys: [], keyDepth: 0, values: null });
        break;
      }
      case RECORD.PropertyComplexStart:
      case RECORD.PropertyArrayStart:
      case RECORD.PropertyIListStart:
      case RECORD.PropertyIDictionaryStart:
        if (frames.at(-1)?.kind !== "element")
          throw malformedInput(
            BAML_FORMAT,
            `${recordName} does not open directly inside an element`,
            { offset: recordStart, field: recordName },
          );
        frames.push({ kind: "property", name: propertyName(cursor.i16()) });
        break;
      case RECORD.PropertyComplexEnd:
      case RECORD.PropertyArrayEnd:
      case RECORD.PropertyIListEnd:
      case RECORD.PropertyIDictionaryEnd:
        if (frames.at(-1)?.kind === "property") frames.pop();
        else unbalanced += 1;
        break;
      case RECORD.ConstructorParametersStart:
        if (frames.at(-1)?.kind !== "element")
          throw malformedInput(
            BAML_FORMAT,
            "ConstructorParametersStart does not open directly inside an element",
            { offset: recordStart, field: recordName },
          );
        frames.push({ kind: "constructor" });
        break;
      case RECORD.ConstructorParametersEnd:
        if (frames.at(-1)?.kind === "constructor") frames.pop();
        else unbalanced += 1;
        break;
      case RECORD.ConstructorParameterType:
        addContent(`{x:Type ${typeName(cursor.i16())}}`);
        break;
      case RECORD.ConnectionId: {
        const element = currentElement()?.element;
        if (element === undefined) unbalanced += 1;
        else element.connection_id = cursor.i32();
        break;
      }
      case RECORD.Property:
      case RECORD.PropertyWithConverter: {
        const attributeId = cursor.i16();
        const value = cursor.string();
        const converter =
          type === RECORD.PropertyWithConverter ? typeName(cursor.i16()) : null;
        const property = propertyName(attributeId);
        const element = currentElement()?.element;
        if (
          element !== undefined &&
          (attributes.get(attributeId)?.usage === RUNTIME_NAME_USAGE ||
            property === "FrameworkElement.Name" ||
            property === "FrameworkContentElement.Name")
        ) {
          charge(value);
          element.name = value;
        }
        addProperty(
          property,
          converter === null ? "literal" : "converted",
          value,
          converter,
        );
        break;
      }
      case RECORD.PropertyCustom: {
        const property = propertyName(cursor.i16());
        const serializerId = cursor.i16() & ~SERIALIZER_TYPE_VALUE;
        const value = customValue(cursor, serializerId);
        if (value === null) undecodedCustomValues += 1;
        addProperty(property, "custom", value, typeName(-serializerId));
        break;
      }
      case RECORD.PropertyWithExtension: {
        const property = propertyName(cursor.i16());
        const flags = cursor.i16();
        const valueId = cursor.i16();
        const extensionId = flags & EXTENSION_ID_MASK;
        const argument =
          (flags & STATIC_EXTENSION_VALUE) !== 0
            ? `{x:Static ${staticMember(valueId)}}`
            : (flags & TYPE_EXTENSION_VALUE) !== 0
              ? `{x:Type ${typeName(valueId)}}`
              : extensionId === KNOWN.templateBinding
                ? propertyName(valueId)
                : extensionId === KNOWN.staticExtension
                  ? staticMember(valueId)
                  : extensionId === KNOWN.typeExtension
                    ? typeName(valueId)
                    : stringValue(valueId);
        const extension = typeName(-extensionId);
        addProperty(
          property,
          "extension",
          `{${shortName(extension)
            .replace(/Extension$/u, "")
            .replace(/^(Static|Type)$/u, "x:$1")} ${argument}}`,
          extension,
        );
        if (extensionId === KNOWN.staticResource)
          reference(property, "StaticResource", argument);
        else if (extensionId === KNOWN.dynamicResource)
          reference(property, "DynamicResource", argument);
        else if (extensionId === KNOWN.templateBinding) {
          const element = currentElement()?.element;
          if (element !== undefined) {
            charge(property, argument);
            bindings.push({
              element: element.index,
              property,
              kind: "TemplateBinding",
              path: argument,
            });
          }
        }
        break;
      }
      case RECORD.PropertyWithStaticResourceId: {
        const property = propertyName(cursor.i16());
        const index = cursor.i16();
        const key = currentElement()?.statics?.[index];
        if (key === undefined)
          unresolved.add(`static resource ${String(index)}`);
        const text = key ?? `#staticResource${String(index)}`;
        addProperty(property, "static-resource", `{StaticResource ${text}}`);
        reference(property, "StaticResource", text);
        break;
      }
      case RECORD.PropertyStringReference: {
        const property = propertyName(cursor.i16());
        addProperty(property, "string", stringValue(cursor.i16()));
        break;
      }
      case RECORD.PropertyTypeReference: {
        const property = propertyName(cursor.i16());
        addProperty(property, "type", `{x:Type ${typeName(cursor.i16())}}`);
        break;
      }
      case RECORD.Text:
      case RECORD.LiteralContent:
        addContent(cursor.string());
        break;
      case RECORD.TextWithConverter:
        addContent(cursor.string());
        break;
      case RECORD.TextWithId:
        addContent(stringValue(cursor.i16()));
        break;
      case RECORD.RoutedEvent:
      case RECORD.ClrEvent: {
        const property = propertyName(cursor.i16());
        addProperty(property, "event", cursor.string());
        break;
      }
      case RECORD.DefAttribute:
      case RECORD.PresentationOptionsAttribute: {
        const value = cursor.string();
        const directive = stringValue(cursor.i16());
        const element = currentElement()?.element;
        if (type === RECORD.DefAttribute && element !== undefined) {
          charge(value);
          if (directive === "Name") element.name = value;
          else if (directive === "Key") element.key = value;
          else if (directive === "Uid") element.uid = value;
          else if (directive === "Class") className = value;
        }
        addProperty(
          `${type === RECORD.DefAttribute ? "x" : "PresentationOptions"}:${directive}`,
          "directive",
          value,
        );
        break;
      }
      default:
        break;
    }
    offset = end;
    if (ended) break;
  }
  for (const section of deferred.reverse()) closeSection(section);
  if (!ended)
    throw truncatedInput(
      BAML_FORMAT,
      "The record stream ends before DocumentEnd",
      {
        offset,
        field: "DocumentEnd",
        extent: { availableBytes: 0, requiredBytes: 1 },
      },
    );

  for (const name of assemblies.values()) charge(name);
  for (const { name, assemblyId } of types.values())
    charge(name, assemblyName(assemblyId));
  const coverage = new CoverageAccumulator().recordComplete();
  if (offset < bytes.length)
    coverage.recordOmission("trailing bytes after DocumentEnd");
  if (unresolved.size > 0) coverage.recordOmission("undeclared IDs");
  if (unbalanced > 0) coverage.recordOmission("records outside an element");
  if (frames.length > 0) coverage.recordOmission("scopes open at DocumentEnd");
  if (undecodedCustomValues > 0)
    coverage.recordOmission("undecoded binary-serialized values");
  const root = elements[0];
  const rootClass =
    root !== undefined &&
    [...types.values()].some(({ name: declared }) => declared === root.type)
      ? root.type
      : null;
  const resolvedClassName = className ?? rootClass;
  const eventHandlers: NonNullable<BamlDocument["event_handlers"]> = [];
  for (const element of elements) {
    for (const property of element.properties) {
      if (property.value_kind !== "event" || property.value === null) continue;
      charge(
        element.type,
        element.name,
        property.property,
        property.value,
        resolvedClassName,
      );
      eventHandlers.push({
        element: element.index,
        element_type: element.type,
        element_name: element.name,
        connection_id: element.connection_id,
        event: property.property,
        handler: property.value,
        class_name: resolvedClassName,
      });
    }
  }
  const limitations: string[] = [];
  if (offset < bytes.length)
    limitations.push(
      `${String(bytes.length - offset)} byte(s) follow DocumentEnd and were not read.`,
    );
  if (unresolved.size > 0)
    limitations.push(
      `${String(unresolved.size)} type, property, string or static resource ID(s) are not declared before use and are shown as #IDs: ${[...unresolved].slice(0, 8).join(", ")}.`,
    );
  if (unbalanced > 0)
    limitations.push(
      `${String(unbalanced)} record(s) end or attach to an element that is not open.`,
    );
  if (frames.length > 0)
    limitations.push(
      `${String(frames.length)} element or property scope(s) are still open at DocumentEnd.`,
    );
  if (undecodedCustomValues > 0)
    limitations.push(
      `${String(undecodedCustomValues)} binary-serialized value(s), such as path geometry or point collections, are named by serializer and not decoded.`,
    );
  const systemKeys = elements.some(({ properties }) =>
    properties.some(
      ({ value }) => value?.includes("SystemResourceKey#") === true,
    ),
  );
  if (systemKeys)
    limitations.push(
      "WPF system resource keys (SystemColors, SystemFonts, SystemParameters) are shown by their BAML ID, not their name.",
    );
  return {
    artifact,
    format,
    known_types_source: WPF_BAML_KNOWN_SOURCE,
    class_name: resolvedClassName,
    assemblies: [...assemblies].map(([assemblyId, name]) => ({
      id: assemblyId,
      name,
    })),
    types: [...types].map(([typeId, { name, assemblyId }]) => ({
      id: typeId,
      name,
      assembly: assemblyName(assemblyId),
    })),
    xml_namespaces: xmlNamespaces,
    clr_mappings: clrMappings,
    elements,
    bindings,
    event_handlers: eventHandlers,
    resource_references: references,
    record_counts: recordCounts,
    coverage: {
      status: coverage.finalizeKnown(),
      records,
      elements: elements.length,
    },
    limitations,
  };
};
