import { hexLiteral } from "../hexLiteral.js";
import {
  DEVICETREE_PROPERTY_PREVIEW_BYTES,
  type Devicetree,
  type InspectDevicetreeInput,
} from "./devicetree.js";
import {
  rejectMalformedBinary as malformed,
  BinaryFormatFailure,
  BinaryReader,
} from "../binaryContainer.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { NonzeroByteCounts } from "../nonzeroByteCounts.js";
import { unaccountedRanges } from "../unaccountedBytes.js";
import { readDevicetreeHeader } from "./devicetreeHeader.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";

export const DEVICETREE_FORMAT = "devicetree";

export type DevicetreeLimit = keyof Omit<InspectDevicetreeInput, "path">;

export const devicetreeLimitFailure = (
  limit: DevicetreeLimit,
  maximum: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    DEVICETREE_FORMAT,
    `Devicetree exceeds ${limit} (${String(maximum)}).`,
    { name: limit, maximum },
  );

const ITEMS_PER_STEP = 128;
const BYTES_PER_STEP = 64 * 1024;
const align = (n: number) => Math.ceil(n / 4) * 4;

const FDT_STRING_PROPERTIES: ReadonlySet<string> = new Set([
  "compatible",
  "model",
  "status",
  "bootargs",
  "stdout-path",
]);

function* countPrintableStringsSteps(raw: Buffer): Generator<void, number> {
  if (raw.length === 0 || raw[raw.length - 1] !== 0) return 0;
  let entries = 0;
  for (let start = 0; start < raw.length; start += BYTES_PER_STEP) {
    if (start > 0) yield;
    const end = Math.min(start + BYTES_PER_STEP, raw.length);
    for (let index = start; index < end; index += 1) {
      const byte = raw[index]!;
      if (byte === 0) entries += 1;
      else if (byte < 0x20 || byte > 0x7e) return 0;
    }
  }
  return entries;
}

const FDT_CHOSEN_SUMMARY_PROPERTIES: ReadonlySet<string> = new Set([
  "bootargs",
  "stdout-path",
]);
const FDT_PHANDLE_PROPERTIES = ["phandle", "linux,phandle"] as const;
const FDT_PHANDLE_REFERENCE_PROPERTIES: ReadonlySet<string> = new Set([
  "interrupt-parent",
  "remote-endpoint",
  "msi-parent",
]);
const FDT_SINGLE_CELL_PROPERTIES: ReadonlySet<string> = new Set([
  ...FDT_PHANDLE_PROPERTIES,
  "#address-cells",
  "#size-cells",
]);

const isReferenceMetadata = (path: string) =>
  path === "/aliases" ||
  path === "/__symbols__" ||
  path === "/__fixups__" ||
  path === "/__local_fixups__" ||
  path.startsWith("/__local_fixups__/");

const isPhandleReference = (path: string, name: string) =>
  FDT_PHANDLE_REFERENCE_PROPERTIES.has(name) && !isReferenceMetadata(path);

function* unassignedByteLimitationSteps(
  bytes: Buffer,
  { header, headerEnd }: ReturnType<typeof readDevicetreeHeader>,
  reservationBytes: number,
  structureBytes: number,
): Generator<void, readonly string[]> {
  const unassigned = new NonzeroByteCounts();
  for (const { offset, length } of unaccountedRanges(0, header.totalsize, [
    { offset: 0, size: headerEnd },
    { offset: header.off_mem_rsvmap, size: reservationBytes },
    { offset: header.off_dt_struct, size: structureBytes },
    { offset: header.off_dt_strings, size: header.size_dt_strings },
  ])) {
    const end = offset + length;
    for (let start = offset; start < end; start += BYTES_PER_STEP) {
      if (start > offset) yield;
      unassigned.observe(
        bytes.subarray(start, Math.min(start + BYTES_PER_STEP, end)),
        start,
      );
    }
  }
  const { nonzeroBytes: count, firstNonzero: first } = unassigned;
  if (first === undefined) return [];
  return [
    `${String(count)} nonzero ${count === 1 ? "byte" : "bytes"} inside the FDT totalsize ${count === 1 ? "belongs" : "belong"} to no FDT block and ${count === 1 ? "was" : "were"} not decoded. The first is at file offset ${String(first)}.`,
  ];
}

interface ParsedDevicetree {
  report: Devicetree;
  structureLimitations: readonly string[];
  unassignedLimitations: readonly string[];
}

export function* parseDevicetreeSteps(
  bytes: Buffer,
  artifact: Devicetree["artifact"],
  input: InspectDevicetreeInput,
): Generator<void, ParsedDevicetree> {
  if (bytes.length > input.max_file_bytes)
    throw devicetreeLimitFailure("max_file_bytes", input.max_file_bytes);
  const layout = readDevicetreeHeader(bytes);
  const { header, reservationEnd, structureEnd: structEnd } = layout;
  const end = header.totalsize;
  if (end > bytes.length)
    throw new BinaryFormatFailure(
      "truncated",
      `FDT totalsize ${String(end)} exceeds the ${String(bytes.length)}-byte file`,
      {
        format: DEVICETREE_FORMAT,
        offset: 0,
        field: "totalsize",
        extent: { availableBytes: bytes.length, requiredBytes: end },
      },
    );
  const reader = new BinaryReader(bytes, false, DEVICETREE_FORMAT);
  const u32 = (offset: number) => reader.u32(offset);
  let decodedBytes = 0;
  const admit = (size: number) => {
    decodedBytes += size;
    if (decodedBytes > input.max_decoded_bytes)
      throw devicetreeLimitFailure(
        "max_decoded_bytes",
        input.max_decoded_bytes,
      );
  };
  let examinedItems = 0;
  const checkpoint = () => ++examinedItems % ITEMS_PER_STEP === 0;
  const reservations: Devicetree["reservations"] = [];
  let cursor = header.off_mem_rsvmap;
  for (;;) {
    if (checkpoint()) yield;
    if (cursor > reservationEnd - 16)
      malformed("Unterminated or overlapping FDT reservation block");
    const address = reader.word(cursor, 64),
      size = reader.word(cursor + 8, 64);
    cursor += 16;
    if (address === 0n && size === 0n) break;
    if (reservations.length >= input.max_properties)
      throw devicetreeLimitFailure("max_properties", input.max_properties);
    admit(128);
    reservations.push({
      offset: cursor - 16,
      address: hexLiteral(address),
      size: hexLiteral(size),
    });
  }
  const reservationBytes = cursor - header.off_mem_rsvmap;
  function* readTextSteps(
    start: number,
    stop: number,
  ): Generator<void, { value: string; next: number }> {
    const nul = bytes.indexOf(0, start);
    if (nul < start || nul >= stop) return malformed("Unterminated FDT name");
    const raw = bytes.subarray(start, nul);
    for (let offset = 0; offset < raw.length; offset += BYTES_PER_STEP) {
      if (offset > 0) yield;
      if (
        raw
          .subarray(offset, offset + BYTES_PER_STEP)
          .some((c) => c < 0x20 || c > 0x7e)
      )
        malformed("Non-ASCII FDT name");
    }
    admit(raw.length * 2);
    return { value: raw.toString("ascii"), next: nul + 1 };
  }
  const names = new Map<number, string>();
  const propertiesByPath = new Map<
    string,
    Map<string, Devicetree["nodes"][number]["properties"][number]>
  >();
  const nodes: Devicetree["nodes"] = [];
  const stack: { node: Devicetree["nodes"][number]; children: boolean }[] = [];
  let properties = 0,
    finished = false;
  cursor = header.off_dt_struct;
  const need = (n: number) => {
    if (cursor > structEnd - n)
      malformed("Truncated FDT structure token or property");
  };
  const padding = new NonzeroByteCounts();
  while (cursor < structEnd) {
    if (checkpoint()) yield;
    need(4);
    const offset = cursor,
      token = u32(cursor);
    cursor += 4;
    if (token === 1) {
      if (stack.length >= input.max_depth)
        throw devicetreeLimitFailure("max_depth", input.max_depth);
      if (nodes.length >= input.max_nodes)
        throw devicetreeLimitFailure("max_nodes", input.max_nodes);
      const name = yield* readTextSteps(cursor, structEnd);
      const next = align(name.next);
      need(next - cursor);
      if (name.next < next)
        padding.observe(bytes.subarray(name.next, next), name.next);
      cursor = next;
      const parent = stack.at(-1);
      if (
        name.value.includes("/") ||
        (!parent && (nodes.length > 0 || name.value !== "")) ||
        (parent && !name.value)
      )
        malformed("Invalid FDT node name or multiple roots");
      admit((parent?.node.path.length ?? 0) * 4 + name.value.length * 2 + 128);
      const path = parent
        ? `${parent.node.path === "/" ? "" : parent.node.path}/${name.value}`
        : "/";
      if (propertiesByPath.has(path)) malformed("Duplicate FDT node path");
      const node = {
        path,
        parent: parent?.node.path ?? null,
        offset,
        properties: [],
      } satisfies Devicetree["nodes"][number];
      if (parent) parent.children = true;
      propertiesByPath.set(path, new Map());
      nodes.push(node);
      stack.push({ node, children: false });
    } else if (token === 2) {
      if (!stack.pop()) malformed("Unbalanced FDT_END_NODE");
    } else if (token === 3) {
      const owner = stack.at(-1);
      if (!owner || owner.children)
        return malformed("FDT property outside node or after children");
      need(8);
      const length = u32(cursor),
        nameoff = u32(cursor + 4);
      cursor += 8;
      const end = cursor + length;
      const next = align(end);
      need(next - cursor + (stack.length + 1) * 4);
      if (end < next) padding.observe(bytes.subarray(end, next), end);
      if (++properties > input.max_properties)
        throw devicetreeLimitFailure("max_properties", input.max_properties);
      if (nameoff >= header.size_dt_strings)
        malformed("FDT property string offset out of range");
      let name = names.get(nameoff);
      if (name === undefined) {
        name = (yield* readTextSteps(
          header.off_dt_strings + nameoff,
          header.off_dt_strings + header.size_dt_strings,
        )).value;
        names.set(nameoff, name);
      }
      const propertyMap = propertiesByPath.get(owner.node.path);
      if (!name || propertyMap?.has(name))
        malformed("Empty or duplicate FDT property name");
      admit(
        name.length * 2 +
          Math.min(length, DEVICETREE_PROPERTY_PREVIEW_BYTES) * 2 +
          256,
      );
      const raw = bytes.subarray(cursor, cursor + length);
      const stringProperty =
        FDT_STRING_PROPERTIES.has(name) || owner.node.path === "/aliases";
      if (stringProperty) admit(raw.length * 4);
      let strings: string[] | null = null;
      const entries = stringProperty
        ? yield* countPrintableStringsSteps(raw)
        : 0;
      if (entries > 0) {
        admit(entries * 32);
        const repeatedInSummary =
          (owner.node.path === "/" && name === "compatible") ||
          (entries === 1 &&
            ((owner.node.path === "/" && name === "model") ||
              (owner.node.path === "/chosen" &&
                FDT_CHOSEN_SUMMARY_PROPERTIES.has(name)) ||
              owner.node.path === "/aliases"));
        if (repeatedInSummary) admit(raw.length * 2 + entries * 3 + 2);
        strings = raw.subarray(0, -1).toString("ascii").split("\0");
      }
      const cells =
        length === 4 &&
        (FDT_SINGLE_CELL_PROPERTIES.has(name) ||
          isPhandleReference(owner.node.path, name))
          ? [u32(cursor)]
          : null;
      const property = {
        name,
        offset: cursor,
        bytes: length,
        hex: raw.subarray(0, DEVICETREE_PROPERTY_PREVIEW_BYTES).toString("hex"),
        truncated: length > DEVICETREE_PROPERTY_PREVIEW_BYTES,
        derived: { confidence: "derived" as const, strings, cells, reg: null },
      };
      owner.node.properties.push(property);
      propertyMap?.set(name, property);
      cursor = next;
    } else if (token === 9) {
      if (stack.length || nodes.length === 0) malformed("Premature FDT_END");
      if (header.size_dt_struct !== null && cursor !== structEnd)
        malformed("FDT_END does not terminate the declared structure block");
      finished = true;
      break;
    } else if (token !== 4) malformed(`Unknown FDT token ${token}`);
  }
  if (!finished) malformed("Missing FDT_END");
  const prop = (path: string, name: string) =>
    propertiesByPath.get(path)?.get(name);
  const singleString = (path: string, name: string) => {
    const s = prop(path, name)?.derived.strings;
    return s?.length === 1 ? (s[0] ?? null) : null;
  };
  const handles = new Map<number, string | null>();
  const structureLimitations =
    padding.firstNonzero === undefined
      ? []
      : [
          `FDT structure padding contains ${String(padding.nonzeroBytes)} nonzero ${padding.nonzeroBytes === 1 ? "byte" : "bytes"}. The first is at file offset ${String(padding.firstNonzero)}.`,
        ];
  const unassignedLimitations = yield* unassignedByteLimitationSteps(
    bytes,
    layout,
    reservationBytes,
    cursor - header.off_dt_struct,
  );
  const trailingBytes = bytes.length - header.totalsize;
  const trailingLimitations =
    trailingBytes > 0
      ? [
          `The FDT header declares totalsize ${String(header.totalsize)}; ${String(trailingBytes)} trailing ${trailingBytes === 1 ? "byte was" : "bytes were"} not examined.`,
        ]
      : [];
  const limitations = [
    ...structureLimitations,
    ...unassignedLimitations,
    ...trailingLimitations,
    `Raw property previews are limited to ${String(DEVICETREE_PROPERTY_PREVIEW_BYTES)} bytes; offsets and lengths identify complete values in the hashed artifact.`,
    "Phandle references cover only single-cell interrupt-parent, remote-endpoint and msi-parent; binding-specific arrays and overlays are not resolved.",
  ];
  let coverageComplete =
    structureLimitations.length === 0 &&
    unassignedLimitations.length === 0 &&
    trailingBytes === 0;
  const recordUndecoded = (limitation: string) => {
    limitations.push(limitation);
    coverageComplete = false;
  };
  for (const node of nodes) {
    if (checkpoint()) yield;
    const declared: number[] = [];
    let malformedPhandle = false;
    for (const name of FDT_PHANDLE_PROPERTIES) {
      const cells = prop(node.path, name)?.derived.cells;
      if (cells?.[0] !== undefined) declared.push(cells[0]);
      if (cells !== null) continue;
      malformedPhandle = true;
      admit(node.path.length * 2 + 256);
      recordUndecoded(
        `${name} at ${node.path} is not a single cell; this node's reference identity remains unresolved.`,
      );
    }
    const conflict = declared.length === 2 && declared[0] !== declared[1];
    if (conflict) {
      admit(node.path.length * 2 + 256);
      recordUndecoded(
        `phandle at ${node.path} conflicts with linux,phandle (0x${declared[0]?.toString(16)} vs 0x${declared[1]?.toString(16)}); references to either value are unresolved.`,
      );
    }
    const unambiguous = !malformedPhandle && !conflict;
    for (const handle of declared)
      if (handle !== 0 && handle !== 0xffffffff) {
        const existing = handles.get(handle);
        if (
          unambiguous &&
          existing !== undefined &&
          existing !== null &&
          existing !== node.path
        ) {
          admit((existing.length + node.path.length) * 2 + 256);
          recordUndecoded(
            `phandle 0x${handle.toString(16)} is declared by both ${existing} and ${node.path}; references to it are unresolved.`,
          );
        }
        handles.set(
          handle,
          unambiguous && (existing === undefined || existing === node.path)
            ? node.path
            : null,
        );
      }
    const reg = prop(node.path, "reg");
    if (!reg || node.parent === null) continue;
    const count = (name: string, fallback: number) => {
      const p = prop(node.parent ?? "", name);
      return p === undefined ? fallback : p.derived.cells?.[0];
    };
    const addresses = count("#address-cells", 2),
      sizes = count("#size-cells", 1);
    if (
      addresses === undefined ||
      sizes === undefined ||
      addresses > 4 ||
      sizes > 4 ||
      addresses + sizes === 0 ||
      reg.bytes % ((addresses + sizes) * 4)
    ) {
      admit(node.path.length * 2 + 256);
      recordUndecoded(
        `reg at ${node.path} was not decoded: unsupported or malformed parent cell sizes or tuple length.`,
      );
      continue;
    }
    const readCells = (start: number, n: number) => {
      if (n === 0) return null;
      let value = 0n;
      for (let i = 0; i < n; i++)
        value = (value << 32n) | BigInt(u32(start + i * 4));
      return hexLiteral(value);
    };
    admit((reg.bytes / ((addresses + sizes) * 4)) * 160);
    reg.derived.reg = [];
    for (
      let p = reg.offset;
      p < reg.offset + reg.bytes;
      p += (addresses + sizes) * 4
    ) {
      if (checkpoint()) yield;
      reg.derived.reg.push({
        address: readCells(p, addresses),
        size: readCells(p + addresses * 4, sizes),
      });
    }
  }
  const references: Devicetree["references"] = [];
  for (const node of nodes) {
    if (checkpoint()) yield;
    for (const property of node.properties) {
      if (checkpoint()) yield;
      if (!isPhandleReference(node.path, property.name)) continue;
      const phandle = property.derived.cells?.[0];
      if (phandle === undefined) {
        if (property.name === "msi-parent") continue;
        admit(node.path.length * 2 + 256);
        recordUndecoded(
          `${property.name} at ${node.path} is not a single cell. No reference was decoded.`,
        );
        continue;
      }
      const target = handles.get(phandle) ?? null;
      admit(
        256 +
          (node.path.length + property.name.length + (target?.length ?? 0)) * 2,
      );
      references.push({
        source: node.path,
        property: property.name,
        phandle,
        target,
        confidence: "derived",
      });
    }
  }
  const aliases: Devicetree["summary"]["aliases"] = [];
  for (const name of propertiesByPath.get("/aliases")?.keys() ?? []) {
    if (checkpoint()) yield;
    aliases.push({ name, path: singleString("/aliases", name) });
  }
  const report: Devicetree = {
    artifact,
    header,
    reservations,
    nodes,
    references,
    summary: {
      confidence: "derived",
      compatible: prop("/", "compatible")?.derived.strings ?? null,
      model: singleString("/", "model"),
      bootargs: singleString("/chosen", "bootargs"),
      stdout_path: singleString("/chosen", "stdout-path"),
      aliases,
    },
    coverage: {
      status: knownCoverage(coverageComplete, "see limitations"),
      examined_nodes: nodes.length,
      examined_properties: properties,
      ...(trailingBytes > 0 ? { trailing_bytes: trailingBytes } : {}),
    },
    limitations,
  };
  return { report, structureLimitations, unassignedLimitations };
}

export const parseDevicetree = (
  ...args: Parameters<typeof parseDevicetreeSteps>
): ParsedDevicetree => {
  const steps = parseDevicetreeSteps(...args);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};
