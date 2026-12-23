import type { Element, Node } from "@xmldom/xmldom";
import { parseDecodedAndroidManifest } from "../domain/android/decodedAndroidManifest.js";
import {
  APKTOOL_PUBLIC_RESOURCES_PATH,
  apktoolResourceIdSchema,
  type ApktoolResourceId,
  type ApktoolResourceIdTable,
} from "../domain/apktool/apktoolResourceAnalysis.js";
import {
  isUnqualifiedXmlElement,
  iterateXmlChildElements,
  parseXmlDocument,
  type XmlParseFailure,
} from "../domain/xmlDocument.js";
import { ok, err, type Result } from "../domain/result.js";
import { malformedInput } from "../domain/parseFailure.js";
import {
  isMap,
  isScalar,
  parseDocument,
  type Document as YamlDocument,
} from "yaml";

export interface ApktoolMetadata {
  readonly packageName: string | null;
  readonly versionName: string | null;
  readonly versionCode: string | null;
  readonly minSdkVersion: string | null;
  readonly targetSdkVersion: string | null;
}

const metaInfoTag = {
  tag: "tag:yaml.org,2002:brut.androlib.meta.MetaInfo",
  collection: "map" as const,
  resolve: (map: unknown) => map,
};

export const parseApktoolYml = (yml: string): ApktoolMetadata => {
  const source = yml.replace(/^\uFEFF/u, "");
  const header = source.split(/\r\n?|\n/u, 1)[0] ?? "";
  const lineProducer =
    /^version: (?:2\.(9|[1-9]\d)|3\.\d+)\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.exec(
      header,
    );
  if (lineProducer !== null)
    return parseLineMetadata(source, {
      hasResourcesInfo: header.startsWith("version: 3."),
      writesAbsentVersionAsNull:
        lineProducer[1] !== undefined && Number(lineProducer[1]) <= 11,
    });
  const document = parseDocument(yml, {
    schema: "core",
    customTags: [metaInfoTag],
    strict: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0)
    throw new TypeError(
      `apktool.yml is not valid Apktool metadata: ${document.errors[0]?.message ?? "YAML parse error"}`,
    );
  if (!isMap(document.contents))
    throw new TypeError("apktool.yml root must be an Apktool metadata mapping");
  return {
    packageName:
      yamlPackageName(document, "cur_package") ??
      yamlPackageName(document, "orig_package"),
    versionName: yamlScalar(document, ["versionInfo", "versionName"], yml),
    versionCode: yamlScalar(document, ["versionInfo", "versionCode"], yml),
    minSdkVersion: yamlScalar(document, ["sdkInfo", "minSdkVersion"], yml),
    targetSdkVersion: yamlScalar(
      document,
      ["sdkInfo", "targetSdkVersion"],
      yml,
    ),
  };
};

const apktool3Fields = new Map<string, keyof ApktoolMetadata>([
  ["resourcesInfo.packageName", "packageName"],
  ["versionInfo.versionName", "versionName"],
  ["versionInfo.versionCode", "versionCode"],
  ["sdkInfo.minSdkVersion", "minSdkVersion"],
  ["sdkInfo.targetSdkVersion", "targetSdkVersion"],
]);

interface LineDialect {
  readonly hasResourcesInfo: boolean;
  readonly writesAbsentVersionAsNull: boolean;
}

const parseLineMetadata = (
  source: string,
  { hasResourcesInfo, writesAbsentVersionAsNull }: LineDialect,
): ApktoolMetadata => {
  const values = new Map<keyof ApktoolMetadata, string | null>();
  const sections = new Set<string>();
  let section: string | undefined;
  for (const line of source.split(/\r\n?|\n/u)) {
    if (line.trim() === "" || /^[#!]/u.test(line)) continue;
    if (!line.startsWith(" ")) {
      const separator = line.indexOf(":");
      section = separator === -1 ? undefined : line.slice(0, separator);
      if (section === "version") {
        if (sections.has(section))
          throw new TypeError("apktool.yml has a duplicate producer version");
        sections.add(section);
        continue;
      }
      if (
        section !== "versionInfo" &&
        section !== "sdkInfo" &&
        !(hasResourcesInfo && section === "resourcesInfo")
      )
        continue;
      if (line.slice(separator + 1).trim() !== "" || sections.has(section))
        throw new TypeError(`apktool.yml has an invalid ${section} mapping`);
      sections.add(section);
      continue;
    }
    const record = /^  ([^ :]+):(?: (.*))?$/su.exec(line);
    if (record === null) continue;
    const path = `${section ?? ""}.${record[1] ?? ""}`;
    const field = apktool3Fields.get(path);
    if (field === "packageName" && !hasResourcesInfo) continue;
    if (field === undefined) continue;
    if (values.has(field))
      throw new TypeError(`apktool.yml has a duplicate ${path} field`);
    const value = record[2] ?? "";
    if (
      writesAbsentVersionAsNull &&
      section === "versionInfo" &&
      value === "null"
    )
      values.set(field, null);
    else
      values.set(
        field,
        field === "versionCode" ? value : apktool3String(value),
      );
  }
  return {
    packageName: values.get("packageName") || null,
    versionName: values.get("versionName") ?? null,
    versionCode: values.get("versionCode") ?? null,
    minSdkVersion: values.get("minSdkVersion") ?? null,
    targetSdkVersion: values.get("targetSdkVersion") ?? null,
  };
};

const apktool3String = (source: string): string => {
  if (source.startsWith('"')) {
    const document = parseDocument(source, { schema: "core", strict: true });
    if (
      document.errors.length === 0 &&
      isScalar(document.contents) &&
      typeof document.contents.value === "string"
    )
      return document.contents.value;
    throw new TypeError("apktool.yml has an invalid quoted string");
  }
  try {
    const decoded: unknown = JSON.parse(`"${source}"`);
    if (typeof decoded === "string") return decoded;
  } catch (cause) {
    throw new TypeError("apktool.yml has an invalid Apktool 3 string", {
      cause,
    });
  }
  throw new TypeError("apktool.yml has an invalid Apktool 3 string");
};

export const parseManifestPackage = (
  manifest: string,
  packageNameWhenAbsent: string | null = null,
): string | null => {
  const parsed = parseDecodedAndroidManifest(manifest, "allow");
  if (parsed.ok)
    return parsed.value.hasPackageAttribute
      ? parsed.value.packageName
      : packageNameWhenAbsent;
  if (parsed.error.kind === "unexpected-root")
    throw new TypeError("AndroidManifest.xml root must be <manifest>");
  throw new TypeError(
    `AndroidManifest.xml is not well-formed XML: ${parsed.error.message}`,
    { cause: parsed.error },
  );
};

export interface DecodedStringEntry {
  readonly name: string;
  readonly value: string;
}

export const parseDecodedStrings = (
  stringsXml: string,
): Result<
  {
    readonly entries: readonly DecodedStringEntry[];
    readonly unparsedCount: number;
  },
  XmlParseFailure
> => {
  const parsed = parseXmlDocument(stringsXml, {
    doctype: "allow",
    lineEndings: "preserve",
  });
  if (!parsed.ok) return err(parsed.error);
  const root = parsed.value.documentElement;
  if (!isUnqualifiedXmlElement(root) || root.localName !== "resources")
    return err(
      malformedInput(
        "android-string-resources",
        "String resource document root must be <resources>",
        { field: "documentElement" },
      ),
    );

  const entries: DecodedStringEntry[] = [];
  let unparsedCount = 0;
  const offsets = sourceLineOffsets(stringsXml);
  for (const child of iterateXmlChildElements(root, "string", "")) {
    const entry = readEntry(child);
    if (entry === null) unparsedCount += 1;
    else entries.push(entry);
  }
  return ok({ entries, unparsedCount });

  function readEntry(child: Element): DecodedStringEntry | null {
    const name = child.getAttributeNS(null, "name");
    if (name === null || name.length === 0) return null;
    for (let node = child.firstChild; node !== null; node = node.nextSibling) {
      if (node.nodeType !== 3 && node.nodeType !== 8) return null;
    }
    const parts: string[] = [];
    for (let node = child.firstChild; node !== null; node = node.nextSibling) {
      if (node.nodeType !== 3) continue;
      const start = sourceOffset(node, offsets);
      if (start === undefined) return null;
      const end = stringsXml.indexOf("<", start);
      if (end < start) return null;
      parts.push(stringsXml.slice(start, end));
    }
    return { name, value: parts.join("") };
  }
};

export const decodeApktoolResourceIds = ({
  text,
  truncated,
}: {
  readonly text: string | null;
  readonly truncated: boolean;
}): ApktoolResourceIdTable => {
  const absent = (
    status: Exclude<ApktoolResourceIdTable["status"], "present">,
  ): ApktoolResourceIdTable => ({
    source_path: APKTOOL_PUBLIC_RESOURCES_PATH,
    status,
    coverage: "unknown",
    unparsed_count: null,
    entries: [],
  });
  if (truncated) return absent("truncated");
  if (text === null) return absent("missing");

  const decoded = parseXmlDocument(text, {
    doctype: "reject",
    lineEndings: "normalize",
  });
  if (!decoded.ok) return absent("malformed");
  const root = decoded.value.documentElement;
  if (!isUnqualifiedXmlElement(root) || root.localName !== "resources")
    return absent("malformed");

  const entries: ApktoolResourceId[] = [];
  let unparsedCount = 0;
  for (const child of iterateXmlChildElements(root)) {
    if (!isUnqualifiedXmlElement(child) || child.localName !== "public") {
      unparsedCount += 1;
      continue;
    }
    const entry = apktoolResourceIdSchema.safeParse({
      type: child.getAttributeNS(null, "type"),
      name: child.getAttributeNS(null, "name"),
      id: child.getAttributeNS(null, "id"),
    });
    if (entry.success) entries.push(entry.data);
    else unparsedCount += 1;
  }
  return {
    source_path: APKTOOL_PUBLIC_RESOURCES_PATH,
    status: "present",
    coverage: unparsedCount === 0 ? "complete" : "partial",
    unparsed_count: unparsedCount,
    entries,
  };
};

const yamlPackageName = (
  document: YamlDocument,
  key: "cur_package" | "orig_package",
): string | null => {
  const value = document.getIn(["packageInfo", key]);
  return typeof value === "string" && value !== "" ? value : null;
};

const yamlScalar = (
  document: YamlDocument,
  path: readonly string[],
  source: string,
): string | null => {
  const node = document.getIn(path, true);
  if (!isScalar(node) || node.value === null) return null;
  if (typeof node.value === "string") return node.value;
  const range = node.range;
  return range === null || range === undefined
    ? String(node.value)
    : source.slice(range[0], range[1]);
};

const sourceLineOffsets = (source: string): readonly number[] => {
  const offsets = [0];
  for (const match of source.matchAll(/\r\n?|\n/gu)) {
    const index = match.index;
    offsets.push(index + match[0].length);
  }
  return offsets;
};

const sourceOffset = (
  node: Node,
  lineOffsets: readonly number[],
): number | undefined => {
  const line = node.lineNumber;
  const column = node.columnNumber;
  if (line === undefined || column === undefined) return undefined;
  const lineStart = lineOffsets[line - 1];
  return lineStart === undefined ? undefined : lineStart + column - 1;
};
