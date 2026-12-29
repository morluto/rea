import { detachText } from "../kernel/detachText.js";
import { nonBlankString as nonempty } from "../domain/nonBlankString.js";
import { createHash } from "node:crypto";

import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import { jsonByteLength } from "../domain/jsonSerialization.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { Budget } from "../domain/budget.js";
import { parseJsonWithDuplicatePolicy } from "../domain/jsonDuplicateMember.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  unsupportedInput,
} from "../domain/parseFailure.js";
import {
  isOciConfigMediaType,
  isOciIndexMediaType,
  isOciKnownMediaType,
  isOciManifestMediaType,
  ociBlobPath,
  parseOciDigest,
  OCI_IMAGE_LAYOUT_FORMAT,
  type InspectOciImageLayoutInput,
  type OciImageLayout,
  type OciImageLayoutBlob,
  type OciImageLayoutFinding,
  type OciImageLayoutImage,
  type OciImageLayoutIndex,
} from "../domain/oci/imageLayout.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  abortIfNeeded,
  ArtifactReaderFailure,
  artifactFileCompletion,
  digestReadableToCompletion,
  DirectoryArtifactTraversalLimit,
  readArtifactFileChunks,
  streamChunkToBuffer,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
  type DirectoryArtifactEntry,
  type DirectoryArtifactReader,
} from "../resources/index.js";
import type { FileSnapshotPartialObservation } from "../domain/fileSnapshotObservation.js";

export const OCI_IMAGE_LAYOUT_LIMITATIONS = {
  directoryOnly:
    "This workflow reads an OCI image-layout directory without decompressing layers, executing the image, or contacting a registry. Tar image layouts are not inspected.",
  noLayerContents:
    "Layer contents are not listed; decompression is a follow-up.",
  envRedacted:
    "Config Env values are omitted (null) because include_env_values was set to false.",
} as const;

export class OciImageLayoutRefusal extends ParseFailureError {
  constructor(
    failure: ParseFailureError["failure"],
    readonly layoutObservation: FileSnapshotPartialObservation | undefined,
    options?: ErrorOptions,
  ) {
    super(failure, options);
  }
}

const ROOT_INDEX_IDENTITY = "root:index.json";

const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";

const BASE_LIMITATIONS = [
  OCI_IMAGE_LAYOUT_LIMITATIONS.directoryOnly,
  OCI_IMAGE_LAYOUT_LIMITATIONS.noLayerContents,
] as const;

const isStringArray = (value: unknown): value is readonly string[] => {
  if (!Array.isArray(value)) return false;
  for (const item of value) if (typeof item !== "string") return false;
  return true;
};

const stringRecordsOf = (
  value: unknown,
  field: string,
  charge?: (bytes: number) => void,
): {
  records: { name: string; value: string }[];
  defect: string | undefined;
} => {
  const records: { name: string; value: string }[] = [];
  if (value === undefined || value === null)
    return { records, defect: undefined };
  if (!isRecord(value))
    return {
      records,
      defect: `${field} is not a JSON object; it is not modeled`,
    };
  let dropped = 0;
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      dropped += 1;
    } else if (charge !== undefined) {
      chargeArrayItem(charge, records.length, stringRecordBytes(name, entry));
      records.push({ name, value: entry });
    }
  }
  return {
    records,
    defect:
      dropped === 0
        ? undefined
        : `${field} has ${String(dropped)} value${dropped === 1 ? "" : "s"} that ${dropped === 1 ? "is" : "are"} not a string; ${dropped === 1 ? "it is" : "they are"} omitted`,
  };
};

const missingPlatformFields = (platform: Record<string, unknown>) =>
  ["os", "architecture"].filter((name) => {
    const value = platform[name];
    return (
      value === undefined ||
      value === null ||
      (typeof value === "string" && nonempty(value) === null)
    );
  });

const platformOf = (
  value: unknown,
): OciImageLayoutIndex["entries"][number]["platform"] => {
  if (!isRecord(value)) return null;
  return {
    os: nonempty(value.os),
    architecture: nonempty(value.architecture),
    variant: nonempty(value.variant),
    os_version: nonempty(value["os.version"]),
  };
};

const schemaVersionDefect = (value: unknown): string | undefined => {
  if (value === 2) return undefined;
  if (value === undefined) return "lacks schemaVersion";
  if (typeof value === "number")
    return `schemaVersion ${String(value)} is not 2`;
  const kind =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "an array"
        : typeof value === "object"
          ? "an object"
          : `a ${typeof value}`;
  return `schemaVersion is ${kind}, not the number 2`;
};

interface ParsedDescriptor {
  readonly descriptor: OciImageLayoutIndex["entries"][number];
  readonly annotationDefect: string | undefined;
}

const descriptorOf = (
  value: unknown,
  chargeAnnotations?: (bytes: number) => void,
): ParsedDescriptor | undefined => {
  if (!isRecord(value)) return undefined;
  const mediaType = nonempty(value.mediaType) ?? nonempty(value.media_type);
  const digest = nonempty(value.digest);
  if (mediaType === null || digest === null) return undefined;
  const size =
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0
      ? value.size
      : null;
  const { records: annotations, defect: annotationDefect } = stringRecordsOf(
    value.annotations,
    "annotations",
    chargeAnnotations,
  );
  return {
    descriptor: {
      media_type: mediaType,
      digest,
      size,
      ...artifactTypeOf(value),
      platform: platformOf(value.platform),
      annotations,
    },
    annotationDefect,
  };
};

const descriptorSizeDefect = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  const size = value.size;
  if (typeof size === "number" && Number.isSafeInteger(size) && size >= 0)
    return undefined;
  return size === undefined
    ? "lacks a size"
    : `size ${describeJsonValue(size)} is not a non-negative integer`;
};

const describeJsonValue = (value: unknown): string => {
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (value === null) return "null";
  if (typeof value === "string")
    return value.length <= 32
      ? JSON.stringify(value)
      : `(a ${String(value.length)}-character string)`;
  if (Array.isArray(value))
    return `(an array of ${String(value.length)} items)`;
  return "(an object)";
};

const artifactTypeOf = (
  owner: Record<string, unknown>,
): Pick<OciImageLayoutImage, "artifact_type"> => {
  const artifactType = nonempty(owner.artifactType);
  return artifactType === null ? {} : { artifact_type: artifactType };
};

const artifactTypeDefect = (
  owner: Record<string, unknown>,
): string | undefined =>
  owner.artifactType === undefined ||
  owner.artifactType === null ||
  typeof owner.artifactType === "string"
    ? undefined
    : "artifactType is not a string; it is omitted";

type DescriptorRole = "content" | "index-entry";

const descriptorMetadataDefects = (
  value: unknown,
  annotationDefect: string | undefined,
  role: DescriptorRole,
): string[] => {
  if (!isRecord(value)) return [];
  const defects: string[] = [];
  const { platform } = value;
  const isIndexEntry = role === "index-entry";
  const typeDefect = artifactTypeDefect(value);
  if (typeDefect !== undefined) defects.push(typeDefect);
  if (platform !== undefined && (isIndexEntry || platform !== null)) {
    if (!isRecord(platform))
      defects.push("platform is not a JSON object; it is not modeled");
    else {
      const bad = ["os", "architecture", "variant", "os.version"].filter(
        (name) =>
          platform[name] !== undefined &&
          platform[name] !== null &&
          typeof platform[name] !== "string",
      );
      if (bad.length > 0)
        defects.push(
          `platform ${bad.join(", ")} ${bad.length === 1 ? "is" : "are"} not a string; ${bad.length === 1 ? "it is" : "they are"} omitted`,
        );
      if (isIndexEntry) {
        const missing = missingPlatformFields(platform);
        if (missing.length > 0)
          defects.push(`platform lacks nonempty ${missing.join(", ")}`);
      }
    }
  }
  if (annotationDefect !== undefined) defects.push(annotationDefect);
  return defects;
};

const rejectedDescriptorDigest = (value: unknown): string | null =>
  isRecord(value) ? nonempty(value.digest) : null;

const descriptorDefect = (value: unknown): string => {
  if (!isRecord(value)) return "is not a JSON object";
  const digest = rejectedDescriptorDigest(value);
  const missing = [
    ...((nonempty(value.mediaType) ?? nonempty(value.media_type))
      ? []
      : ["a string mediaType"]),
    ...(digest !== null ? [] : ["a string digest"]),
  ];
  return `lacks ${missing.join(" and ")}${digest === null ? "" : ` (digest ${digest})`}`;
};

interface JsonDocument {
  readonly value: unknown;
  readonly sha256: string;
  readonly bytes: number;
}

const jsonLimit = (label: string, maximum: number, required?: number) =>
  decodeLimit(
    OCI_IMAGE_LAYOUT_FORMAT,
    `${label} exceeds the ${String(maximum)}-byte budget.`,
    {
      name: "max_json_bytes",
      maximum,
      ...(required === undefined ? {} : { required }),
    },
  );

class BlobOversize extends Error {
  constructor(
    readonly maximum: number,
    readonly required: number,
  ) {
    super("blob oversize");
  }
}

const describeMemberName = (name: string): string =>
  name.length <= 64
    ? JSON.stringify(name)
    : `(a ${String(name.length)}-character name)`;

interface JsonFileBytes {
  readonly content: Buffer;
  readonly sha256: string;
  readonly bytes: number;
}

const readJsonFile = async <Value>(
  reader: DirectoryArtifactReader,
  entry: DirectoryArtifactEntry,
  maximum: number,
  signal: AbortSignal | undefined,
  label: string,
  finish: (file: JsonFileBytes) => Value,
): Promise<Value> => {
  if (entry.kind !== "file")
    throw malformedInput(
      OCI_IMAGE_LAYOUT_FORMAT,
      `${label} is not a regular file.`,
    );
  if (entry.declaredSize !== null && entry.declaredSize > maximum)
    throw jsonLimit(label, maximum, entry.declaredSize);
  try {
    return await reader.inspectFile(
      entry,
      async (file) => {
        const budget = new Budget(maximum);
        const hash = createHash("sha256");
        const chunks: Buffer[] = [];
        for await (const raw of readArtifactFileChunks(file, { signal })) {
          abortIfNeeded(signal);
          const chunk = streamChunkToBuffer(raw);
          budget.charge(chunk.length, () => jsonLimit(label, maximum));
          hash.update(chunk);
          chunks.push(chunk);
        }
        const content = Buffer.concat(chunks);
        return finish({
          content,
          sha256: hash.digest("hex"),
          bytes: content.length,
        });
      },
      signal,
    );
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError) throw cause;
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "io" &&
      cause.cleanup === undefined &&
      cause.cause instanceof ParseFailureError
    )
      throw cause.cause;
    throw cause;
  }
};

const isJsonFileBytes = (value: unknown): value is JsonFileBytes =>
  isRecord(value) &&
  Buffer.isBuffer(value.content) &&
  typeof value.sha256 === "string" &&
  typeof value.bytes === "number";

const decodeJsonDocument = (
  file: JsonFileBytes,
  label: string,
): JsonDocument => {
  let text: string;
  try {
    text = decodeStrictUtf8(file.content, "strip-signature");
  } catch (cause: unknown) {
    throw malformedInput(
      OCI_IMAGE_LAYOUT_FORMAT,
      `${label} is not valid UTF-8.`,
      { cause },
    );
  }
  const parsed = parseJsonWithDuplicatePolicy(text, "reject");
  if (!parsed.ok) {
    if (parsed.duplicate !== undefined)
      throw malformedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        `${label} repeats object member ${describeMemberName(parsed.duplicate.name)}.`,
      );
    throw malformedInput(
      OCI_IMAGE_LAYOUT_FORMAT,
      `${label} is not valid JSON.`,
      { cause: parsed.cause },
    );
  }
  return { value: parsed.value, sha256: file.sha256, bytes: file.bytes };
};

const readJsonDocument = async (
  reader: DirectoryArtifactReader,
  entry: DirectoryArtifactEntry,
  maximum: number,
  signal: AbortSignal | undefined,
  label: string,
): Promise<JsonDocument> =>
  readJsonFile(reader, entry, maximum, signal, label, (file) =>
    decodeJsonDocument(file, label),
  );

interface ReferencedBlob {
  digest: string;
  mediaType: string | null;
  declaredSize: number | null;
  declaredSizes: number[];
  declaredSizeSet: Set<number>;
}

const hashBlob = async (
  reader: DirectoryArtifactReader,
  entry: DirectoryArtifactEntry,
  input: InspectOciImageLayoutInput,
  signal: AbortSignal | undefined,
  algorithm: "sha256" | "sha512" | undefined,
): Promise<{
  sha256: string;
  sha512: string | null;
  bytes: number;
}> => {
  if (entry.declaredSize !== null && entry.declaredSize > input.max_blob_bytes)
    throw new BlobOversize(input.max_blob_bytes, entry.declaredSize);
  const stream = await reader.open(entry, signal);
  const sha512 = algorithm === "sha512" ? createHash("sha512") : undefined;
  const budget = new Budget(input.max_blob_bytes);
  try {
    const digest = await digestReadableToCompletion(
      stream,
      signal,
      undefined,
      (chunk) => {
        budget.charge(chunk.length, () => {
          throw new BlobOversize(
            input.max_blob_bytes,
            budget.used + chunk.length,
          );
        });
        sha512?.update(chunk);
      },
    );
    return {
      sha256: digest.sha256,
      sha512: sha512 === undefined ? null : sha512.digest("hex"),
      bytes: digest.bytes,
    };
  } finally {
    stream.destroy();
  }
};

type ChargeConfigBytes = (bytes: number) => void;

const chargeArrayItem = (
  charge: ChargeConfigBytes,
  count: number,
  bytes: number,
): void => {
  charge(bytes + (count > 0 ? 1 : 0));
};

const NULL_JSON_BYTES = 4;
const EMPTY_STRING_JSON_BYTES = 2;

const nullableStringBytesDelta = (value: string | null): number =>
  value === null ? 0 : jsonByteLength(value) - NULL_JSON_BYTES;

const EMPTY_STRING_RECORD_BYTES = jsonByteLength({ name: "", value: null });
const stringRecordBytes = (name: string, value: string | null): number =>
  EMPTY_STRING_RECORD_BYTES +
  (jsonByteLength(name) - EMPTY_STRING_JSON_BYTES) +
  nullableStringBytesDelta(value);

const envBindings = (
  value: unknown,
  includeValues: boolean,
  defects: string[],
  charge: ChargeConfigBytes,
): OciImageLayoutImage["env"] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    defects.push("config.Env is not an array; it is not modeled");
    return [];
  }
  const bindings: OciImageLayoutImage["env"] = [];
  let invalid = 0;
  let first = -1;
  for (const [position, item] of value.entries()) {
    const separator = typeof item === "string" ? item.indexOf("=") : -1;
    const name =
      typeof item !== "string"
        ? ""
        : separator === -1
          ? item
          : item.slice(0, separator);
    if (typeof item !== "string" || name.length === 0) {
      invalid += 1;
      if (first === -1) first = position;
      continue;
    }
    const envValue =
      includeValues && separator !== -1 ? item.slice(separator + 1) : null;
    chargeArrayItem(charge, bindings.length, stringRecordBytes(name, envValue));
    bindings.push({
      name: envValue === null && separator !== -1 ? detachText(name) : name,
      value: envValue,
    });
  }
  if (invalid > 0)
    defects.push(
      `config.Env has ${String(invalid)} member${invalid === 1 ? "" : "s"} that ${invalid === 1 ? "is" : "are"} not a named string, first at [${String(first)}]; ${invalid === 1 ? "it is" : "they are"} omitted`,
    );
  return bindings;
};

const CONFIG_FIELD_ALIASES = [
  ["User", "user"],
  ["Env", "env"],
  ["Entrypoint", "entrypoint"],
  ["Cmd", "cmd"],
  ["WorkingDir", "workingDir"],
  ["ExposedPorts", "exposedPorts"],
  ["Volumes", "volumes"],
  ["Labels", "labels"],
  ["StopSignal", "stopSignal"],
] as const;

const HISTORY_FIELD_ALIASES = [
  ["created_by", "createdBy"],
  ["empty_layer", "emptyLayer"],
] as const;

const jsonValuesEqual = (left: unknown, right: unknown): boolean => {
  const pending: Array<[unknown, unknown]> = [[left, right]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [first, second] = next;
    if (first === second) continue;
    if (Array.isArray(first) && Array.isArray(second)) {
      if (first.length !== second.length) return false;
      for (let index = 0; index < first.length; index += 1)
        pending.push([first[index], second[index]]);
      continue;
    }
    if (
      first !== null &&
      second !== null &&
      typeof first === "object" &&
      typeof second === "object" &&
      !Array.isArray(first) &&
      !Array.isArray(second)
    ) {
      const leftKeys = Object.keys(first);
      const rightKeys = Object.keys(second);
      if (leftKeys.length !== rightKeys.length) return false;
      for (const key of leftKeys) {
        if (!Object.hasOwn(second, key)) return false;
        pending.push([
          (first as Record<string, unknown>)[key],
          (second as Record<string, unknown>)[key],
        ]);
      }
      continue;
    }
    return false;
  }
  return true;
};

const aliasesConflict = (
  owner: Record<string, unknown>,
  canonical: string,
  alternate: string,
): boolean =>
  Object.hasOwn(owner, canonical) &&
  Object.hasOwn(owner, alternate) &&
  !jsonValuesEqual(owner[canonical], owner[alternate]);

const HISTORY_FIELDS = [
  ["created", "string"],
  ["created_by", "string"],
  ["createdBy", "string"],
  ["author", "string"],
  ["empty_layer", "boolean"],
  ["emptyLayer", "boolean"],
  ["comment", "string"],
] as const;

const historyRecordOf = (
  item: Record<string, unknown>,
): OciImageLayoutImage["history"][number] => ({
  created: nonempty(item.created),
  ...(typeof item.author === "string" ? { author: item.author } : {}),
  created_by:
    typeof item.created_by === "string"
      ? item.created_by
      : typeof item.createdBy === "string"
        ? item.createdBy
        : null,
  empty_layer:
    typeof item.empty_layer === "boolean"
      ? item.empty_layer
      : typeof item.emptyLayer === "boolean"
        ? item.emptyLayer
        : null,
  comment: typeof item.comment === "string" ? item.comment : null,
});

const EMPTY_HISTORY_RECORD_BYTES = jsonByteLength(historyRecordOf({}));
const HISTORY_AUTHOR_PREFIX_BYTES = Buffer.byteLength(',"author":');
const historyRecordBytes = (
  record: OciImageLayoutImage["history"][number],
): number =>
  EMPTY_HISTORY_RECORD_BYTES +
  nullableStringBytesDelta(record.created) +
  nullableStringBytesDelta(record.created_by) +
  (record.author === undefined
    ? 0
    : HISTORY_AUTHOR_PREFIX_BYTES + jsonByteLength(record.author)) +
  (record.empty_layer === false ? 1 : 0) +
  nullableStringBytesDelta(record.comment);

const historyOf = (
  value: unknown,
  defects: string[],
  charge: ChargeConfigBytes,
): OciImageLayoutImage["history"] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    defects.push("history is not an array; it is not modeled");
    return [];
  }
  const history: OciImageLayoutImage["history"] = [];
  let invalid = 0;
  let first = -1;
  const fieldDefects = new Map<
    (typeof HISTORY_FIELDS)[number][0],
    { count: number; first: number }
  >();
  const aliasDefects = new Map<
    (typeof HISTORY_FIELD_ALIASES)[number][0],
    { count: number; first: number }
  >();
  for (const [position, item] of value.entries()) {
    if (!isRecord(item)) {
      invalid += 1;
      if (first === -1) first = position;
      continue;
    }
    const record = historyRecordOf(item);
    chargeArrayItem(charge, history.length, historyRecordBytes(record));
    for (const [canonical, alternate] of HISTORY_FIELD_ALIASES)
      if (aliasesConflict(item, canonical, alternate)) {
        const current = aliasDefects.get(canonical);
        if (current === undefined)
          aliasDefects.set(canonical, { count: 1, first: position });
        else current.count += 1;
      }
    for (const [name, expected] of HISTORY_FIELDS) {
      const member = item[name];
      if (
        member !== undefined &&
        member !== null &&
        typeof member !== expected
      ) {
        const current = fieldDefects.get(name);
        if (current === undefined)
          fieldDefects.set(name, { count: 1, first: position });
        else current.count += 1;
      }
    }
    history.push(record);
  }
  if (invalid > 0)
    defects.push(
      `history has ${String(invalid)} member${invalid === 1 ? "" : "s"} that ${invalid === 1 ? "is" : "are"} not a JSON object, first at [${String(first)}]; ${invalid === 1 ? "it is" : "they are"} omitted`,
    );
  for (const [canonical, alternate] of HISTORY_FIELD_ALIASES) {
    const defect = aliasDefects.get(canonical);
    if (defect === undefined) continue;
    defects.push(
      `history has ${String(defect.count)} member${defect.count === 1 ? "" : "s"} declaring conflicting ${canonical} and ${alternate} values, first at [${String(defect.first)}]; the parsed value is ambiguous`,
    );
  }
  for (const [name, expected] of HISTORY_FIELDS) {
    const defect = fieldDefects.get(name);
    if (defect === undefined) continue;
    defects.push(
      `history has ${String(defect.count)} member${defect.count === 1 ? "" : "s"} whose ${name} is not a ${expected}, first at [${String(defect.first)}]; ${defect.count === 1 ? "it is" : "they are"} not modeled`,
    );
  }
  return history;
};

type ConfigFacts = Pick<OciImageLayoutImage, keyof typeof EMPTY_CONFIG_FACTS>;

const EMPTY_CONFIG_FACTS = {
  architecture: null,
  os: null,
  variant: null,
  created: null,
  author: null,
  user: null,
  env: [],
  entrypoint: null,
  cmd: null,
  working_dir: null,
  exposed_ports: [],
  volumes: [],
  labels: [],
  stop_signal: null,
  rootfs_diff_ids: [],
  history: [],
} satisfies Partial<OciImageLayoutImage>;

const CONFIG_FACTS_BASE_BYTES =
  jsonByteLength(EMPTY_CONFIG_FACTS) -
  Object.values(EMPTY_CONFIG_FACTS).filter((value) => value === null).length *
    NULL_JSON_BYTES;

const configKeys = (
  value: unknown,
  label: string,
  defects: string[],
  charge: ChargeConfigBytes,
): string[] => {
  if (value === undefined || value === null) return [];
  if (!isRecord(value)) {
    defects.push(`${label} is not a JSON object; it is not modeled`);
    return [];
  }
  const named: string[] = [];
  let hasEmpty = false;
  let invalidValues = 0;
  let firstInvalidKey: string | undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "") {
      hasEmpty = true;
      continue;
    }
    if (!isRecord(entry)) {
      invalidValues += 1;
      if (firstInvalidKey === undefined) firstInvalidKey = key;
    }
    chargeArrayItem(charge, named.length, jsonByteLength(key));
    named.push(key);
  }
  if (hasEmpty) defects.push(`${label} has an empty key; it is omitted`);
  if (invalidValues > 0 && firstInvalidKey !== undefined)
    defects.push(
      `${label} has ${String(invalidValues)} member${invalidValues === 1 ? "" : "s"} whose value is not a JSON object, first at ${describeMemberName(firstInvalidKey)}; ${invalidValues === 1 ? "it is" : "they are"} kept as declared`,
    );
  return named;
};

const diffIdsOf = (
  rootfs: Record<string, unknown>,
  defects: string[],
  charge: ChargeConfigBytes,
) => {
  const value = rootfs.diff_ids;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    defects.push("rootfs.diff_ids is not an array; it is not modeled");
    return [];
  }
  const diffIds: string[] = [];
  let invalid = 0;
  let first = -1;
  for (const [position, item] of value.entries()) {
    if (typeof item === "string" && item !== "") {
      chargeArrayItem(charge, diffIds.length, jsonByteLength(item));
      diffIds.push(item);
      continue;
    }
    invalid += 1;
    if (first === -1) first = position;
  }
  if (invalid > 0)
    defects.push(
      `rootfs.diff_ids has ${String(invalid)} member${invalid === 1 ? "" : "s"} that ${invalid === 1 ? "is" : "are"} not a nonempty string, first at [${String(first)}]; ${invalid === 1 ? "it is" : "they are"} omitted`,
    );
  return diffIds;
};

const configSubobject = (
  value: unknown,
  defect: string,
  defects: string[],
): Record<string, unknown> => {
  if (value === undefined) return {};
  if (isRecord(value)) return value;
  defects.push(defect);
  return {};
};

const stringField = (
  value: unknown,
  label: string,
  defects: string[],
  charge: ChargeConfigBytes,
): string | null => {
  if (value === undefined || value === null) {
    charge(NULL_JSON_BYTES);
    return null;
  }
  if (typeof value !== "string") {
    defects.push(`${label} is not a string; it is not modeled`);
    charge(NULL_JSON_BYTES);
    return null;
  }
  const result = nonempty(value);
  charge(jsonByteLength(result));
  return result;
};

const stringArrayField = (
  value: unknown,
  label: string,
  defects: string[],
  charge: ChargeConfigBytes,
): string[] | null => {
  if (value === undefined || value === null) {
    charge(NULL_JSON_BYTES);
    return null;
  }
  if (!isStringArray(value)) {
    defects.push(`${label} is not an array of strings; it is not modeled`);
    charge(NULL_JSON_BYTES);
    return null;
  }
  charge(2);
  const items: string[] = [];
  for (const item of value) {
    chargeArrayItem(charge, items.length, jsonByteLength(item));
    items.push(item);
  }
  return items;
};

const labelsField = (
  value: unknown,
  defects: string[],
  charge: ChargeConfigBytes,
): { name: string; value: string }[] => {
  const { records: labels, defect } = stringRecordsOf(
    value,
    "config.Labels",
    charge,
  );
  if (defect !== undefined) defects.push(defect);
  return labels;
};

const parseConfig = (
  value: unknown,
  includeEnvValues: boolean,
  allowance: number,
  overflow: () => ParseFailureError<"limit">,
): { facts: ConfigFacts; defects: string[] } => {
  if (!isRecord(value)) return { facts: EMPTY_CONFIG_FACTS, defects: [] };
  const budget = new Budget(Math.max(0, allowance));
  const charge: ChargeConfigBytes = (bytes) => {
    budget.charge(bytes, overflow);
  };
  charge(CONFIG_FACTS_BASE_BYTES);
  const defects: string[] = [];
  const missing = missingPlatformFields(value);
  if (missing.length > 0) defects.push(`lacks nonempty ${missing.join(", ")}`);
  const config = configSubobject(
    value.config ?? undefined,
    "config is not a JSON object; its runtime facts are not modeled",
    defects,
  );
  const rootfs = configSubobject(
    value.rootfs,
    "rootfs is not a JSON object; its diff IDs are not modeled",
    defects,
  );
  const rootfsType = rootfs.type;
  const rootfsLayers =
    rootfsType === undefined || rootfsType === null || rootfsType === "layers";
  if (!rootfsLayers)
    defects.push(
      `rootfs.type ${describeJsonValue(rootfsType)} is not "layers"; its diff IDs are not modeled`,
    );
  for (const [canonical, alternate] of CONFIG_FIELD_ALIASES)
    if (aliasesConflict(config, canonical, alternate))
      defects.push(
        `config.${canonical} and config.${alternate} declare different values; the parsed value is ambiguous`,
      );
  const configField = <Field>(
    key: string,
    alternate: string,
    read: (
      value: unknown,
      label: string,
      defects: string[],
      charge: ChargeConfigBytes,
    ) => Field,
  ): Field =>
    read(config[key] ?? config[alternate], `config.${key}`, defects, charge);
  return {
    facts: {
      architecture: stringField(
        value.architecture,
        "architecture",
        defects,
        charge,
      ),
      os: stringField(value.os, "os", defects, charge),
      variant: stringField(value.variant, "variant", defects, charge),
      created: stringField(value.created, "created", defects, charge),
      author: stringField(value.author, "author", defects, charge),
      user: configField("User", "user", stringField),
      env: envBindings(
        config.Env ?? config.env,
        includeEnvValues,
        defects,
        charge,
      ),
      entrypoint: configField("Entrypoint", "entrypoint", stringArrayField),
      cmd: configField("Cmd", "cmd", stringArrayField),
      working_dir: configField("WorkingDir", "workingDir", stringField),
      exposed_ports: configField("ExposedPorts", "exposedPorts", configKeys),
      volumes: configField("Volumes", "volumes", configKeys),
      labels: labelsField(config.Labels ?? config.labels, defects, charge),
      stop_signal: configField("StopSignal", "stopSignal", stringField),
      rootfs_diff_ids: diffIdsOf(rootfsLayers ? rootfs : {}, defects, charge),
      history: historyOf(value.history, defects, charge),
    },
    defects,
  };
};

const OCI_DIGEST_GRAMMAR =
  /^([a-z0-9]+(?:[+._-][a-z0-9]+)*):([a-zA-Z0-9=_-]+)$/u;

const blobLayoutPath = (
  digest: string,
  parsed: ReturnType<typeof parseOciDigest>,
): string | undefined => {
  if (parsed !== undefined) return ociBlobPath(parsed);
  const match = OCI_DIGEST_GRAMMAR.exec(digest);
  return match === null ? undefined : `blobs/${match[1]!}/${match[2]!}`;
};

type BlobLookup =
  | { readonly state: "listed"; readonly entry: DirectoryArtifactEntry }
  | { readonly state: "omitted"; readonly omission: ArtifactTraversalOmission }
  | { readonly state: "unexamined"; readonly via: string }
  | { readonly state: "missing" };

const isPresentFile = (lookup: BlobLookup): boolean =>
  lookup.state === "listed" && lookup.entry.kind === "file";

const blobRecord = (
  digest: string,
  path: string,
  mediaType: string | null,
  declaredSize: number | null,
  referenced: boolean | null,
  kind: OciImageLayoutBlob["kind"],
  extras: Partial<OciImageLayoutBlob> = {},
): OciImageLayoutBlob => ({
  digest,
  path,
  media_type: mediaType,
  declared_size: declaredSize,
  observed_size: extras.observed_size ?? null,
  present: extras.present ?? kind === "file",
  hashed: extras.hashed ?? false,
  sha256: extras.sha256 ?? null,
  sha512: extras.sha512 ?? null,
  referenced,
  kind,
});

const refuse = (
  failure: ParseFailureError["failure"],
  layoutObservation: FileSnapshotPartialObservation | undefined,
  cause?: unknown,
): never => {
  throw new OciImageLayoutRefusal(
    failure,
    layoutObservation,
    cause === undefined ? undefined : { cause },
  );
};

export const parseOciImageLayout = async (
  reader: DirectoryArtifactReader,
  input: InspectOciImageLayoutInput,
  signal?: AbortSignal,
): Promise<OciImageLayout> => {
  const observed: { layout?: FileSnapshotPartialObservation } = {};
  try {
    return await inventoryOciImageLayout(reader, input, observed, signal);
  } catch (cause: unknown) {
    if (
      cause instanceof ParseFailureError &&
      !(cause instanceof OciImageLayoutRefusal) &&
      observed.layout !== undefined
    )
      refuse(cause.failure, observed.layout, cause);
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.partialObservation === undefined &&
      observed.layout !== undefined
    )
      cause.partialObservation = observed.layout;
    throw cause;
  }
};

const inventoryOciImageLayout = async (
  reader: DirectoryArtifactReader,
  input: InspectOciImageLayoutInput,
  observed: { layout?: FileSnapshotPartialObservation },
  signal?: AbortSignal,
): Promise<OciImageLayout> => {
  const findings: OciImageLayoutFinding[] = [];
  const recordFinding = (
    kind: OciImageLayoutFinding["kind"],
    message: string,
    digest: string | null = null,
    path: string | null = null,
  ): void => {
    findings.push({ kind, digest, path, message });
  };
  const limitations: string[] = [...BASE_LIMITATIONS];
  if (!input.include_env_values)
    limitations.push(OCI_IMAGE_LAYOUT_LIMITATIONS.envRedacted);

  const entries: DirectoryArtifactEntry[] = [];
  const traversal: { current: ArtifactReaderTraversal } = {
    current: {
      status: "unknown",
      limitations: ["Directory traversal did not report its coverage."],
    },
  };
  const omitted: ArtifactTraversalOmission[] = [];
  let admittedEntries = 0;
  try {
    for await (const entry of reader.entries(signal, {
      maximumEntries: input.max_entries,
      descendInto: (path) => path === "blobs" || path.startsWith("blobs/"),
      admitExaminedEntry: () => {
        admittedEntries += 1;
      },
      onCoverage: (coverage) => {
        traversal.current = coverage;
      },
      onOmission: (omission) => {
        if (omission.kind !== "directory-descendants") omitted.push(omission);
      },
    }))
      entries.push(entry);
  } catch (cause: unknown) {
    if (cause instanceof DirectoryArtifactTraversalLimit)
      throw decodeLimit(
        OCI_IMAGE_LAYOUT_FORMAT,
        `OCI image layout exceeds the ${String(input.max_entries)}-entry budget.`,
        { name: "max_entries", maximum: input.max_entries },
        { cause },
      );
    throw cause;
  }
  if (omitted.length > 0)
    traversal.current = {
      ...traversal.current,
      status: "unknown",
      limitations: [
        ...traversal.current.limitations,
        `Directory traversal omitted ${String(omitted.length)} entr${omitted.length === 1 ? "y" : "ies"} that are not regular files, directories, or symlinks; they are absent from the blob inventory. First omitted: ${omitted[0]?.path ?? "unknown"} (${omitted[0]?.kind ?? "unknown"}).`,
      ],
    };
  for (const limitation of traversal.current.limitations)
    if (!limitations.includes(limitation)) limitations.push(limitation);

  const byPath = new Map<string, DirectoryArtifactEntry>();
  for (const entry of entries) byPath.set(entry.path, entry);
  const omittedByPath = new Map<string, ArtifactTraversalOmission>();
  for (const omission of omitted) omittedByPath.set(omission.path, omission);
  const lookupBlob = (path: string): BlobLookup => {
    const entry = byPath.get(path);
    if (entry !== undefined) return { state: "listed", entry };
    const omission = omittedByPath.get(path);
    if (omission !== undefined) return { state: "omitted", omission };
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const ancestor = parts.slice(0, depth).join("/");
      if (byPath.get(ancestor)?.kind === "symlink")
        return { state: "unexamined", via: ancestor };
    }
    return { state: "missing" };
  };
  const unexaminedMessage = (digest: string, via: string): string =>
    `Blob ${digest} is under symlinked directory ${via}, which was not followed.`;

  const layoutEntry = byPath.get("oci-layout");
  if (layoutEntry === undefined)
    throw malformedInput(
      OCI_IMAGE_LAYOUT_FORMAT,
      "Selected directory has no oci-layout file.",
    );
  if (layoutEntry.kind === "symlink")
    throw malformedInput(
      OCI_IMAGE_LAYOUT_FORMAT,
      "oci-layout is a symlink and was not followed.",
    );
  let layoutFile: JsonFileBytes;
  try {
    layoutFile = await readJsonFile(
      reader,
      layoutEntry,
      input.max_json_bytes,
      signal,
      "oci-layout",
      (file) => file,
    );
  } catch (cause: unknown) {
    const completed = artifactFileCompletion(cause)?.value;
    if (isJsonFileBytes(completed))
      observed.layout = {
        kind: "file-snapshot-hash",
        path: "oci-layout",
        sha256: completed.sha256,
        bytes: completed.bytes,
      };
    throw cause;
  }
  const layoutObservation: FileSnapshotPartialObservation = {
    kind: "file-snapshot-hash",
    path: "oci-layout",
    sha256: layoutFile.sha256,
    bytes: layoutFile.bytes,
  };
  observed.layout = layoutObservation;
  const layoutDocument = decodeJsonDocument(layoutFile, "oci-layout");
  const layoutVersion = isRecord(layoutDocument.value)
    ? nonempty(layoutDocument.value.imageLayoutVersion)
    : null;
  if (layoutVersion === null)
    throw new OciImageLayoutRefusal(
      malformedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        "oci-layout is missing imageLayoutVersion.",
      ).failure,
      layoutObservation,
    );
  if (layoutVersion !== "1.0.0")
    throw new OciImageLayoutRefusal(
      unsupportedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        `oci-layout imageLayoutVersion ${describeJsonValue(layoutVersion)} is unsupported. Expected "1.0.0".`,
        { field: "imageLayoutVersion" },
      ).failure,
      layoutObservation,
    );
  let jsonBytesRead = layoutDocument.bytes;

  const indexEntry = byPath.get("index.json");
  if (indexEntry === undefined || indexEntry.kind === "symlink") {
    throw new OciImageLayoutRefusal(
      malformedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        indexEntry === undefined
          ? "Selected directory has no index.json file."
          : "index.json is a symlink and was not followed.",
      ).failure,
      layoutObservation,
    );
  }
  let indexDocument: JsonDocument;
  try {
    indexDocument = await readJsonDocument(
      reader,
      indexEntry,
      input.max_json_bytes,
      signal,
      "index.json",
    );
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError)
      refuse(cause.failure, layoutObservation, cause);
    throw cause;
  }
  jsonBytesRead += indexDocument.bytes;
  if (!isRecord(indexDocument.value)) {
    throw new OciImageLayoutRefusal(
      malformedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        "index.json root is not a JSON object.",
      ).failure,
      layoutObservation,
    );
  }
  if (!Array.isArray(indexDocument.value.manifests)) {
    throw new OciImageLayoutRefusal(
      malformedInput(
        OCI_IMAGE_LAYOUT_FORMAT,
        "index.json manifests is not an array.",
      ).failure,
      layoutObservation,
    );
  }
  const indexRoot = indexDocument.value;

  const referenced = new Map<string, ReferencedBlob>();
  const remember = (
    digest: string,
    mediaType: string | null,
    declaredSize: number | null,
  ): void => {
    const existing = referenced.get(digest);
    if (existing === undefined) {
      referenced.set(digest, {
        digest,
        mediaType,
        declaredSize,
        declaredSizes: declaredSize === null ? [] : [declaredSize],
        declaredSizeSet: new Set(declaredSize === null ? [] : [declaredSize]),
      });
      return;
    }
    if (existing.mediaType === null && mediaType !== null)
      existing.mediaType = mediaType;
    if (declaredSize === null || existing.declaredSizeSet.has(declaredSize))
      return;
    existing.declaredSize ??= declaredSize;
    existing.declaredSizes.push(declaredSize);
    existing.declaredSizeSet.add(declaredSize);
  };

  const reportDescriptorDefects = (
    where: string,
    value: unknown,
    ownerDigest: string,
    annotationDefect: string | undefined,
    role: DescriptorRole = "content",
  ): void => {
    const defect = descriptorSizeDefect(value);
    if (defect !== undefined)
      recordFinding(
        "malformed_blob_json",
        `${where} ${defect}; its declared size is not checked.`,
        ownerDigest,
      );
    for (const metadataDefect of descriptorMetadataDefects(
      value,
      annotationDefect,
      role,
    ))
      recordFinding(
        "malformed_blob_json",
        `${where} ${metadataDefect}.`,
        ownerDigest,
      );
  };

  const indexes: OciImageLayoutIndex[] = [];
  const images: OciImageLayoutImage[] = [];
  const traversalKey = (digest: string): string => {
    const parsed = parseOciDigest(digest);
    return parsed === undefined
      ? `raw:${digest}`
      : `blob:${ociBlobPath(parsed)}`;
  };
  const visited = new Set<string>();
  let descriptorsDecoded = 0;
  const chargeDescriptor = (): void => {
    descriptorsDecoded += 1;
    if (descriptorsDecoded > input.max_descriptors)
      throw decodeLimit(
        OCI_IMAGE_LAYOUT_FORMAT,
        `OCI image layout exceeds the ${String(input.max_descriptors)}-descriptor budget.`,
        { name: "max_descriptors", maximum: input.max_descriptors },
      );
  };

  const configs = new Map<
    string,
    { facts: ConfigFacts; bytes: number } | undefined
  >();
  let configBytesExpanded = 0;
  const configBytesLimit = () =>
    decodeLimit(
      OCI_IMAGE_LAYOUT_FORMAT,
      `OCI image layout config facts exceed the ${String(input.max_config_bytes)}-byte budget.`,
      { name: "max_config_bytes", maximum: input.max_config_bytes },
    );
  const chargeConfigBytes = (bytes: number): void => {
    configBytesExpanded += bytes;
    if (configBytesExpanded > input.max_config_bytes) throw configBytesLimit();
  };

  let descriptorBytesRetained = 0;
  const spendDescriptorBytes = (bytes: number): void => {
    descriptorBytesRetained += bytes;
    if (descriptorBytesRetained > input.max_descriptor_bytes)
      throw decodeLimit(
        OCI_IMAGE_LAYOUT_FORMAT,
        `OCI image layout retained descriptor text exceeds the ${String(input.max_descriptor_bytes)}-byte budget.`,
        {
          name: "max_descriptor_bytes",
          maximum: input.max_descriptor_bytes,
        },
      );
  };
  const chargeDescriptorBytes = (
    descriptor: OciImageLayoutIndex["entries"][number],
  ): void => {
    let bytes =
      Buffer.byteLength(descriptor.digest) +
      Buffer.byteLength(descriptor.media_type) +
      Buffer.byteLength(descriptor.artifact_type ?? "");
    for (const text of Object.values(descriptor.platform ?? {}))
      if (text !== null) bytes += Buffer.byteLength(text);
    spendDescriptorBytes(bytes);
  };
  const chargeAcceptedDescriptorText = (descriptor: {
    digest: string;
    media_type: string;
  }): void => {
    spendDescriptorBytes(
      Buffer.byteLength(descriptor.digest) +
        Buffer.byteLength(descriptor.media_type),
    );
  };
  const chargeRejectedDescriptorText = (value: unknown): void => {
    const digest = rejectedDescriptorDigest(value);
    if (digest !== null) spendDescriptorBytes(Buffer.byteLength(digest));
  };

  let referencedJsonSkipped = false;
  let referenceGraphTruncated = false;
  const readReferencedJson = async (
    digest: string,
    label: string,
  ): Promise<JsonDocument | undefined> => {
    const document = await readReferencedJsonDocument(digest, label);
    if (document === undefined) referencedJsonSkipped = true;
    return document;
  };
  const readReferencedJsonDocument = async (
    digest: string,
    label: string,
  ): Promise<JsonDocument | undefined> => {
    const parsed = parseOciDigest(digest);
    if (parsed === undefined) {
      recordFinding(
        "unsupported_digest_algorithm",
        `Digest ${digest} uses an unsupported algorithm.`,
        digest,
      );
      return undefined;
    }
    const path = ociBlobPath(parsed);
    const lookup = lookupBlob(path);
    if (lookup.state === "unexamined") {
      recordFinding(
        "symlink_blob",
        unexaminedMessage(digest, lookup.via),
        digest,
        path,
      );
      return undefined;
    }
    if (lookup.state === "omitted") {
      recordFinding(
        "missing_blob",
        `Referenced blob ${digest} is not a regular file.`,
        digest,
        path,
      );
      return undefined;
    }
    if (lookup.state === "missing") {
      recordFinding(
        "missing_blob",
        `Referenced blob ${digest} is missing.`,
        digest,
        path,
      );
      return undefined;
    }
    const entry = lookup.entry;
    if (entry.kind === "symlink") {
      recordFinding(
        "symlink_blob",
        `Referenced blob ${digest} is a symlink and was not followed.`,
        digest,
        path,
      );
      return undefined;
    }
    if (entry.kind !== "file") {
      recordFinding(
        "missing_blob",
        `Referenced blob ${digest} is not a regular file.`,
        digest,
        path,
      );
      return undefined;
    }
    try {
      return await readJsonFile(
        reader,
        entry,
        input.max_json_bytes,
        signal,
        label,
        (file) => {
          jsonBytesRead += file.bytes;
          return decodeJsonDocument(file, label);
        },
      );
    } catch (cause: unknown) {
      if (!(cause instanceof ParseFailureError) || cause.kind === "limit")
        throw cause;
      recordFinding("malformed_blob_json", cause.failure.detail, digest, path);
      return undefined;
    }
  };

  const queuedIndexes = new Set<string>();
  const indexQueue: { digest: string; mediaType: string; depth: number }[] = [];
  const enqueueIndex = (
    digest: string,
    mediaType: string,
    depth: number,
  ): void => {
    if (queuedIndexes.has(traversalKey(digest))) {
      admitAgain("Index", traversalKey(digest), digest, mediaType);
      return;
    }
    if (depth > input.max_index_depth) {
      referenceGraphTruncated = true;
      recordFinding(
        "nested_index_depth_exceeded",
        `Nested index ${digest} exceeds max_index_depth ${String(input.max_index_depth)}.`,
        digest,
      );
      return;
    }
    queuedIndexes.add(traversalKey(digest));
    indexQueue.push({ digest, mediaType, depth });
  };

  const rememberSubject = async (
    owner: string,
    ownerDigest: string,
    value: unknown,
    ownerDepth: number,
  ): Promise<Pick<OciImageLayoutImage, "subject">> => {
    if (value === undefined) return {};
    chargeDescriptor();
    const parsedSubject = descriptorOf(value);
    if (parsedSubject === undefined) {
      referenceGraphTruncated = true;
      chargeRejectedDescriptorText(value);
      recordFinding(
        "malformed_blob_json",
        `${owner} ${ownerDigest} subject ${descriptorDefect(value)}; the subject is not modeled.`,
        ownerDigest,
      );
      return {};
    }
    const { descriptor, annotationDefect } = parsedSubject;
    chargeAcceptedDescriptorText(descriptor);
    reportDescriptorDefects(
      `${owner} ${ownerDigest} subject`,
      value,
      ownerDigest,
      annotationDefect,
    );
    const parsed = parseOciDigest(descriptor.digest);
    const path = blobLayoutPath(descriptor.digest, parsed);
    if (path === undefined) {
      referenceGraphTruncated = true;
      recordFinding(
        "malformed_blob_json",
        `${owner} ${ownerDigest} subject digest ${JSON.stringify(descriptor.digest)} is not a valid OCI digest; the subject is not modeled.`,
        ownerDigest,
      );
      return {};
    }
    const lookup = lookupBlob(path);
    const declared = {
      subject: {
        media_type: descriptor.media_type,
        digest: descriptor.digest,
        size: descriptor.size,
        present: lookup.state === "unexamined" ? null : isPresentFile(lookup),
      },
    };
    if (lookup.state === "unexamined") {
      referenceGraphTruncated = true;
      return declared;
    }
    if (lookup.state === "missing") return declared;
    remember(descriptor.digest, descriptor.media_type, descriptor.size);
    if (!isOciKnownMediaType(descriptor.media_type)) {
      referenceGraphTruncated = true;
      recordFinding(
        "unknown_media_type",
        `${owner} ${ownerDigest} subject media type ${JSON.stringify(descriptor.media_type)} is unknown.`,
        descriptor.digest,
      );
      return declared;
    }
    if (parsed === undefined) {
      if (
        isOciIndexMediaType(descriptor.media_type) ||
        isOciManifestMediaType(descriptor.media_type)
      )
        referenceGraphTruncated = true;
      return declared;
    }
    if (isOciIndexMediaType(descriptor.media_type))
      enqueueIndex(descriptor.digest, descriptor.media_type, ownerDepth + 1);
    else if (isOciManifestMediaType(descriptor.media_type))
      await walkManifest(descriptor.digest, descriptor.media_type, ownerDepth);
    return declared;
  };

  const readArtifactType = (
    owner: string,
    ownerDigest: string,
    document: Record<string, unknown>,
  ): Pick<OciImageLayoutImage, "artifact_type"> => {
    const defect = artifactTypeDefect(document);
    if (defect !== undefined)
      recordFinding(
        "malformed_blob_json",
        `${owner} ${ownerDigest} ${defect}.`,
        ownerDigest,
      );
    const declared = artifactTypeOf(document);
    spendDescriptorBytes(Buffer.byteLength(declared.artifact_type ?? ""));
    return declared;
  };

  const checkDeclaredMediaType = (
    owner: string,
    digest: string,
    admitted: string,
    document: Record<string, unknown>,
  ): void => {
    const declared: unknown = document.mediaType;
    if (declared === undefined) return;
    if (typeof declared !== "string") {
      recordFinding(
        "malformed_blob_json",
        `${owner} ${digest} mediaType is not a string; the descriptor media type ${JSON.stringify(admitted)} is kept.`,
        digest,
      );
      return;
    }
    if (declared === admitted) return;
    const sameKind =
      (isOciIndexMediaType(declared) && isOciIndexMediaType(admitted)) ||
      (isOciManifestMediaType(declared) && isOciManifestMediaType(admitted));
    if (!sameKind) referenceGraphTruncated = true;
    if (!isOciKnownMediaType(declared)) {
      spendDescriptorBytes(Buffer.byteLength(JSON.stringify(declared)));
      recordFinding(
        "unknown_media_type",
        `${owner} ${digest} declares unknown media type ${JSON.stringify(declared)}; it was referenced as ${JSON.stringify(admitted)}.`,
        digest,
      );
      return;
    }
    recordFinding(
      "malformed_blob_json",
      `${owner} ${digest} declares media type ${JSON.stringify(declared)}, which conflicts with its descriptor media type ${JSON.stringify(admitted)}.`,
      digest,
    );
  };

  const declarations = new Map<
    string,
    {
      readonly declared: string | null | undefined;
      readonly checked: Set<string>;
    }
  >();
  const pendingAdmissions = new Map<string, Set<string>>();
  const admitAgain = (
    owner: string,
    identity: string,
    digest: string,
    admitted: string,
  ): void => {
    const known = declarations.get(identity);
    if (known === undefined) {
      const pending = pendingAdmissions.get(identity) ?? new Set<string>();
      pending.add(admitted);
      pendingAdmissions.set(identity, pending);
      return;
    }
    if (known.checked.has(admitted)) return;
    known.checked.add(admitted);
    checkDeclaredMediaType(owner, digest, admitted, {
      mediaType: known.declared,
    });
  };
  const checkFirstDeclaration = ({
    owner,
    identity,
    digest,
    admitted,
    document,
  }: {
    readonly owner: string;
    readonly identity: string;
    readonly digest: string;
    readonly admitted: string;
    readonly document: Record<string, unknown>;
  }): void => {
    checkDeclaredMediaType(owner, digest, admitted, document);
    const declared: unknown = document.mediaType;
    declarations.set(identity, {
      declared:
        declared === undefined || typeof declared === "string"
          ? declared
          : null,
      checked: new Set([admitted]),
    });
    const pending = pendingAdmissions.get(identity);
    pendingAdmissions.delete(identity);
    for (const mediaType of pending ?? [])
      admitAgain(owner, identity, digest, mediaType);
  };

  const walkIndex = async (
    digest: string,
    mediaType: string,
    document: JsonDocument,
    depth: number,
    identity: string = traversalKey(digest),
  ): Promise<void> => {
    if (visited.has(identity)) return;
    visited.add(identity);
    chargeDescriptor();
    if (depth > input.max_index_depth) {
      referenceGraphTruncated = true;
      recordFinding(
        "nested_index_depth_exceeded",
        `Nested index ${digest} exceeds max_index_depth ${String(input.max_index_depth)}.`,
        digest,
      );
      return;
    }
    if (!isRecord(document.value)) {
      referenceGraphTruncated = true;
      recordFinding(
        "malformed_blob_json",
        `Index ${digest} root is not a JSON object.`,
        digest,
      );
      return;
    }
    const admitted =
      identity !== ROOT_INDEX_IDENTITY || isOciIndexMediaType(mediaType)
        ? mediaType
        : OCI_INDEX_MEDIA_TYPE;
    checkFirstDeclaration({
      owner: "Index",
      identity,
      digest,
      admitted,
      document: document.value,
    });
    const artifactType = readArtifactType("Index", digest, document.value);
    const subject = await rememberSubject(
      "Index",
      digest,
      document.value.subject,
      depth,
    );
    const schemaVersion =
      typeof document.value.schemaVersion === "number" &&
      Number.isSafeInteger(document.value.schemaVersion)
        ? document.value.schemaVersion
        : null;
    const indexVersionDefect = schemaVersionDefect(
      document.value.schemaVersion,
    );
    if (indexVersionDefect !== undefined)
      recordFinding(
        "malformed_blob_json",
        `Index ${digest} ${indexVersionDefect}; its entries are read as a version 2 index.`,
        digest,
      );
    let manifests: unknown[] = [];
    if (Array.isArray(document.value.manifests))
      manifests = document.value.manifests;
    else {
      referenceGraphTruncated = true;
      recordFinding(
        "malformed_blob_json",
        `Index ${digest} manifests is not an array; its entries are not modeled.`,
        digest,
      );
    }
    const indexEntries: OciImageLayoutIndex["entries"] = [];
    for (const [position, item] of manifests.entries()) {
      chargeDescriptor();
      const parsedEntry = descriptorOf(item, spendDescriptorBytes);
      if (parsedEntry === undefined) {
        referenceGraphTruncated = true;
        chargeRejectedDescriptorText(item);
        recordFinding(
          "malformed_blob_json",
          `Index ${digest} manifests[${String(position)}] ${descriptorDefect(item)}; the entry is not modeled.`,
          digest,
        );
        continue;
      }
      const { descriptor, annotationDefect } = parsedEntry;
      chargeDescriptorBytes(descriptor);
      indexEntries.push(descriptor);
      reportDescriptorDefects(
        `Index ${digest} manifests[${String(position)}]`,
        item,
        digest,
        annotationDefect,
        "index-entry",
      );
      remember(descriptor.digest, descriptor.media_type, descriptor.size);
      if (!isOciKnownMediaType(descriptor.media_type)) {
        referenceGraphTruncated = true;
        recordFinding(
          "unknown_media_type",
          `Descriptor media type ${JSON.stringify(descriptor.media_type)} is unknown.`,
          descriptor.digest,
        );
      }
      if (parseOciDigest(descriptor.digest) === undefined)
        recordFinding(
          "unsupported_digest_algorithm",
          `Digest ${descriptor.digest} uses an unsupported algorithm.`,
          descriptor.digest,
        );
    }
    indexes.push({
      digest,
      media_type: mediaType,
      schema_version: schemaVersion,
      ...artifactType,
      ...subject,
      depth,
      entries: indexEntries,
    });
    for (const descriptor of indexEntries) {
      if (isOciIndexMediaType(descriptor.media_type))
        enqueueIndex(descriptor.digest, descriptor.media_type, depth + 1);
      else if (isOciManifestMediaType(descriptor.media_type))
        await walkManifest(descriptor.digest, descriptor.media_type, depth);
    }
  };

  const manifestQueue: { digest: string; mediaType: string; depth: number }[] =
    [];
  let drainingManifests = false;

  const walkOneManifest = async (
    digest: string,
    mediaType: string,
    depth: number,
  ): Promise<void> => {
    const identity = `manifest:${traversalKey(digest)}`;
    if (visited.has(identity)) {
      admitAgain("Manifest", identity, digest, mediaType);
      return;
    }
    visited.add(identity);
    chargeDescriptor();
    const document = await readReferencedJson(digest, `manifest ${digest}`);
    if (document === undefined) {
      referenceGraphTruncated = true;
      return;
    }
    if (!isRecord(document.value)) {
      referenceGraphTruncated = true;
      recordFinding(
        "malformed_blob_json",
        `Manifest ${digest} root is not a JSON object.`,
        digest,
      );
      return;
    }
    checkFirstDeclaration({
      owner: "Manifest",
      identity,
      digest,
      admitted: mediaType,
      document: document.value,
    });
    const artifactType = readArtifactType("Manifest", digest, document.value);
    const subject = await rememberSubject(
      "Manifest",
      digest,
      document.value.subject,
      depth,
    );
    const manifestVersionDefect = schemaVersionDefect(
      document.value.schemaVersion,
    );
    if (manifestVersionDefect !== undefined)
      recordFinding(
        "malformed_blob_json",
        `Manifest ${digest} ${manifestVersionDefect}; its config and layers are read as a version 2 manifest.`,
        digest,
      );
    const parsedConfigDescriptor = descriptorOf(document.value.config);
    const configDescriptor = parsedConfigDescriptor?.descriptor;
    if (configDescriptor === undefined) {
      referenceGraphTruncated = true;
      chargeRejectedDescriptorText(document.value.config);
      recordFinding(
        "malformed_blob_json",
        document.value.config === undefined
          ? `Manifest ${digest} lacks a config descriptor; the config is not modeled.`
          : `Manifest ${digest} config ${descriptorDefect(document.value.config)}; the config is not modeled.`,
        digest,
      );
    }
    const layers: OciImageLayoutImage["layers"] = [];
    let layerItems: unknown[] = [];
    if (Array.isArray(document.value.layers))
      layerItems = document.value.layers;
    else {
      referenceGraphTruncated = true;
      recordFinding(
        "malformed_blob_json",
        `Manifest ${digest} layers is not an array; its layers are not modeled.`,
        digest,
      );
    }
    for (const [position, item] of layerItems.entries()) {
      chargeDescriptor();
      const parsedLayer = descriptorOf(item);
      if (parsedLayer === undefined) {
        referenceGraphTruncated = true;
        chargeRejectedDescriptorText(item);
        recordFinding(
          "malformed_blob_json",
          `Manifest ${digest} layers[${String(position)}] ${descriptorDefect(item)}; the layer is not modeled.`,
          digest,
        );
        continue;
      }
      const { descriptor, annotationDefect } = parsedLayer;
      chargeAcceptedDescriptorText(descriptor);
      reportDescriptorDefects(
        `Manifest ${digest} layers[${String(position)}]`,
        item,
        digest,
        annotationDefect,
      );
      remember(descriptor.digest, descriptor.media_type, descriptor.size);
      if (!isOciKnownMediaType(descriptor.media_type))
        recordFinding(
          "unknown_media_type",
          `Layer media type ${JSON.stringify(descriptor.media_type)} is unknown.`,
          descriptor.digest,
        );
      const parsed = parseOciDigest(descriptor.digest);
      const path = blobLayoutPath(descriptor.digest, parsed);
      const lookup = path === undefined ? undefined : lookupBlob(path);
      layers.push({
        media_type: descriptor.media_type,
        digest: descriptor.digest,
        size: descriptor.size,
        present: lookup !== undefined && isPresentFile(lookup),
      });
    }
    let configFacts: ConfigFacts = EMPTY_CONFIG_FACTS;
    if (parsedConfigDescriptor !== undefined) {
      const configDescriptor = parsedConfigDescriptor.descriptor;
      chargeAcceptedDescriptorText(configDescriptor);
      reportDescriptorDefects(
        `Manifest ${digest} config`,
        document.value.config,
        digest,
        parsedConfigDescriptor.annotationDefect,
      );
      remember(
        configDescriptor.digest,
        configDescriptor.media_type,
        configDescriptor.size,
      );
      if (
        configDescriptor.media_type !== null &&
        !isOciConfigMediaType(configDescriptor.media_type) &&
        !isOciKnownMediaType(configDescriptor.media_type)
      )
        recordFinding(
          "unknown_media_type",
          `Config media type ${JSON.stringify(configDescriptor.media_type)} is unknown.`,
          configDescriptor.digest,
        );
      const decodeConfig =
        configDescriptor.media_type !== null &&
        isOciConfigMediaType(configDescriptor.media_type);
      const configKey = traversalKey(configDescriptor.digest);
      let config = decodeConfig ? configs.get(configKey) : undefined;
      if (decodeConfig && !configs.has(configKey)) {
        const configDocument = await readReferencedJson(
          configDescriptor.digest,
          `config ${configDescriptor.digest}`,
        );
        if (configDocument !== undefined && !isRecord(configDocument.value))
          recordFinding(
            "malformed_blob_json",
            `Config ${configDescriptor.digest} root is not a JSON object; its facts are not modeled.`,
            configDescriptor.digest,
          );
        if (configDocument === undefined) config = undefined;
        else {
          const parsedConfig = parseConfig(
            configDocument.value,
            input.include_env_values,
            input.max_config_bytes - configBytesExpanded,
            configBytesLimit,
          );
          for (const defect of parsedConfig.defects)
            recordFinding(
              "malformed_blob_json",
              `Config ${configDescriptor.digest} ${defect}.`,
              configDescriptor.digest,
            );
          config = {
            facts: parsedConfig.facts,
            bytes: jsonByteLength(parsedConfig.facts),
          };
        }
        configs.set(configKey, config);
      }
      if (config !== undefined) {
        chargeConfigBytes(config.bytes);
        configFacts = config.facts;
      }
    }
    images.push({
      digest,
      media_type: mediaType,
      ...artifactType,
      ...subject,
      config_digest: configDescriptor?.digest ?? null,
      ...configFacts,
      layers,
    });
  };

  const walkManifest = async (
    digest: string,
    mediaType: string,
    depth: number,
  ): Promise<void> => {
    manifestQueue.push({ digest, mediaType, depth });
    if (drainingManifests) return;
    drainingManifests = true;
    try {
      for (let cursor = 0; cursor < manifestQueue.length; cursor += 1) {
        const next = manifestQueue[cursor];
        if (next === undefined) break;
        await walkOneManifest(next.digest, next.mediaType, next.depth);
      }
    } finally {
      manifestQueue.length = 0;
      drainingManifests = false;
    }
  };

  const topMediaType =
    nonempty(indexRoot.mediaType) ??
    nonempty(indexRoot.media_type) ??
    OCI_INDEX_MEDIA_TYPE;
  const rootDigest = `sha256:${indexDocument.sha256}`;
  await walkIndex(
    rootDigest,
    topMediaType,
    indexDocument,
    0,
    ROOT_INDEX_IDENTITY,
  );
  for (let cursor = 0; cursor < indexQueue.length; cursor += 1) {
    const next = indexQueue[cursor];
    if (next === undefined) break;
    const nested = await readReferencedJson(
      next.digest,
      `index ${next.digest}`,
    );
    if (nested === undefined) referenceGraphTruncated = true;
    else await walkIndex(next.digest, next.mediaType, nested, next.depth);
  }

  const blobs: OciImageLayoutBlob[] = [];
  let blobsHashed = 0;
  const referencedPaths = new Set<string>();
  const findingKey = (kind: OciImageLayoutFinding["kind"], digest: string) =>
    `${kind}\u0000${digest}`;
  const emittedFindings = new Set(
    findings.flatMap((finding) =>
      finding.digest === null ? [] : [findingKey(finding.kind, finding.digest)],
    ),
  );
  const recordFindingOnce = (
    kind: OciImageLayoutFinding["kind"],
    message: string,
    digest: string,
    path: string | null = null,
  ): void => {
    const key = findingKey(kind, digest);
    if (emittedFindings.has(key)) return;
    emittedFindings.add(key);
    recordFinding(kind, message, digest, path);
  };

  const checkDeclaredSizes = (
    digest: string,
    path: string,
    entry: DirectoryArtifactEntry,
    declaredSizes: readonly number[],
  ): void => {
    if (entry.declaredSize === null) return;
    for (const declared of declaredSizes)
      if (declared !== entry.declaredSize)
        recordFinding(
          "size_mismatch",
          `Blob ${digest} declared size ${String(declared)} disagrees with file size ${String(entry.declaredSize)}.`,
          digest,
          path,
        );
  };

  const hashedByPath = new Map<
    string,
    Awaited<ReturnType<typeof hashBlob>> | BlobOversize
  >();
  for (const [digest, reference] of referenced) {
    const parsed = parseOciDigest(digest);
    if (parsed === undefined)
      recordFindingOnce(
        "unsupported_digest_algorithm",
        `Digest ${digest} uses an unsupported algorithm.`,
        digest,
      );
    const path = blobLayoutPath(digest, parsed);
    const rowIdentity = [
      digest,
      path ?? digest,
      reference.mediaType,
      reference.declaredSize,
      true,
    ] as const;
    if (path === undefined) {
      blobs.push(blobRecord(...rowIdentity, "missing"));
      continue;
    }
    referencedPaths.add(path);
    const lookup = lookupBlob(path);
    if (lookup.state === "unexamined") {
      recordFindingOnce(
        "symlink_blob",
        unexaminedMessage(digest, lookup.via),
        digest,
        path,
      );
      blobs.push(blobRecord(...rowIdentity, "symlink"));
      continue;
    }
    if (lookup.state === "omitted") {
      recordFindingOnce(
        "missing_blob",
        `Referenced blob ${digest} is not a regular file.`,
        digest,
        path,
      );
      blobs.push(blobRecord(...rowIdentity, "other"));
      continue;
    }
    if (lookup.state === "missing") {
      recordFindingOnce(
        "missing_blob",
        `Referenced blob ${digest} is missing.`,
        digest,
        path,
      );
      blobs.push(blobRecord(...rowIdentity, "missing"));
      continue;
    }
    const entry = lookup.entry;
    if (entry.kind === "symlink") {
      recordFindingOnce(
        "symlink_blob",
        `Blob ${digest} is a symlink and was not followed.`,
        digest,
        path,
      );
      blobs.push(blobRecord(...rowIdentity, "symlink"));
      continue;
    }
    if (entry.kind !== "file") {
      recordFindingOnce(
        "missing_blob",
        `Referenced blob ${digest} is not a regular file.`,
        digest,
        path,
      );
      blobs.push(blobRecord(...rowIdentity, "other"));
      continue;
    }
    checkDeclaredSizes(digest, path, entry, reference.declaredSizes);
    if (parsed === undefined) {
      blobs.push(
        blobRecord(...rowIdentity, "file", {
          observed_size: entry.declaredSize,
        }),
      );
      continue;
    }
    try {
      let hashed = hashedByPath.get(path);
      if (hashed === undefined) {
        try {
          hashed = await hashBlob(
            reader,
            entry,
            input,
            signal,
            parsed.algorithm,
          );
          blobsHashed += 1;
        } catch (cause: unknown) {
          if (!(cause instanceof BlobOversize)) throw cause;
          hashed = cause;
        }
        hashedByPath.set(path, hashed);
      }
      if (hashed instanceof BlobOversize) throw hashed;
      const expected =
        parsed.algorithm === "sha512" ? hashed.sha512 : hashed.sha256;
      if (expected !== parsed.hex)
        recordFinding(
          "digest_mismatch",
          `Blob ${digest} content does not match its digest.`,
          digest,
          path,
        );
      for (const declared of reference.declaredSizes)
        if (hashed.bytes !== declared)
          recordFinding(
            "size_mismatch",
            `Blob ${digest} hashed ${String(hashed.bytes)} bytes; descriptor size is ${String(declared)}.`,
            digest,
            path,
          );
      blobs.push(
        blobRecord(...rowIdentity, "file", {
          hashed: true,
          sha256: hashed.sha256,
          sha512: hashed.sha512,
          observed_size: hashed.bytes,
        }),
      );
    } catch (cause: unknown) {
      if (cause instanceof BlobOversize) {
        recordFinding(
          "blob_oversize",
          `Blob ${digest} exceeds the ${String(cause.maximum)}-byte hash budget.`,
          digest,
          path,
        );
        blobs.push(
          blobRecord(...rowIdentity, "file", {
            observed_size: entry.declaredSize,
          }),
        );
        continue;
      }
      throw cause;
    }
  }

  if (referenceGraphTruncated)
    limitations.push(
      "The reference graph was not fully examined, so blobs it did not reach are listed with an unknown referenced status instead of being reported as unreferenced.",
    );
  for (const entry of entries) {
    if (entry.kind !== "symlink") continue;
    if (
      entry.path !== "blobs" &&
      !(entry.path.startsWith("blobs/") && entry.path.split("/").length === 2)
    )
      continue;
    recordFinding(
      "symlink_blob",
      `Blob directory ${entry.path} is a symlink and was not followed; blobs under it are not inventoried.`,
      null,
      entry.path,
    );
  }
  for (const entry of entries) {
    if (!entry.path.startsWith("blobs/") || entry.path === "blobs") continue;
    const parts = entry.path.split("/");
    if (parts.length !== 3) continue;
    const digest = `${parts[1]}:${parts[2]}`;
    if (referenced.has(digest) || referencedPaths.has(entry.path)) continue;
    if (entry.kind === "directory") continue;
    if (!referenceGraphTruncated)
      recordFinding(
        "unreferenced_blob",
        `Blob ${entry.path} is not referenced by the index, manifests, or configs.`,
        digest,
        entry.path,
      );
    blobs.push(
      blobRecord(
        digest,
        entry.path,
        null,
        entry.declaredSize,
        referenceGraphTruncated ? null : false,
        entry.kind === "symlink"
          ? "symlink"
          : entry.kind === "file"
            ? "file"
            : "other",
        {
          present: entry.kind === "file",
          observed_size: entry.declaredSize,
        },
      ),
    );
  }

  const snapshot = digestCanonicalValue(
    {
      layout_version: layoutVersion,
      oci_layout_digest: layoutDocument.sha256,
      index_digest: indexDocument.sha256,
    },
    "OCI image layout snapshot",
  );
  const findingsStatus =
    referencedJsonSkipped ||
    referenceGraphTruncated ||
    findings.some(
      (finding) =>
        finding.kind === "missing_blob" ||
        finding.kind === "symlink_blob" ||
        finding.kind === "unsupported_digest_algorithm" ||
        finding.kind === "nested_index_depth_exceeded" ||
        finding.kind === "blob_oversize" ||
        finding.kind === "malformed_blob_json",
    )
      ? ("partial" as const)
      : ("complete" as const);
  const traversalStatus = traversal.current.status;
  const coverageStatus =
    traversalStatus === "complete" ? findingsStatus : traversalStatus;

  return {
    artifact: {
      path: input.path,
      format: "directory",
      snapshot_sha256: snapshot,
      layout_version: layoutVersion,
      oci_layout_digest: layoutDocument.sha256,
      index_digest: indexDocument.sha256,
    },
    indexes,
    images,
    blobs,
    findings,
    coverage: {
      status: coverageStatus,
      entries_examined:
        traversal.current.examinedEntries ??
        Math.max(admittedEntries, entries.length),
      blobs_hashed: blobsHashed,
      json_bytes_read: jsonBytesRead,
    },
    limitations,
  };
};
