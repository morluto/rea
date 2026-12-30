import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  MFC_CLASS_LIMITATIONS,
  type MfcBaseClass,
  type MfcClass,
  type MfcClasses,
  type PeImportTarget,
  type MfcSerializeTarget,
  type MfcVftable,
} from "../../domain/native/mfcClasses.js";
import type { InspectCppClassesInput } from "../../domain/native/cppClasses.js";
import { resolvePeCodeStub, type PeCodeStub } from "./PeCodeStub.js";
import { cppRecordBudget } from "../cpp/CppRecordBudget.js";
import { readRttiLocator, readRttiTypeName } from "./MsvcRtti.js";
import {
  isPeImportSlot,
  NO_PE_IMPORTS,
  peImportTarget,
  readPeImportSlots,
  type PeImportSlots,
} from "./PeImportSlots.js";
import type {
  PeCodeSections,
  PeLoadedSection,
  PeSectionBytes,
} from "./PeSectionBytes.js";

const NO_SCHEMA = 0xffff;
const VERSIONABLE_SCHEMA = 0x80000000;
const MAXIMUM_OBJECT_BYTES = 1 << 28;
const MAXIMUM_NAME_BYTES = 1024;
const SERIALIZE_SLOT = 2;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_:<>*&, ]*$/u;

type Base =
  | { readonly kind: "root" }
  | { readonly kind: "record"; readonly rva: number }
  | { readonly kind: "import"; readonly iatRva: number }
  | { readonly kind: "unknown"; readonly rva: number };

interface Candidate {
  readonly rva: number;
  readonly fileOffset: number;
  readonly name: string;
  readonly nameRva: number;
  readonly objectSize: number;
  readonly schema: number;
  readonly createObjectRva: number | null;
  readonly baseRva: number | null;
}

interface ResolvedBase {
  readonly base: Base;
  readonly link: "direct" | "getter" | null;
}

interface Vftable {
  readonly rva: number;
  readonly getter: number;
}

class MfcImage {
  constructor(
    readonly sections: PeSectionBytes,
    readonly machine: number,
    readonly signal: AbortSignal | undefined,
  ) {}

  stub(rva: number): PeCodeStub {
    return resolvePeCodeStub(this.sections, this.machine, rva);
  }
}

const isRootClass = (
  { name, objectSize }: Pick<Candidate, "name" | "objectSize">,
  { pointerBytes }: PeSectionBytes,
): boolean => name === "CObject" && objectSize === pointerBytes;

const mayUseImport = ({ kind }: PeCodeStub): boolean =>
  kind === "indirect-jump" || kind === "returns-loaded";

const importedSlot = (
  imports: PeImportSlots,
  stub: PeCodeStub,
): number | null => {
  const imported =
    (stub.kind === "indirect-jump" && isPeImportSlot(imports, stub.slotRva)) ||
    (stub.kind === "returns-loaded" && imports.slots.has(stub.slotRva));
  return imported ? stub.slotRva : null;
};

const resolveBase = (
  image: MfcImage,
  candidates: ReadonlyMap<number, Candidate>,
  imports: PeImportSlots,
  candidate: Candidate,
): ResolvedBase => {
  const { baseRva } = candidate;
  if (baseRva === null) return { base: { kind: "root" }, link: null };
  if (candidates.has(baseRva))
    return { base: { kind: "record", rva: baseRva }, link: "direct" };
  const unknown: ResolvedBase = {
    base: { kind: "unknown", rva: baseRva },
    link: null,
  };
  if (!image.sections.executable(baseRva)) return unknown;
  const getter = image.stub(baseRva);
  if (getter.kind === "returns-null")
    return isRootClass(candidate, image.sections)
      ? { base: { kind: "root" }, link: "getter" }
      : unknown;
  const iatRva = importedSlot(imports, getter);
  if (iatRva !== null)
    return { base: { kind: "import", iatRva }, link: "getter" };
  return getter.kind === "returns-address" && candidates.has(getter.rva)
    ? { base: { kind: "record", rva: getter.rva }, link: "getter" }
    : unknown;
};

const candidateAt = (
  image: MfcImage,
  section: PeLoadedSection,
  offset: number,
): Candidate | null => {
  const { sections } = image;
  const { pointerBytes } = sections;
  const recordBytes = 3 * pointerBytes + 8;
  if (offset + recordBytes > section.end - section.start) return null;
  const objectSize = section.reader.u32(offset + pointerBytes);
  if (objectSize === 0 || objectSize > MAXIMUM_OBJECT_BYTES) return null;
  const schema = section.reader.u32(offset + pointerBytes + 4);
  if ((schema & ~VERSIONABLE_SCHEMA) >>> 0 > NO_SCHEMA) return null;
  const nameRva = sections.pointerIn(section, offset);
  if (nameRva === null) return null;
  const name = sections.cString(nameRva, MAXIMUM_NAME_BYTES)?.text;
  if (name === undefined || !CLASS_NAME.test(name)) return null;
  const rva = section.start + offset;
  if (sections.sectionAt(rva, recordBytes) !== section) return null;
  const createField = rva + pointerBytes + 8;
  const createObjectRva = sections.pointer(createField);
  if (
    createObjectRva === null
      ? !sections.isNull(createField)
      : !sections.executable(createObjectRva)
  )
    return null;
  const baseField = createField + pointerBytes;
  const baseRva = sections.pointer(baseField);
  if (
    baseRva === null
      ? !sections.isNull(baseField) ||
        !isRootClass({ name, objectSize }, sections)
      : sections.sectionAt(baseRva) === undefined
  )
    return null;
  return {
    rva,
    fileOffset: section.fileOffset + offset,
    name,
    nameRva,
    objectSize,
    schema,
    createObjectRva,
    baseRva,
  };
};

const collectCandidates = async (image: MfcImage, admit: () => void) => {
  const candidates = new Map<number, Candidate>();
  await image.sections.eachPointerSlot(image.signal, (section, offset) => {
    const candidate = candidateAt(image, section, offset);
    if (candidate === null) return;
    admit();
    candidates.set(candidate.rva, candidate);
  });
  return candidates;
};

const collectVftables = async (
  image: MfcImage,
  candidates: ReadonlyMap<number, Candidate>,
  admit: () => void,
) => {
  const vftables = new Map<number, Vftable[]>();
  if (candidates.size === 0) return vftables;
  const { sections } = image;
  await image.sections.eachPointerSlot(image.signal, (section, offset) => {
    const getter = sections.pointerIn(section, offset);
    if (getter === null || !sections.executable(getter)) return;
    const stub = image.stub(getter);
    if (stub.kind !== "returns-address" || !candidates.has(stub.rva)) return;
    const destructor = sections.pointer(
      section.start + offset + sections.pointerBytes,
    );
    if (destructor === null || !sections.executable(destructor)) return;
    admit();
    const found = vftables.get(stub.rva);
    const vftable = { rva: section.start + offset, getter };
    if (found === undefined) vftables.set(stub.rva, [vftable]);
    else found.push(vftable);
  });
  return vftables;
};

interface AcceptedClass extends ResolvedBase {
  readonly candidate: Candidate;
  readonly rooted: boolean;
}

const acceptClasses = (
  image: MfcImage,
  candidates: ReadonlyMap<number, Candidate>,
  vftables: ReadonlyMap<number, readonly Vftable[]>,
  imports: PeImportSlots,
): readonly AcceptedClass[] => {
  const resolved = new Map(
    [...candidates.values()].map((candidate) => [
      candidate.rva,
      { candidate, ...resolveBase(image, candidates, imports, candidate) },
    ]),
  );
  const rooted = new Map<number, boolean>();
  for (const start of resolved.keys()) {
    const chain = new Set<number>();
    let current: number | undefined = start;
    let result = false;
    while (current !== undefined && !chain.has(current)) {
      const known = rooted.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      chain.add(current);
      const base: Base = resolved.get(current)!.base;
      result = base.kind === "root" || base.kind === "import";
      current = base.kind === "record" ? base.rva : undefined;
    }
    for (const rva of chain) rooted.set(rva, result);
  }
  return [...resolved.values()]
    .map((row) => ({ ...row, rooted: rooted.get(row.candidate.rva) === true }))
    .filter((row) => row.rooted || vftables.has(row.candidate.rva))
    .sort((left, right) => left.candidate.rva - right.candidate.rva);
};

const rttiType = (sections: PeSectionBytes, vftable: number): string | null => {
  const rva = sections.pointer(vftable - sections.pointerBytes);
  const locator = rva === null ? null : readRttiLocator(sections, rva);
  return locator === null
    ? null
    : (readRttiTypeName(sections, locator.descriptorRva)?.text ?? null);
};

const namesClass = (type: string | null, name: string): boolean =>
  type !== null && type.startsWith(`${name}@`, ".?AV".length);

const linkOf = (
  name: string,
  vftables: readonly MfcVftable[],
): { link: MfcClass["vftable_link"]; own: MfcVftable | undefined } => {
  const [only] = vftables;
  if (only === undefined) return { link: "none", own: undefined };
  const named = vftables.filter(({ rtti_type: type }) =>
    namesClass(type, name),
  );
  if (named.length === 1) return { link: "exact", own: named[0] };
  if (named.length === 0 && vftables.every(({ rtti_type: type }) => type))
    return { link: "other-types", own: undefined };
  return vftables.length === 1
    ? { link: "single", own: only }
    : { link: "ambiguous", own: undefined };
};

const serializeKey = (serialize: MfcSerializeTarget): string | null =>
  serialize.kind === "code"
    ? serialize.rva
    : serialize.kind === "import"
      ? `import:${serialize.iat_rva}`
      : null;

const serializeUsers = (
  rows: readonly { readonly vftables: readonly MfcVftable[] }[],
): ReadonlyMap<string, number> => {
  const users = new Map<string, number>();
  for (const { vftables } of rows)
    for (const key of new Set(
      vftables.map(({ serialize }) => serializeKey(serialize)),
    ))
      if (key !== null) users.set(key, (users.get(key) ?? 0) + 1);
  return users;
};

export const parseMfcClassesFromHandle = async (
  source: PrefixedByteSource,
  artifact: MfcClasses["artifact"],
  { pe, sections }: PeCodeSections,
  input: InspectCppClassesInput & { readonly kind: MfcClasses["page"]["kind"] },
  signal?: AbortSignal,
): Promise<MfcClasses> => {
  const image = new MfcImage(sections, pe.pe_machine, signal);
  const admit = cppRecordBudget(input.max_records);
  const candidates = await collectCandidates(image, admit);
  const vftables = await collectVftables(image, candidates, admit);
  const serializeStub = (vftable: Vftable): PeCodeStub | null => {
    const slot = sections.pointer(
      vftable.rva + SERIALIZE_SLOT * sections.pointerBytes,
    );
    return slot === null || !sections.executable(slot)
      ? null
      : image.stub(slot);
  };
  const mayImport =
    [...candidates.values()].some(
      ({ baseRva }) =>
        baseRva !== null &&
        sections.executable(baseRva) &&
        mayUseImport(image.stub(baseRva)),
    ) ||
    [...vftables.values()].some((found) =>
      found.some((vftable) => serializeStub(vftable)?.kind === "indirect-jump"),
    );
  const imports = mayImport
    ? await readPeImportSlots(source, artifact, signal)
    : NO_PE_IMPORTS;
  const accepted = acceptClasses(image, candidates, vftables, imports);
  const acceptedNames = new Map(
    accepted.map(({ candidate }) => [candidate.rva, candidate.name]),
  );
  const importedRvas = new Set<number>();
  const importTarget = (iatRva: number): PeImportTarget => {
    importedRvas.add(iatRva);
    return peImportTarget(imports, iatRva);
  };

  const baseFact = (base: Base): MfcBaseClass => {
    if (base.kind === "root") return base;
    if (base.kind === "import") return importTarget(base.iatRva);
    const name = acceptedNames.get(base.rva);
    return base.kind === "record" && name !== undefined
      ? { kind: "record", record_rva: hex(base.rva), name }
      : { kind: "unknown", rva: hex(base.rva) };
  };
  const serializeFact = (stub: PeCodeStub | null): MfcSerializeTarget =>
    stub === null || stub.kind === "returns-address"
      ? { kind: "unknown" }
      : stub.kind !== "indirect-jump"
        ? { kind: "code", rva: hex(stub.rva) }
        : isPeImportSlot(imports, stub.slotRva)
          ? importTarget(stub.slotRva)
          : { kind: "unknown" };
  const vftableFact = (vftable: Vftable): MfcVftable => ({
    rva: hex(vftable.rva),
    get_runtime_class_rva: hex(vftable.getter),
    rtti_type: rttiType(sections, vftable.rva),
    serialize: serializeFact(serializeStub(vftable)),
  });

  const linked = accepted.map(({ candidate, base }) => {
    const facts = (vftables.get(candidate.rva) ?? []).map(vftableFact);
    return {
      candidate,
      base,
      vftables: facts,
      ...linkOf(candidate.name, facts),
    };
  });
  const users = serializeUsers(linked);
  const sharedBy = (vftable: MfcVftable | undefined): number | null => {
    const key = vftable === undefined ? null : serializeKey(vftable.serialize);
    return key === null ? null : users.get(key)! - 1;
  };
  const classes = linked.map(
    ({ candidate, base, link, own: ownVftable, vftables: facts }, index) => ({
      index,
      name: candidate.name,
      record_rva: hex(candidate.rva),
      record_file_offset: candidate.fileOffset,
      name_rva: hex(candidate.nameRva),
      object_size: candidate.objectSize,
      schema:
        candidate.schema === NO_SCHEMA
          ? null
          : {
              number: candidate.schema & 0xffff,
              versionable: candidate.schema >= VERSIONABLE_SCHEMA,
            },
      create_object_rva:
        candidate.createObjectRva === null
          ? null
          : hex(candidate.createObjectRva),
      base: baseFact(base),
      vftable_link: link,
      serialize_shared_by: sharedBy(ownVftable),
      vftables: facts,
    }),
  ) satisfies MfcClass[];

  const unresolvedBases = accepted.filter((row) => !row.rooted).length;
  const baseLinks = new Set(
    accepted.flatMap(({ link }) => (link === null ? [] : [link])),
  );
  const [baseLink = null] = baseLinks;
  const { name: text = "" } = input;
  const selected = classes.filter(
    ({ name, schema }) =>
      (input.kind === "mfc" || schema !== null) && name.includes(text),
  );
  const page = selected.slice(input.offset, input.offset + input.limit);
  const next = input.offset + page.length;
  const importedSlots = [...importedRvas].map((iatRva) =>
    imports.slots.get(iatRva),
  );
  const ordinalOnly = importedSlots.some(
    (slot) => slot !== undefined && slot.name === null,
  );
  const importsKnown = !importedSlots.includes(undefined);
  const countLinks = (link: MfcClass["vftable_link"]): number =>
    classes.filter((row) => row.vftable_link === link).length;
  return {
    source: "mfc",
    artifact,
    format: pe.bits === 64 ? "pe32-plus" : "pe32",
    machine: pe.pe_machine,
    image_base: hex(pe.image_base),
    address_space: "rva",
    base_links: baseLinks.size > 1 ? "mixed" : baseLink,
    coverage: {
      status:
        unresolvedBases === 0 && importsKnown && !sections.overlapping
          ? "complete"
          : "partial",
      total_classes: classes.length,
      serializable_classes: classes.filter(({ schema }) => schema !== null)
        .length,
      unresolved_bases: unresolvedBases,
      classes_without_vftable: countLinks("none"),
      ambiguous_vftables: countLinks("ambiguous"),
    },
    page: {
      kind: input.kind,
      offset: input.offset,
      limit: input.limit,
      returned: page.length,
      total: selected.length,
      next_offset: next < selected.length ? next : null,
    },
    classes: page,
    limitations: [
      MFC_CLASS_LIMITATIONS.scope,
      ...(classes.length === 0 ? [MFC_CLASS_LIMITATIONS.none] : []),
      ...(ordinalOnly ? [MFC_CLASS_LIMITATIONS.ordinal] : []),
      ...(importsKnown ? [] : [MFC_CLASS_LIMITATIONS.imports]),
      ...(sections.overlapping ? [MFC_CLASS_LIMITATIONS.overlap] : []),
      ...(unresolvedBases === 0 ? [] : [MFC_CLASS_LIMITATIONS.chain]),
    ],
  };
};
