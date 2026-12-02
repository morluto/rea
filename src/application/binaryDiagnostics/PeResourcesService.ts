import { insideArtifact } from "./artifactRange.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PeResourcesPort } from "../../ports/binaryDiagnostics/PeResourcesPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectPeResourcesInputSchema,
  peResourcesSchema,
  type PeResources,
  type PeResourceIdentity,
} from "../../domain/native/peResources.js";
import { observedPeEvidence } from "./observedPeEvidence.js";
import type { Result } from "../../domain/result.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import {
  DELPHI_FORM_BYTE_CHARGES,
  MAX_DELPHI_FORM_DEPTH,
  MAX_DELPHI_FORM_OBJECTS,
  MAX_DELPHI_FORM_PROPERTIES,
  MAX_DELPHI_FORM_RETAINED_BYTES,
  MAX_DELPHI_FORM_TEXT_BYTES,
  MAX_DELPHI_FORM_VALUES,
  delphiFormBinaryCharge,
  delphiFormTextCharge,
} from "../../domain/native/delphiForm.js";

const OPERATION = "inspect_pe_resources";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class PeResourcesService {
  constructor(readonly provider: PeResourcesPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectPeResourcesInputSchema,
        outputSchema: peResourcesSchema,
        provider: this.provider,
        invalidOutputMessage:
          "PE resource provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        prevalidateReport: formTreeWithinDepth,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          validReport(report, parameters.max_entries),
        buildEvidence: (value, identity, parameters) =>
          observedPeEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}

type FormTreeFrame =
  | {
      readonly kind: "object" | "property" | "value" | "collection-item";
      readonly value: unknown;
      readonly depth: number;
      readonly valueType?: string;
    }
  | { readonly kind: "leave"; readonly value: object };

const arrayItems = (node: object, key: string): readonly unknown[] => {
  const items = (node as Record<string, unknown>)[key];
  return Array.isArray(items) ? items : [];
};

const zeroLength = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  (value as Record<string, unknown>).bytes === 0;

/** The decoder's only over-budget node is a zero-length unknown sentinel. */
const stoppedUnknownValue = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  (value as Record<string, unknown>).kind === "unknown" &&
  zeroLength((value as Record<string, unknown>).location) &&
  (value as Record<string, unknown>).bytes_hex === "";

const exactObjectSentinel = (node: object): boolean => {
  const object = node as Record<string, unknown>;
  const unknown = object.unknown as Record<string, unknown> | undefined;
  return (
    zeroLength(object.location) &&
    arrayItems(node, "children").length === 0 &&
    arrayItems(node, "properties").length === 0 &&
    Array.isArray(object.flags) &&
    object.flags.length === 0 &&
    object.child_position === null &&
    object.class_name === null &&
    object.component_name === null &&
    typeof unknown === "object" &&
    unknown !== null &&
    zeroLength(unknown.location) &&
    unknown.bytes_hex === "" &&
    unknown.truncated === false
  );
};

/** A depth- or budget-overflow node is the decoder's explicit stop. */
const terminalStoppedNode = (
  frame: Extract<FormTreeFrame, { depth: number }>,
  node: object,
): boolean => {
  if (frame.kind === "object") return exactObjectSentinel(node);
  if (frame.kind === "property")
    return stoppedUnknownValue((node as Record<string, unknown>).value);
  if (frame.kind === "value") return stoppedUnknownValue(node);
  return false;
};

type FormCounters = {
  properties: number;
  values: number;
  text: number;
  bytes: number;
};

/** `spendText` charges the same projected size to text and bytes. */
const chargeText = (counters: FormCounters, bytes: number): void => {
  const charge = delphiFormTextCharge(bytes);
  counters.text += charge;
  counters.bytes += charge;
};

/** A short-string projection retains one length byte plus its body. */
const addText = (counters: FormCounters, item: unknown): void => {
  if (typeof item !== "object" || item === null) return;
  const record = item as Record<string, unknown>;
  if (typeof record.text !== "string" || typeof record.bytes_hex !== "string")
    return;
  chargeText(counters, record.bytes_hex.length / 2);
};

const addPositionBytes = (counters: FormCounters, item: unknown): void => {
  if (typeof item !== "object" || item === null) return;
  counters.bytes += DELPHI_FORM_BYTE_CHARGES.position;
};

/**
 * Zod follows the lazy form schema before the producer invariants run, so a
 * cyclic or over-deep provider tree would exhaust the call stack instead of
 * returning an output error. Walk the decoder's recursive edges first with an
 * explicit stack and the same depth and budget limits the native decoder
 * applies.
 */
const formTreeWithinDepth = (report: unknown): boolean => {
  if (typeof report !== "object" || report === null) return true;
  const forms = (report as Record<string, unknown>).delphi_forms;
  if (!Array.isArray(forms)) return true;
  for (const form of forms) {
    if (typeof form !== "object" || form === null) continue;
    const ancestors = new WeakSet<object>();
    const stack: FormTreeFrame[] = [
      {
        kind: "object",
        value: (form as Record<string, unknown>).root,
        depth: 0,
      },
    ];
    let objects = 0;
    // Object frames pushed but not popped yet. The initial frame is the root.
    let queuedObjects = 1;
    let sentinels = 0;
    let valueSentinels = 0;
    const counters: FormCounters = {
      properties: 0,
      values: 0,
      text: 0,
      bytes: 0,
    };
    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (frame.kind === "leave") {
        ancestors.delete(frame.value);
        continue;
      }
      if (frame.kind === "object") queuedObjects -= 1;
      const node = frame.value;
      if (typeof node !== "object" || node === null) continue;
      if (frame.kind === "object") {
        objects += 1;
        if (terminalStoppedNode(frame, node)) sentinels += 1;
      }
      if (frame.depth > MAX_DELPHI_FORM_DEPTH) {
        // The decoder refuses to enter the next level but its caller retains a
        // zero-length stop node there. Allow that terminal sentinel, without
        // following it, and reject anything deeper.
        if (
          frame.depth > MAX_DELPHI_FORM_DEPTH + 1 ||
          !terminalStoppedNode(frame, node)
        )
          return false;
        continue;
      }
      if (ancestors.has(node)) return false;
      ancestors.add(node);
      stack.push({ kind: "leave", value: node });
      if (frame.kind === "object") {
        const properties = arrayItems(node, "properties").length;
        counters.properties += properties;
        counters.bytes +=
          DELPHI_FORM_BYTE_CHARGES.object +
          properties * DELPHI_FORM_BYTE_CHARGES.property;
        addText(counters, (node as Record<string, unknown>).class_name);
        addText(counters, (node as Record<string, unknown>).component_name);
        addPositionBytes(
          counters,
          (node as Record<string, unknown>).child_position,
        );
        if (
          counters.properties > MAX_DELPHI_FORM_PROPERTIES ||
          counters.bytes > MAX_DELPHI_FORM_RETAINED_BYTES ||
          counters.text > MAX_DELPHI_FORM_TEXT_BYTES
        )
          return false;
        const children = arrayItems(node, "children");
        // Count every scheduled child before pushing: a malformed provider
        // could otherwise stack millions of frames before the object limit is
        // checked when they are popped.
        if (
          objects + queuedObjects + children.length >
          MAX_DELPHI_FORM_OBJECTS + 1
        )
          return false;
        // Nested components recurse one level deeper; property values share
        // the object's depth, exactly as readObject passes it to readValue.
        for (const child of children)
          stack.push({ kind: "object", value: child, depth: frame.depth + 1 });
        for (const property of arrayItems(node, "properties"))
          stack.push({ kind: "property", value: property, depth: frame.depth });
        continue;
      }
      if (frame.kind === "property") {
        const property = node as Record<string, unknown>;
        addText(counters, property.name);
        stack.push({
          kind: "value",
          value: property.value,
          depth: frame.depth,
          ...(typeof property.value_type === "string"
            ? { valueType: property.value_type }
            : {}),
        });
        continue;
      }
      if (frame.kind === "collection-item") {
        const item = node as Record<string, unknown>;
        const properties = arrayItems(node, "properties").length;
        counters.properties += properties;
        counters.bytes +=
          DELPHI_FORM_BYTE_CHARGES.item +
          properties * DELPHI_FORM_BYTE_CHARGES.property;
        addPositionBytes(counters, item.position);
        if (
          counters.properties > MAX_DELPHI_FORM_PROPERTIES ||
          counters.bytes > MAX_DELPHI_FORM_RETAINED_BYTES ||
          counters.text > MAX_DELPHI_FORM_TEXT_BYTES
        )
          return false;
        // A collection item's property values are read one level below the
        // collection value.
        for (const property of arrayItems(node, "properties"))
          stack.push({
            kind: "property",
            value: property,
            depth: frame.depth + 1,
          });
        continue;
      }
      const value = node as Record<string, unknown>;
      counters.values += 1;
      if (stoppedUnknownValue(node)) valueSentinels += 1;
      else counters.bytes += DELPHI_FORM_BYTE_CHARGES.value;
      const location = value.location as Record<string, unknown> | undefined;
      const locationBytes =
        typeof location?.bytes === "number" ? location.bytes : 0;
      if (value.kind === "string") {
        // spendText uses the available body bytes, one prefix byte for
        // vaString and four for the sized string types.
        const bodyPrefix = frame.valueType === "vaString" ? 1 : 4;
        const available = Math.max(0, locationBytes - bodyPrefix);
        const declared =
          typeof value.declared_bytes === "number" &&
          Number.isFinite(value.declared_bytes)
            ? value.declared_bytes
            : available;
        // The short-string reader charges its declared length before taking
        // any body bytes, so a retained body only fits under the same charge.
        // The zero-body budget stop retains just the length byte and keeps
        // its reduced charge.
        chargeText(
          counters,
          frame.valueType === "vaString" && available > 0
            ? declared
            : available,
        );
      } else if (value.kind === "identifier") {
        addText(counters, value);
      } else if (value.kind === "binary") {
        const charge = delphiFormBinaryCharge(Math.max(0, locationBytes - 4));
        counters.text += charge;
        counters.bytes += charge;
      } else if (value.kind === "set") {
        const names = arrayItems(value, "names");
        // The closing zero-length name is read through the same value charge.
        counters.values += names.length + (value.terminated === true ? 1 : 0);
        // Reject before walking: a malformed provider can supply an unbounded
        // name array even though the decoder could never retain it.
        if (counters.values > MAX_DELPHI_FORM_VALUES + 1) return false;
        for (const name of names) addText(counters, name);
        if (value.terminated === true) chargeText(counters, 0);
      } else if (value.kind === "collection")
        counters.values += arrayItems(value, "items").length;
      if (
        counters.values > MAX_DELPHI_FORM_VALUES + 1 ||
        counters.bytes > MAX_DELPHI_FORM_RETAINED_BYTES ||
        counters.text > MAX_DELPHI_FORM_TEXT_BYTES
      )
        return false;
      if (value.kind === "list") {
        const entries = arrayItems(value, "items");
        if (counters.values + entries.length > MAX_DELPHI_FORM_VALUES + 1)
          return false;
        counters.bytes += entries.length * DELPHI_FORM_BYTE_CHARGES.listEntry;
        if (counters.bytes > MAX_DELPHI_FORM_RETAINED_BYTES) return false;
        for (const entry of entries) {
          if (typeof entry !== "object" || entry === null) continue;
          const record = entry as Record<string, unknown>;
          stack.push({
            kind: "value",
            value: record.value,
            depth: frame.depth + 1,
            ...(typeof record.value_type === "string"
              ? { valueType: record.value_type }
              : {}),
          });
        }
      }
      if (value.kind === "collection") {
        const items = arrayItems(value, "items");
        // The item values were already added to the counter above.
        if (counters.values > MAX_DELPHI_FORM_VALUES + 1) return false;
        for (const item of items)
          stack.push({
            kind: "collection-item",
            value: item,
            depth: frame.depth,
          });
      }
    }
    // A budget-exhausted read retains one terminal sentinel after the last
    // retained object; anything beyond that cannot come from the decoder.
    if (
      objects > MAX_DELPHI_FORM_OBJECTS &&
      !(objects === MAX_DELPHI_FORM_OBJECTS + 1 && sentinels === 1)
    )
      return false;
    // A value-budget stop retains one zero-length unknown without spending the
    // budget, so that terminal sentinel may follow exactly MAX_VALUES values.
    if (
      counters.values > MAX_DELPHI_FORM_VALUES &&
      !(counters.values === MAX_DELPHI_FORM_VALUES + 1 && valueSentinels === 1)
    )
      return false;
    if (
      counters.properties > MAX_DELPHI_FORM_PROPERTIES ||
      counters.text > MAX_DELPHI_FORM_TEXT_BYTES ||
      counters.bytes > MAX_DELPHI_FORM_RETAINED_BYTES
    )
      return false;
  }
  return true;
};

/** Check cross-field invariants before provider output becomes public Evidence. */
const validReport = (report: PeResources, maxEntries: number): boolean => {
  const inside = insideArtifact(report.artifact.bytes);
  const identityInside = (identity: PeResourceIdentity): boolean =>
    identity.kind === "id" || inside(identity.location);
  if (
    report.coverage.resources !== report.resources.length ||
    report.coverage.examined_entries > maxEntries ||
    report.coverage.examined_entries !==
      report.directories.reduce(
        (sum, item) => sum + item.named_entries + item.id_entries,
        0,
      )
  )
    return false;
  if (
    report.directory === null &&
    (report.directories.length > 0 || report.resources.length > 0)
  )
    return false;
  if (
    report.directory !== null &&
    (!inside(report.directory.location) ||
      !inside(report.directory.data_directory_location))
  )
    return false;
  if (
    !report.directories.every(
      (item) =>
        inside(item.location) &&
        item.path.length === item.entry_locations.length &&
        item.entry_locations.every(inside) &&
        item.path.every(identityInside),
    )
  )
    return false;
  if (
    !report.resources.every(
      (item, index) =>
        item.index === index &&
        inside(item.data_entry_location) &&
        inside(item.payload.location) &&
        item.entry_locations.every(inside) &&
        [item.type, item.name, item.language].every(identityInside),
    )
  )
    return false;
  // The parser visits each resource once, so one payload cannot produce two
  // decoded forms.
  return (
    new Set(report.delphi_forms.map((form) => form.resource_index)).size ===
      report.delphi_forms.length &&
    report.icon_groups.every((group) => {
      const resource = report.resources[group.resource_index];
      if (
        resource === undefined ||
        resource.type.kind !== "id" ||
        resource.type.id !== 14
      )
        return false;
      return group.images.every(
        (image) =>
          inside(image.location) &&
          image.location.offset >= resource.payload.location.offset &&
          image.location.offset + image.location.bytes <=
            resource.payload.location.offset +
              resource.payload.location.bytes &&
          image.candidate_resource_indices.every((index) => {
            const icon = report.resources[index];
            return (
              icon !== undefined &&
              icon.type.kind === "id" &&
              icon.type.id === 3 &&
              icon.name.kind === "id" &&
              icon.name.id === image.resource_id
            );
          }) &&
          (image.same_language_resource_index === null
            ? image.size_matches === null
            : image.candidate_resource_indices.includes(
                image.same_language_resource_index,
              ) &&
              sameIdentity(
                report.resources[image.same_language_resource_index]?.language,
                resource.language,
              ) &&
              image.size_matches ===
                (report.resources[image.same_language_resource_index]?.payload
                  .location.bytes ===
                  image.declared_bytes)),
      );
    })
  );
};

const sameIdentity = (
  left: PeResourceIdentity | undefined,
  right: PeResourceIdentity,
): boolean =>
  left?.kind === "id" && right.kind === "id"
    ? left.id === right.id
    : left?.kind === "name" &&
      right.kind === "name" &&
      left.utf16le_hex === right.utf16le_hex;
