import { setImmediate } from "node:timers/promises";

import {
  BinaryFormatFailure,
  BinaryResourceFailure,
} from "../../domain/binaryContainer.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  MFC_CLASS_LIMITATIONS,
  type InspectMfcClassesInput,
  type MfcBaseClass,
  type MfcClass,
  type MfcClasses,
  type MfcImportTarget,
  type MfcSerializeTarget,
  type MfcVftable,
} from "../../domain/native/mfcClasses.js";
import { readPeImageFromReader } from "../../domain/native/peImage.js";
import {
  inspectPeImportsInputSchema,
  PE_IMPORT_BUDGETS,
} from "../../domain/native/peImports.js";
import { assertArtifactReadActive } from "../../resources/index.js";
import {
  peCodeStubMachine,
  resolvePeCodeStub,
  type PeCodeStub,
} from "./PeCodeStub.js";
import { parsePeImportsFromHandle } from "./PeImportParser.js";
import { fitsPeRvaSpan } from "./PeRvaSpans.js";
import { PeSectionBytes, type PeLoadedSection } from "./PeSectionBytes.js";

export const MFC_RECORD_LIMIT = "records";
const SLOTS_PER_YIELD = 65536;
const NO_SCHEMA = 0xffff;
const VERSIONABLE_SCHEMA = 0x80000000;
const MAXIMUM_OBJECT_BYTES = 1 << 28;
const MAXIMUM_NAME_BYTES = 1024;
const SERIALIZE_SLOT = 2;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_:<>*&, ]*$/u;

interface Imports {
  readonly complete: boolean;
  readonly slots: ReadonlyMap<
    number,
    Omit<MfcImportTarget, "kind" | "iat_rva">
  >;
}

const NO_IMPORTS: Imports = { complete: true, slots: new Map() };

const isImportSlot = ({ complete, slots }: Imports, rva: number): boolean =>
  slots.has(rva) || (!complete && fitsPeRvaSpan(rva, 1));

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

  async eachSlot(
    visit: (section: PeLoadedSection, offset: number) => void,
  ): Promise<void> {
    let slots = 0;
    for (const section of this.sections.sections) {
      const { pointerBytes } = this.sections;
      const last = section.end - section.start - pointerBytes;
      for (let offset = 0; offset <= last; offset += pointerBytes) {
        if (++slots % SLOTS_PER_YIELD === 0) {
          await setImmediate();
          assertArtifactReadActive(this.signal);
        }
        visit(section, offset);
      }
    }
  }
}

const isRootClass = (
  { name, objectSize }: Pick<Candidate, "name" | "objectSize">,
  { pointerBytes }: PeSectionBytes,
): boolean => name === "CObject" && objectSize === pointerBytes;

const mayUseImport = ({ kind }: PeCodeStub): boolean =>
  kind === "indirect-jump" || kind === "returns-loaded";

const importedSlot = (imports: Imports, stub: PeCodeStub): number | null => {
  const imported =
    (stub.kind === "indirect-jump" && isImportSlot(imports, stub.slotRva)) ||
    (stub.kind === "returns-loaded" && imports.slots.has(stub.slotRva));
  return imported ? stub.slotRva : null;
};

const resolveBase = (
  image: MfcImage,
  candidates: ReadonlyMap<number, Candidate>,
  imports: Imports,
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
  const name = sections.cString(nameRva, MAXIMUM_NAME_BYTES);
  if (name === null || !CLASS_NAME.test(name)) return null;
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

const recordBudget = (maximum: number) => {
  let used = 0;
  return (): void => {
    if (++used > maximum)
      throw new BinaryResourceFailure(
        "structure",
        maximum,
        `The image has more possible MFC class records and vftables than the max_records allowance (${String(maximum)})`,
        MFC_RECORD_LIMIT,
      );
  };
};

const collectCandidates = async (image: MfcImage, admit: () => void) => {
  const candidates = new Map<number, Candidate>();
  await image.eachSlot((section, offset) => {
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
  await image.eachSlot((section, offset) => {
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
  imports: Imports,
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

const readImports = async (
  source: PrefixedByteSource,
  artifact: MfcClasses["artifact"],
  signal: AbortSignal | undefined,
): Promise<Imports> => {
  const slots = new Map<
    number,
    { module: string | null; name: string | null; ordinal: number | null }
  >();
  try {
    const report = await parsePeImportsFromHandle(
      source,
      artifact,
      inspectPeImportsInputSchema.parse({
        path: artifact.path,
        max_dlls: PE_IMPORT_BUDGETS.max_dlls.maximum,
        max_functions: PE_IMPORT_BUDGETS.max_functions.maximum,
      }),
      signal,
    );
    for (const { name: module, functions } of [
      ...report.imports,
      ...report.delay_imports,
    ])
      for (const { iat_rva: iatRva, name, ordinal } of functions)
        slots.set(iatRva, { module, name, ordinal });
    return { complete: report.coverage.status === "complete", slots };
  } catch (cause) {
    if (
      cause instanceof BinaryFormatFailure ||
      cause instanceof BinaryResourceFailure
    )
      return { complete: false, slots };
    throw cause;
  }
};

const rttiType = (sections: PeSectionBytes, vftable: number): string | null => {
  const locator = sections.pointer(vftable - sections.pointerBytes);
  if (locator === null) return null;
  const signature = sections.u32(locator);
  const descriptor =
    sections.pointerBytes === 8
      ? sections.u32(locator + 12)
      : sections.pointer(locator + 12);
  if (
    signature !== (sections.pointerBytes === 8 ? 1 : 0) ||
    descriptor === null
  )
    return null;
  const name = sections.cString(
    descriptor + 2 * sections.pointerBytes,
    MAXIMUM_NAME_BYTES,
  );
  return name?.startsWith(".?A") === true ? name : null;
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
  input: InspectMfcClassesInput,
  signal?: AbortSignal,
): Promise<MfcClasses> => {
  assertArtifactReadActive(signal);
  const pe = await readPeImageFromReader(source);
  if (!peCodeStubMachine(pe.pe_machine))
    throw new BinaryFormatFailure(
      "unsupported",
      `MFC classes are read from x86, x64 and ARM64 images; this image is for machine ${hex(pe.pe_machine)}`,
    );
  const sections = await PeSectionBytes.load(source, pe);
  const image = new MfcImage(sections, pe.pe_machine, signal);
  const admit = recordBudget(input.max_records);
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
    ? await readImports(source, artifact, signal)
    : NO_IMPORTS;
  const accepted = acceptClasses(image, candidates, vftables, imports);
  const acceptedNames = new Map(
    accepted.map(({ candidate }) => [candidate.rva, candidate.name]),
  );
  const importedRvas = new Set<number>();
  const importTarget = (iatRva: number): MfcImportTarget => {
    importedRvas.add(iatRva);
    return {
      kind: "import",
      iat_rva: hex(iatRva),
      ...(imports.slots.get(iatRva) ?? {
        module: null,
        name: null,
        ordinal: null,
      }),
    };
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
        : isImportSlot(imports, stub.slotRva)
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
  const selected =
    input.kind === "all"
      ? classes
      : classes.filter(({ schema }) => schema !== null);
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
