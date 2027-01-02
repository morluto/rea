import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { BoundedListCollector, type BoundedList } from "../boundedList.js";
import { uniffiLibrarySchema } from "../native/uniffiLibrary.js";
import {
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const SUMMARY_NAMESPACES = 32;
const count = z.int().nonnegative();
const libraryFactsSchema = uniffiLibrarySchema.pick({
  artifact: true,
  format: true,
  architecture: true,
  coverage: true,
});
const namespaceSummarySchema = z.strictObject({
  name: z.string(),
  contract_version: z.int().nonnegative().nullable(),
  object_count: count,
  method_count: count,
  constructor_count: count,
  function_count: count,
  callback_interface_count: count,
  metadata_count: count,
});
export const uniffiLibrarySummarySchema = libraryFactsSchema.extend({
  namespaces: z.array(namespaceSummarySchema),
  namespace_count: count,
  text_truncated: z.boolean(),
  limitation_count: count,
});

const unparsed = z.unknown().optional();
const { namespaces, limitations } = uniffiLibrarySchema.shape;
const libraryHeader = uniffiLibrarySchema.extend({
  namespaces: unparsed,
  limitations: unparsed,
});
const namespaceFields = namespaces.element.shape;
const namespaceHeader = namespaces.element.extend({
  metadata: unparsed,
  objects: unparsed,
  functions: unparsed,
  callback_interfaces: unparsed,
  unclassified_symbols: unparsed,
});
const objectFields = namespaceFields.objects.element.shape;
const objectHeader = namespaceFields.objects.element.extend({
  constructors: unparsed,
  methods: unparsed,
});
const metadataFields = namespaceFields.metadata.element.shape.fields;
const metadataHeader = namespaceFields.metadata.element.extend({
  fields: unparsed,
});
type Path = readonly PropertyKey[];
type NamespaceSummary = z.output<typeof namespaceSummarySchema>;

export const readUniffiLibrarySummary = createReportStepsReader<{
  facts: z.output<typeof libraryFactsSchema>;
  namespaces: BoundedList<NamespaceSummary>;
  namespaceCount: number;
  limitations: string[];
}>(function* (source) {
  const issues: z.core.$ZodIssue[] = [];
  const library = checkValueAtPath(libraryHeader, source, [], issues);
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  const checkpoint = createCollectionCheckpoint();
  const check = (
    schema: z.ZodArray<z.ZodType>,
    rows: unknown,
    path: Path,
    row?: Parameters<typeof checkRowsSteps>[4],
  ) => checkRowsSteps(schema, rows, path, issues, row, checkpoint);

  function* checkMetadata(value: unknown, path: Path): Generator<void> {
    checkValueAtPath(metadataHeader, value, path, issues);
    if (!isRecord(value)) return;
    const fields = value.fields;
    const fieldsPath = [...path, "fields"];
    if (!z.core.util.isPlainObject(fields)) {
      checkValueAtPath(metadataFields, fields, fieldsPath, issues);
      return;
    }
    for (const key of Reflect.ownKeys(fields)) {
      if (checkpoint()) yield;
      if (
        key === "__proto__" ||
        !Object.prototype.propertyIsEnumerable.call(fields, key)
      )
        continue;
      checkValueAtPath(
        metadataFields,
        { [key]: Reflect.get(fields, key) },
        fieldsPath,
        issues,
      );
    }
  }

  const listed = new BoundedListCollector<NamespaceSummary>(SUMMARY_NAMESPACES);
  const namespaceCount = yield* check(
    namespaces,
    source.namespaces,
    ["namespaces"],
    function* (value, path) {
      const namespace = checkValueAtPath(namespaceHeader, value, path, issues);
      if (!isRecord(value)) return;
      const metadataCount = yield* check(
        namespaceFields.metadata,
        value.metadata,
        [...path, "metadata"],
        checkMetadata,
      );
      let methodCount = 0;
      let constructorCount = 0;
      const objectCount = yield* check(
        namespaceFields.objects,
        value.objects,
        [...path, "objects"],
        function* (object, objectPath) {
          checkValueAtPath(objectHeader, object, objectPath, issues);
          if (!isRecord(object)) return;
          constructorCount += yield* check(
            objectFields.constructors,
            object.constructors,
            [...objectPath, "constructors"],
          );
          methodCount += yield* check(objectFields.methods, object.methods, [
            ...objectPath,
            "methods",
          ]);
        },
      );
      const functionCount = yield* check(
        namespaceFields.functions,
        value.functions,
        [...path, "functions"],
      );
      const callbackCount = yield* check(
        namespaceFields.callback_interfaces,
        value.callback_interfaces,
        [...path, "callback_interfaces"],
      );
      yield* check(
        namespaceFields.unclassified_symbols,
        value.unclassified_symbols,
        [...path, "unclassified_symbols"],
      );
      if (namespace !== undefined)
        listed.push({
          name: namespace.name,
          contract_version: namespace.contract_version,
          object_count: objectCount,
          method_count: methodCount,
          constructor_count: constructorCount,
          function_count: functionCount,
          callback_interface_count: callbackCount,
          metadata_count: metadataCount,
        });
    },
  );
  const messages: string[] = [];
  yield* check(
    limitations,
    source.limitations,
    ["limitations"],
    (value, path) => {
      const message = checkValueAtPath(
        limitations.element,
        value,
        path,
        issues,
      );
      if (message !== undefined) messages.push(message);
    },
  );
  if (library === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, format, architecture, coverage } = library;
  return {
    success: true,
    data: {
      facts: { artifact, format, architecture, coverage },
      namespaces: listed.toList(),
      namespaceCount,
      limitations: messages,
    },
  };
});
