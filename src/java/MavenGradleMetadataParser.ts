import { MavenGradleUnresolvedCollector } from "./MavenGradleUnresolvedCollector.js";
import { Budget } from "../domain/budget.js";
import {
  decodeXmlPlistText,
  XmlPlistTextDecodeError,
} from "../domain/propertyListXmlText.js";
import { parseJsonWithDuplicatePolicy } from "../domain/jsonDuplicateMember.js";
import { isRecord } from "../kernel/isRecord.js";
import { trimEdges } from "../kernel/trimEdges.js";
import { malformedInput, unsupportedInput } from "../domain/parseFailure.js";
import type { Element, Node } from "@xmldom/xmldom";

import {
  isXmlElement,
  iterateXmlChildElements,
  opensLikeXml,
  parseTrueFalseText,
  parseXmlDocumentWithinNodeLimit,
  xmlChildElements,
  xmlChildrenNamed,
  xmlFirstChildNamed,
} from "../domain/xmlDocument.js";
import {
  mavenGradleReportLimits,
  type MavenGradleReportLimitField,
  type MavenGradleReportLimits,
  requestedVersionKind,
  type MavenGradleDependency,
  type MavenGradleMetadata,
} from "../domain/java/mavenGradleMetadata.js";
import { redactRecordedTransportUrl } from "../domain/recordedTransportUrl.js";
import {
  MAVEN_GRADLE_METADATA_FORMAT,
  metadataReportLimit,
} from "./MavenGradleMetadata.errors.js";

const malformedMetadata = malformedInput.bind(
  undefined,
  MAVEN_GRADLE_METADATA_FORMAT,
);
const unsupportedMetadata = unsupportedInput.bind(
  undefined,
  MAVEN_GRADLE_METADATA_FORMAT,
);

const BASE_LIMITATIONS = [
  "This workflow reads a Maven POM or Gradle module-metadata document without running Maven or Gradle, resolving a dependency tree, or contacting a repository.",
  "Requested versions, ranges, and property spellings are recorded as written; interpolation and parent/BOM inheritance are not performed.",
] as const;

const GRADLE_MODULE_METADATA_VERSION = "1.1";

const soleNamed = (element: Element, local: string): Element | undefined => {
  const [match, duplicate] = iterateXmlChildElements(
    element,
    local,
    element.namespaceURI ?? "",
  );
  if (duplicate !== undefined)
    throw malformedMetadata(
      `Maven POM declares <${local}> more than once in one <${element.localName}>.`,
    );
  return match;
};

/** Maven names each POM model namespace by this prefix and its model version. */
const MAVEN_POM_NAMESPACE_PREFIX = "http://maven.apache.org/POM/";
/** Model versions released Maven reads: 4.0.0, and 4.1.0 for Maven 4 builds. */
const MAVEN_POM_MODEL_VERSIONS: readonly string[] = ["4.0.0", "4.1.0"];
const MAVEN_4_MODEL_VERSION = "4.1.0";

/**
 * A Maven POM root: `project` in a Maven POM namespace, or a namespace-free
 * `project` that declares `modelVersion` or `artifactId`. Ant and other
 * `project` vocabularies declare neither and are not POMs.
 */
const isMavenProjectRoot = (root: Node | null): root is Element => {
  if (!isXmlElement(root) || root.localName !== "project") return false;
  if (root.namespaceURI?.startsWith(MAVEN_POM_NAMESPACE_PREFIX) === true)
    return true;
  return (
    (root.namespaceURI === null || root.namespaceURI === "") &&
    (xmlFirstChildNamed(root, "modelVersion", "") !== undefined ||
      xmlFirstChildNamed(root, "artifactId", "") !== undefined)
  );
};

/** Refuse a report whose expanded collection would outgrow its fixed allowance. */
const admit = (
  allowance: MavenGradleReportLimitField,
  limit: number,
  required: number,
): void => {
  if (required > limit) throw metadataReportLimit(allowance, limit, required);
};

/** Maven coordinates and property values are text declarations, not XML trees. */
const mavenText = (element: Element): string | null => {
  const parts: string[] = [];
  for (
    let child = element.firstChild;
    child !== null;
    child = child.nextSibling
  ) {
    if (isXmlElement(child))
      throw malformedMetadata(
        `Maven POM <${element.tagName}> must contain text without nested elements.`,
      );
    // Text (3) and CDATA section (4) nodes both carry character data.
    if (child.nodeType === 3 || child.nodeType === 4)
      parts.push(child.nodeValue ?? "");
  }
  // Maven's model reader applies Java String.trim() to scalar declarations,
  // including property values. Non-ASCII edge characters remain part of them.
  const text = trimEdges(parts.join(""), (character) => character <= " ");
  return text === "" ? null : text;
};

const childText = (element: Element, local: string): string | null => {
  const child = soleNamed(element, local);
  return child === undefined ? null : mavenText(child);
};

/**
 * The POM model version: `modelVersion` when declared, otherwise the version
 * named by the project namespace, as Maven 4 derives it. A namespaced POM must
 * name a supported model both ways; legacy namespace-free POMs keep any
 * declared `modelVersion`.
 */
const mavenModelVersion = (root: Element): string | null => {
  const namespace = root.namespaceURI ?? "";
  if (!namespace.startsWith(MAVEN_POM_NAMESPACE_PREFIX))
    return childText(root, "modelVersion");
  const namespaceVersion = namespace.slice(MAVEN_POM_NAMESPACE_PREFIX.length);
  if (!MAVEN_POM_MODEL_VERSIONS.includes(namespaceVersion))
    throw unsupportedMetadata(
      "Maven POM uses a model namespace this reader does not support; it reads the 4.0.0 and 4.1.0 POM models.",
    );
  const declared = childText(root, "modelVersion");
  if (declared !== null && !MAVEN_POM_MODEL_VERSIONS.includes(declared))
    throw unsupportedMetadata(
      "Maven POM declares a modelVersion this reader does not support; it reads the 4.0.0 and 4.1.0 POM models.",
    );
  return declared ?? namespaceVersion;
};

/** Keep Gradle JSON spelling for Evidence and exact comparisons. */
const gradleText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const gradleStringField = (value: unknown, field: string): string | null => {
  if (value === undefined || typeof value === "string")
    return gradleText(value);
  throw malformedMetadata(
    `Gradle module metadata ${field} is present but is not a string.`,
  );
};

const gradleModule = (record: Record<string, unknown> | null) => ({
  group_id: gradleStringField(record?.group, "group"),
  artifact_id: gradleStringField(record?.module, "module"),
});

const emptyGradleVersion = {
  requires: null,
  prefers: null,
  strictly: null,
  rejects: [] as string[],
};

/** An absent collection is empty; a present one must be a JSON array. */
const gradleArray = (value: unknown, field: string): readonly unknown[] => {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  throw malformedMetadata(
    `Gradle module metadata ${field} is present but is not a JSON array.`,
  );
};

const gradleObject = (
  value: unknown,
  field: string,
): Record<string, unknown> | null => {
  if (value === undefined) return null;
  if (isRecord(value)) return value;
  throw malformedMetadata(
    `Gradle module metadata ${field} is present but is not a JSON object.`,
  );
};

const gradleObjects = (
  value: unknown,
  field: string,
): readonly Record<string, unknown>[] =>
  gradleArray(value, field).map((entry, index) => {
    if (isRecord(entry)) return entry;
    throw malformedMetadata(
      `Gradle module metadata ${field}[${String(index)}] is not a JSON object.`,
    );
  });

const gradleVersionOf = (
  value: unknown,
): NonNullable<MavenGradleDependency["gradle_version"]> => {
  if (value === undefined || typeof value === "string")
    return { ...emptyGradleVersion, requires: gradleText(value) };
  if (!isRecord(value))
    throw malformedMetadata(
      "Gradle module metadata version is present but is neither a string nor a JSON object.",
    );
  const rejects = gradleArray(value.rejects, "version.rejects").map(
    (entry, index) => {
      const text = gradleText(entry);
      if (text !== null) return text;
      throw malformedMetadata(
        `Gradle module metadata version.rejects[${String(index)}] is not a non-empty string.`,
      );
    },
  );
  return {
    requires: gradleStringField(value.requires, "version.requires"),
    prefers: gradleStringField(value.prefers, "version.prefers"),
    strictly: gradleStringField(value.strictly, "version.strictly"),
    rejects,
  };
};

/** Read immediate rows from a single POM list container in source order. */
const mavenRows = (
  parent: Element | undefined,
  containerName: string,
  rowName: string,
): Element[] => {
  if (parent === undefined) return [];
  const container = soleNamed(parent, containerName);
  return container === undefined
    ? []
    : xmlChildrenNamed(container, rowName, container.namespaceURI ?? "");
};

const mavenCoordinates = (element: Element) => ({
  group_id: childText(element, "groupId"),
  artifact_id: childText(element, "artifactId"),
  version: childText(element, "version"),
});

const parseMavenDependencies = <
  Origin extends "dependencies" | "dependencyManagement",
>(
  elements: readonly Element[],
  origin: Origin,
  unresolved: MavenGradleUnresolvedCollector,
  maven4Model: boolean,
): MavenGradleDependency<Origin>[] =>
  elements.map((element, index) => {
    const coordinates = mavenCoordinates(element);
    const type = childText(element, "type");
    const scope = childText(element, "scope");
    // Maven 4 also imports a managed `bom` type, whatever its scope. Only a
    // 4.1.0 model POM is certain to be built by Maven 4 rather than Maven 3.
    const bom_import =
      origin === "dependencyManagement" &&
      ((type === "pom" && scope === "import") ||
        (maven4Model && type === "bom"));
    const exclusions = mavenRows(element, "exclusions", "exclusion").map(
      (exclusion) => ({
        group_id: childText(exclusion, "groupId"),
        artifact_id: childText(exclusion, "artifactId"),
      }),
    );
    const owner =
      origin === "dependencies" ? "dependency" : "dependency_management";
    unresolved.coordinates(coordinates, owner, index, false);
    const optional_spelling = childText(element, "optional");
    const classifier = childText(element, "classifier");
    unresolved.properties(
      [
        ["scope", scope],
        ["type", type],
        ["classifier", classifier],
        ["optional", optional_spelling],
      ],
      owner,
      index,
    );
    return {
      ...coordinates,
      version_kind: requestedVersionKind(coordinates.version, "maven-pom"),
      gradle_version: null,
      scope,
      type,
      optional: parseTrueFalseText(optional_spelling),
      optional_spelling,
      classifier,
      exclusions,
      origin,
      variant: null,
      bom_import,
      platform: false,
    };
  });

const parsePom = (xml: string, limits: MavenGradleReportLimits) => {
  const limitations: string[] = [...BASE_LIMITATIONS];
  // Maven applies XML 1.0 end-of-line handling to property and coordinate text.
  const parsed = parseXmlDocumentWithinNodeLimit(xml, {
    lineEndings: "normalize",
    maximumNodes: limits.xml_nodes,
  });
  if (!parsed.ok && parsed.error.kind === "node-limit")
    throw metadataReportLimit(
      "xml_nodes",
      parsed.error.maximum,
      parsed.error.required,
    );
  if (!parsed.ok && parsed.error.kind === "limit") throw parsed.error;
  if (!parsed.ok)
    throw parsed.error.kind === "unsupported"
      ? unsupportedMetadata(
          "Maven POM declares a document type, which is unsupported.",
        )
      : malformedMetadata("Maven POM is not well-formed XML.");
  const root = parsed.value.documentElement;
  if (!isMavenProjectRoot(root))
    throw unsupportedMetadata(
      "Selected XML document is not a Maven project POM.",
    );
  const maven4Model = mavenModelVersion(root) === MAVEN_4_MODEL_VERSION;
  const unresolved = new MavenGradleUnresolvedCollector(
    limits.unresolved_records,
  );
  const parentElement = soleNamed(root, "parent");
  const parent =
    parentElement === undefined
      ? null
      : {
          ...mavenCoordinates(parentElement),
          packaging: null,
          relative_path: childText(parentElement, "relativePath"),
          relative_path_declared:
            soleNamed(parentElement, "relativePath") !== undefined,
        };
  if (parent !== null) unresolved.coordinates(parent, "parent", null, false);
  const coordinates = {
    ...mavenCoordinates(root),
    packaging: childText(root, "packaging"),
  };
  unresolved.coordinates(coordinates, "project", null, parent !== null);
  unresolved.properties(
    [["packaging", coordinates.packaging]],
    "project",
    null,
  );
  const propertiesElement = soleNamed(root, "properties");
  const properties =
    propertiesElement === undefined
      ? []
      : xmlChildElements(propertiesElement).map((property) => {
          // A property may hold a repository URL; its userinfo never leaves the parser.
          const {
            url: value,
            url_credentials_redacted: value_credentials_redacted,
          } = redactRecordedTransportUrl(mavenText(property));
          // Maven property keys are the written qualified names, not XML
          // expanded names: different prefixes remain different keys.
          return { name: property.tagName, value, value_credentials_redacted };
        });
  const managedElements = mavenRows(
    soleNamed(root, "dependencyManagement"),
    "dependencies",
    "dependency",
  );
  const dependencyElements = mavenRows(root, "dependencies", "dependency");
  admit(
    "dependency_rows",
    limits.dependency_rows,
    managedElements.length + dependencyElements.length,
  );
  admit(
    "exclusions",
    limits.exclusions,
    [...managedElements, ...dependencyElements].reduce(
      (count, element) =>
        count + mavenRows(element, "exclusions", "exclusion").length,
      0,
    ),
  );
  const dependency_management = parseMavenDependencies(
    managedElements,
    "dependencyManagement",
    unresolved,
    maven4Model,
  );
  const dependencies = parseMavenDependencies(
    dependencyElements,
    "dependencies",
    unresolved,
    maven4Model,
  );
  if (parent !== null)
    limitations.push(
      "Parent coordinates are recorded as spelled; the parent POM was not read and inheritance was not applied.",
    );
  if (maven4Model)
    limitations.push(
      "Maven 4 can infer omitted parent coordinates and, in model version 4.1.0, omitted dependency and managed dependency group IDs and versions from the local project tree; that inference was not applied.",
    );
  if (soleNamed(root, "repositories") !== undefined)
    limitations.push(
      "Declared repositories are recorded as unread; they were not contacted.",
    );
  if (soleNamed(root, "profiles") !== undefined)
    limitations.push(
      "POM profiles are present and were not activated; profile-scoped declarations remain unread.",
    );
  if (coordinates.packaging === null)
    limitations.push(
      "Packaging was not declared; Maven would default to jar, but that default was not applied.",
    );
  return {
    format: "maven-pom" as const,
    coordinates,
    parent,
    properties,
    dependencies,
    dependency_management,
    gradle: null,
    unresolved: unresolved.finish(),
    limitations,
  };
};

const parseGradleDependency = <
  Origin extends "variant-dependencies" | "variant-constraints",
>(
  value: unknown,
  origin: Origin,
  variant: string | null,
  platform: boolean,
  index: number,
  unresolved: MavenGradleUnresolvedCollector,
): MavenGradleDependency<Origin> => {
  if (!isRecord(value))
    throw malformedMetadata(
      `Gradle ${origin === "variant-dependencies" ? "dependency" : "dependency constraint"} ${String(index)} is not a JSON object.`,
    );
  const module = gradleModule(value);
  const gradle_version = gradleVersionOf(value.version);
  const coordinates = {
    ...module,
    version:
      gradle_version.requires ??
      gradle_version.strictly ??
      gradle_version.prefers,
  };
  unresolved.coordinates(coordinates, "variant", index, false);
  const excludes = gradleObjects(value.excludes, "excludes");
  const attributes = gradleObject(value.attributes, "dependency.attributes");
  const category = gradleStringField(
    attributes?.["org.gradle.category"],
    "dependency.attributes.org.gradle.category",
  );
  // Gradle publishes artifact selectors on dependencies. Constraints only
  // describe version requirements.
  const selectorField = "thirdPartyCompatibility.artifactSelector";
  const selector =
    origin === "variant-dependencies"
      ? gradleObject(
          gradleObject(value.thirdPartyCompatibility, "thirdPartyCompatibility")
            ?.artifactSelector,
          selectorField,
        )
      : null;
  const type = gradleStringField(selector?.type, `${selectorField}.type`);
  const classifier = gradleStringField(
    selector?.classifier,
    `${selectorField}.classifier`,
  );
  unresolved.properties(
    [
      ["type", type],
      ["classifier", classifier],
    ],
    "variant",
    index,
  );
  return {
    ...coordinates,
    version_kind: requestedVersionKind(coordinates.version, "gradle-module"),
    gradle_version,
    scope: null,
    type,
    optional: null,
    optional_spelling: null,
    classifier,
    exclusions: excludes.map(gradleModule),
    origin,
    variant,
    bom_import: false,
    platform,
    ...(category === null ? {} : { requested_category: category }),
  };
};

const parseGradle = (source: string, limits: MavenGradleReportLimits) => {
  const json = parseJsonWithDuplicatePolicy(source, "reject");
  if (!json.ok) {
    if (json.duplicate !== undefined)
      throw malformedMetadata(
        `Gradle module metadata declares a field more than once in one object (offset ${String(json.duplicate.offset)}).`,
      );
    // Engine diagnostics can quote credential-bearing source; keep the public reason generic.
    throw malformedMetadata("Gradle module metadata is not well-formed JSON.", {
      cause: json.cause,
    });
  }
  const parsed = json.value;
  if (!isRecord(parsed))
    throw unsupportedMetadata(
      "Gradle module metadata root must be a JSON object.",
    );
  const format_version = gradleText(parsed.formatVersion);
  if (format_version === null)
    throw unsupportedMetadata(
      "Selected JSON document is not Gradle module metadata (missing a string formatVersion).",
    );
  if (json.firstObjectMember !== "formatVersion")
    throw malformedMetadata(
      "Gradle module metadata formatVersion must be the first object member.",
    );
  const component = gradleObject(parsed.component, "component");
  const variantsValue = parsed.variants;
  const knownVersion = format_version === GRADLE_MODULE_METADATA_VERSION;
  if (!knownVersion && component === null && !Array.isArray(variantsValue))
    throw unsupportedMetadata(
      "Unrecognized Gradle module metadata formatVersion without component or variants.",
    );
  const limitations: string[] = [
    ...BASE_LIMITATIONS,
    "Gradle variant attributes other than category and usage are not decoded.",
    "available-at coordinates are recorded as spelled; the named module file was not fetched.",
  ];
  if (!knownVersion)
    limitations.push(
      `Recognized fields in this unfamiliar format version were interpreted using Gradle module metadata ${GRADLE_MODULE_METADATA_VERSION}. Version-specific declarations may be unreported.`,
    );
  const unresolved = new MavenGradleUnresolvedCollector(
    limits.unresolved_records,
  );
  const coordinates = {
    ...gradleModule(component),
    version: gradleStringField(component?.version, "component.version"),
    packaging: null,
  };
  unresolved.coordinates(coordinates, "project", null, false);
  let componentMetadata:
    | ReturnType<typeof redactRecordedTransportUrl>
    | null
    | undefined;
  if (component !== null) {
    if (component.url === undefined) componentMetadata = null;
    else if (typeof component.url === "string")
      componentMetadata = redactRecordedTransportUrl(component.url);
    else
      limitations.push(
        "Gradle component.url is not a string. The component metadata location is unknown.",
      );
  }
  const createdBy = gradleObject(parsed.createdBy, "createdBy");
  const createdGradle = gradleObject(createdBy?.gradle, "createdBy.gradle");
  // Count each expanded collection before any report record is built.
  admit(
    "variants",
    limits.variants,
    gradleArray(variantsValue, "variants").length,
  );
  let rowCount = 0;
  const variants = [];
  for (const variant of gradleObjects(variantsValue, "variants")) {
    const rows = [
      gradleArray(variant.dependencies, "dependencies"),
      gradleArray(variant.dependencyConstraints, "dependencyConstraints"),
    ] as const;
    rowCount += rows[0].length + rows[1].length;
    variants.push({ variant, rows });
  }
  admit("dependency_rows", limits.dependency_rows, rowCount);
  let exclusions = 0;
  let rejectedVersions = 0;
  for (const { rows } of variants)
    for (const collection of rows)
      for (const row of collection) {
        if (!isRecord(row)) continue;
        exclusions += gradleArray(row.excludes, "excludes").length;
        if (isRecord(row.version))
          rejectedVersions += gradleArray(
            row.version.rejects,
            "version.rejects",
          ).length;
      }
  admit("exclusions", limits.exclusions, exclusions);
  admit("rejected_versions", limits.rejected_versions, rejectedVersions);
  const dependencies: MavenGradleDependency<"variant-dependencies">[] = [];
  const dependency_management: MavenGradleDependency<"variant-constraints">[] =
    [];
  const gradleVariants: NonNullable<MavenGradleMetadata["gradle"]>["variants"] =
    [];
  let nextIndex = 0;
  const repeatedVariantNames = new Budget(limits.repeated_variant_name_chars);
  const variantNameIndices = new Map<string, number>();
  for (const [index, { variant, rows }] of variants.entries()) {
    const declaredName = variant.name;
    if (declaredName !== undefined && typeof declaredName !== "string")
      throw malformedMetadata(
        `Gradle module metadata variant.name at index ${String(index)} is not a string.`,
      );
    const name =
      declaredName === undefined || declaredName === "" ? null : declaredName;
    if (name !== null) {
      const previous = variantNameIndices.get(name);
      if (previous !== undefined)
        throw malformedMetadata(
          `Gradle module metadata declares a duplicate variant name at indices ${String(previous)} and ${String(index)}.`,
        );
      variantNameIndices.set(name, index);
    }
    const attributes = gradleObject(variant.attributes, "variant.attributes");
    const category = gradleStringField(
      attributes?.["org.gradle.category"],
      "variant.attributes.org.gradle.category",
    );
    const usage = gradleStringField(
      attributes?.["org.gradle.usage"],
      "variant.attributes.org.gradle.usage",
    );
    const platform =
      category === "platform" || category === "enforced-platform";
    const available = gradleObject(variant["available-at"], "available-at");
    const [variantDependencies, constraints] = rows;
    // Every row repeats its variant's name; admit that expansion before
    // building rows, so a long name times many rows cannot outgrow the input.
    const repeated =
      (name?.length ?? 0) * (variantDependencies.length + constraints.length);
    repeatedVariantNames.charge(repeated, () =>
      metadataReportLimit(
        "repeated_variant_name_chars",
        repeatedVariantNames.maximum,
        repeatedVariantNames.used + repeated,
      ),
    );
    const projectRow = <
      Origin extends Parameters<typeof parseGradleDependency>[1],
    >(
      value: unknown,
      origin: Origin,
    ) =>
      parseGradleDependency(
        value,
        origin,
        name,
        platform,
        nextIndex++,
        unresolved,
      );
    for (const dependency of variantDependencies)
      dependencies.push(projectRow(dependency, "variant-dependencies"));
    for (const constraint of constraints)
      dependency_management.push(projectRow(constraint, "variant-constraints"));
    gradleVariants.push({
      name,
      category,
      usage,
      available_at:
        available === null
          ? null
          : {
              ...gradleModule(available),
              version: gradleStringField(
                available.version,
                "available-at.version",
              ),
              ...redactRecordedTransportUrl(
                gradleStringField(available.url, "available-at.url"),
              ),
            },
      dependency_count: variantDependencies.length,
      constraint_count: constraints.length,
    });
  }
  return {
    format: "gradle-module" as const,
    coordinates,
    parent: null,
    properties: [],
    dependencies,
    dependency_management,
    gradle: {
      format_version,
      ...(componentMetadata === undefined
        ? {}
        : { component_metadata: componentMetadata }),
      created_by_gradle: gradleStringField(
        createdGradle?.version,
        "createdBy.gradle.version",
      ),
      variants: gradleVariants,
    },
    unresolved: unresolved.finish(),
    limitations,
  };
};

/**
 * Read text by XML encoding rules, which also cover UTF-8 JSON. Maven reads a
 * POM in its declared encoding, and ISO-8859-1 POMs are common.
 */
const decodeMetadataText = (bytes: Uint8Array): string => {
  try {
    return decodeXmlPlistText(bytes, ["iso-8859-1"]);
  } catch (cause: unknown) {
    if (!(cause instanceof XmlPlistTextDecodeError)) throw cause;
    if (cause.reason === "unsupported-encoding")
      throw unsupportedMetadata(cause.message, {
        cause,
        undecodedContent: true,
      });
    throw malformedMetadata(
      cause.reason === "encoding-mismatch"
        ? "Selected file's XML encoding declaration disagrees with its bytes."
        : "Selected file is not valid text in its detected encoding.",
      { cause },
    );
  }
};

/** Decode one bounded Maven POM or Gradle module-metadata document without resolution. */
export const parseMavenGradleMetadata = (
  bytes: Uint8Array,
  artifact: MavenGradleMetadata["artifact"],
  limits: MavenGradleReportLimits = mavenGradleReportLimits(),
): MavenGradleMetadata => {
  if (bytes.length !== artifact.bytes)
    throw malformedMetadata(
      "Selected artifact length disagrees with the retained bytes.",
    );
  if (bytes.length === 0) throw malformedMetadata("Selected file is empty.");
  const source = decodeMetadataText(bytes);
  const trimmed = source.trimStart();
  let report: ReturnType<typeof parsePom> | ReturnType<typeof parseGradle>;
  if (trimmed.startsWith("{") || trimmed.startsWith("["))
    report = parseGradle(source, limits);
  else if (opensLikeXml(trimmed) || trimmed.startsWith("<"))
    report = parsePom(source, limits);
  else
    throw unsupportedMetadata(
      "Selected file is not a Maven POM or Gradle module-metadata document.",
    );
  const { limitations, ...metadata } = report;
  const { path, sha256, bytes: examined_bytes } = artifact;
  return {
    artifact: { path, sha256, bytes: examined_bytes },
    ...metadata,
    coverage: { status: "complete", examined_bytes },
    limitations,
  };
};
