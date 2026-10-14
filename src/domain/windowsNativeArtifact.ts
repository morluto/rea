import { BinaryReader } from "./binaryContainer.js";
import { keyedBy, uniqueKeyed } from "./keyedCollection.js";
import { observeMzWindowsHeader } from "./dosMz.js";
import { readPeCoffHeader } from "./peCoffHeader.js";
import {
  readPeOptionalHeaderIdentity,
  readPeOptionalHeaderStructure,
} from "./peOptionalHeader.js";
import {
  PE_SECTION_HEADER_BYTES,
  peSectionTableExtent,
  peSectionVirtualExtent,
  readPeSectionHeader,
} from "./peSectionHeader.js";
import { err, ok, type Result } from "./result.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

/** Fixed compatibility contract shared by the artifact producer and readers. */
export const WINDOWS_NATIVE_ARTIFACT = {
  platform: "win32",
  architecture: "x64",
  abiVersion: 1,
  nodeApiVersion: 8,
  artifact: "rea-windows-x64.node",
} as const;

/** Packaged artifact and PE machine for each admitted Windows architecture. */
export const WINDOWS_NATIVE_TARGETS = {
  x64: { artifact: "rea-windows-x64.node", machine: 0x8664 },
  arm64: { artifact: "rea-windows-arm64.node", machine: 0xaa64 },
} as const;
export type WindowsNativeArchitecture = keyof typeof WINDOWS_NATIVE_TARGETS;

const windowsNativeArtifactFor = (architecture: WindowsNativeArchitecture) =>
  ({
    ...WINDOWS_NATIVE_ARTIFACT,
    architecture,
    artifact: WINDOWS_NATIVE_TARGETS[architecture].artifact,
  }) as const;

export type WindowsNativeManifest = ReturnType<
  typeof windowsNativeArtifactFor
> & {
  readonly packageVersion: string;
  readonly artifactSha256: string;
};

/** The packaged manifest or artifact bytes do not prove this package's addon. */
export class WindowsNativeArtifactError extends Error {
  readonly _tag = "WindowsNativeArtifactError" as const;
}

/** Parse the exact package manifest before acquiring or loading its artifact. */
export const parseWindowsNativeManifest = (
  value: unknown,
  packageVersion: string,
  architecture: WindowsNativeArchitecture = WINDOWS_NATIVE_ARTIFACT.architecture,
): Result<WindowsNativeManifest, WindowsNativeArtifactError> => {
  const contract = windowsNativeArtifactFor(architecture);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest must be an object",
      ),
    );
  const manifest = value as Record<string, unknown>;
  const keys = [
    "packageVersion",
    ...Object.keys(WINDOWS_NATIVE_ARTIFACT),
    "artifactSha256",
  ];
  if (
    Object.keys(manifest).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(manifest, key))
  )
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has missing or unknown fields",
      ),
    );
  for (const [key, expected] of Object.entries(contract))
    if (manifest[key] !== expected)
      return err(
        new WindowsNativeArtifactError(
          `Windows native artifact manifest has an invalid ${key}`,
        ),
      );
  // 128 characters bounds the refusal that echoes this string: a package
  // version is a short SemVer from package.json, and no stated version may
  // grow the loader reason (and the doctor output built from it) without
  // limit. The format characters are SemVer's.
  if (
    typeof manifest.packageVersion !== "string" ||
    manifest.packageVersion.length > 128 ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(manifest.packageVersion)
  )
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid packageVersion (expected a SemVer of at most 128 characters)",
      ),
    );
  if (
    typeof manifest.artifactSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifest.artifactSha256)
  )
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid artifactSha256",
      ),
    );
  if (manifest.packageVersion !== packageVersion)
    return err(
      new WindowsNativeArtifactError(
        `Windows native artifact belongs to another REA version: its manifest declares packageVersion ${JSON.stringify(manifest.packageVersion)} and this REA package is ${JSON.stringify(packageVersion)}`,
      ),
    );
  return ok({
    ...contract,
    packageVersion: manifest.packageVersion,
    artifactSha256: manifest.artifactSha256,
  });
};

const validateWindowsPeArtifact = (
  bytes: Buffer,
  architecture: WindowsNativeArchitecture,
) => {
  const notTarget = () =>
    err(
      new WindowsNativeArtifactError(
        `Windows native artifact is not a Windows ${architecture} PE32+ image`,
      ),
    );
  if (bytes.length < 64 || bytes.toString("latin1", 0, 2) !== "MZ")
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact is not a PE image",
      ),
    );
  const observed = observeMzWindowsHeader(bytes);
  if (observed.state !== "declared" || observed.signature !== "PE")
    return notTarget();
  const offset = observed.offset;
  const coff = readPeCoffHeader(bytes.subarray(offset + 4, offset + 24));
  if (
    !coff.ok ||
    coff.value.machine !== WINDOWS_NATIVE_TARGETS[architecture].machine ||
    coff.value.optionalHeaderSize > bytes.length - offset - 24
  )
    return notTarget();
  const optional = readPeOptionalHeaderIdentity(
    bytes.subarray(offset + 24, offset + 24 + coff.value.optionalHeaderSize),
  );
  if (!optional.ok || optional.value.bits !== 64) return notTarget();
  return ok({ optionalHeaderOffset: offset + 24, ...coff.value });
};

/** Bind the parsed manifest to its exact bytes before native code can load. */
export const validateWindowsNativeArtifact = (
  manifest: WindowsNativeManifest,
  bytes: Buffer,
): Result<void, WindowsNativeArtifactError> => {
  if (sha256Hex(bytes) !== manifest.artifactSha256)
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact SHA-256 does not match package metadata",
      ),
    );
  const valid = validateWindowsPeArtifact(bytes, manifest.architecture);
  return valid.ok ? ok(undefined) : valid;
};

const DELAY_IMPORT_DIRECTORY = 13;
const DELAY_DESCRIPTOR_BYTES = 32;
const PE64_THUNK_BYTES = 8;
const PE64_IMPORT_BY_ORDINAL = 1n << 63n;
const IMAGE_SCN_MEM_READ = 0x4000_0000;
const IMAGE_SCN_MEM_WRITE = 0x8000_0000;

/** Check the linker output before publication, independently of artifact identity. */
export const validateWindowsNativeDelayImports = (
  bytes: Buffer,
  architecture: WindowsNativeArchitecture = WINDOWS_NATIVE_ARTIFACT.architecture,
): Result<void, WindowsNativeArtifactError> => {
  const image = validateWindowsPeArtifact(bytes, architecture);
  if (!image.ok) return image;
  const { optionalHeaderOffset, optionalHeaderSize, sectionCount } =
    image.value;
  const { sectionTableOffset, sectionTableBytes } = peSectionTableExtent(
    optionalHeaderOffset,
    optionalHeaderSize,
    sectionCount,
  );
  const fail = (message: string) =>
    err(new WindowsNativeArtifactError(`Windows native artifact ${message}`));
  const optional = readPeOptionalHeaderStructure(
    bytes.subarray(optionalHeaderOffset, sectionTableOffset),
  );
  const directory = optional.ok
    ? optional.value.dataDirectories[DELAY_IMPORT_DIRECTORY]
    : undefined;
  if (
    directory === undefined ||
    directory.address === 0 ||
    directory.size < DELAY_DESCRIPTOR_BYTES ||
    directory.size % DELAY_DESCRIPTOR_BYTES !== 0
  )
    return fail("has no valid delay-import directory; check the MinGW linker");

  const sections: Extract<
    ReturnType<typeof readPeSectionHeader>,
    { ok: true }
  >["value"][] = [];
  if (sectionTableOffset + sectionTableBytes > bytes.length)
    return fail("has a truncated PE section table");
  for (
    let offset = sectionTableOffset;
    offset < sectionTableOffset + sectionTableBytes;
    offset += PE_SECTION_HEADER_BYTES
  ) {
    const section = readPeSectionHeader(
      bytes.subarray(offset, offset + PE_SECTION_HEADER_BYTES),
    );
    if (section.ok) sections.push(section.value);
  }
  const locate = (
    rva: number,
    length: number,
    backing: "file" | "image" = "file",
  ) => {
    const candidates = sections.filter(
      (section) =>
        rva >= section.virtual_address &&
        rva - section.virtual_address + length <=
          (backing === "file"
            ? section.size
            : peSectionVirtualExtent(section.virtual_size, section.raw_size)) &&
        section.offset + section.size <= bytes.length,
    );
    const selected = uniqueKeyed(
      keyedBy(candidates, () => rva),
      rva,
    );
    return selected.ok ? selected.value : undefined;
  };
  const owner = locate(directory.address, directory.size);
  if (owner === undefined)
    return fail("has an unmapped delay-import directory");
  if ((owner.characteristics & IMAGE_SCN_MEM_READ) === 0)
    return fail("has an unreadable delay-import directory");
  const start = owner.offset + directory.address - owner.virtual_address;
  const reader = new BinaryReader(bytes, true, "pe");
  const thunkAt = (rva: number, writable: boolean): bigint | undefined => {
    const section = locate(rva, PE64_THUNK_BYTES);
    if (
      section === undefined ||
      (section.characteristics & IMAGE_SCN_MEM_READ) === 0 ||
      (writable && (section.characteristics & IMAGE_SCN_MEM_WRITE) === 0)
    )
      return undefined;
    return reader.word(section.offset + rva - section.virtual_address, 64);
  };
  // GNU ld puts the delay IAT in its own .didat section; llvm-mingw lld
  // merges ARM64 delay IAT slots into writable .data alongside other globals.
  const writableIat = (iatRva: number, namesRva: number): boolean => {
    const section = locate(iatRva, PE64_THUNK_BYTES);
    if (section === undefined) return false;
    if (section.name === ".didat") {
      if (
        sections.filter((candidate) => candidate.name === ".didat").length !==
          1 ||
        section.virtual_address !== iatRva ||
        section.size !==
          peSectionVirtualExtent(section.virtual_size, section.raw_size) ||
        section.size % PE64_THUNK_BYTES !== 0 ||
        locate(iatRva, section.size) !== section ||
        (section.characteristics & IMAGE_SCN_MEM_WRITE) === 0
      )
        return false;
      let terminated = false;
      for (let offset = 0; offset < section.size; offset += PE64_THUNK_BYTES) {
        const address = thunkAt(iatRva + offset, !terminated);
        if (address === undefined) return false;
        if (terminated) {
          if (address !== 0n) return false;
          continue;
        }
        const name = thunkAt(namesRva + offset, false);
        if (name === undefined || (name === 0n) !== (address === 0n))
          return false;
        if (name === 0n) terminated = true;
        else if (!validImportName(name)) return false;
      }
      return terminated;
    }
    if (
      architecture !== "arm64" ||
      section.name !== ".data" ||
      (section.characteristics & IMAGE_SCN_MEM_WRITE) === 0
    )
      return false;
    const sectionEndRva = section.virtual_address + section.size;
    for (
      let offset = 0;
      iatRva + offset + PE64_THUNK_BYTES <= sectionEndRva;
      offset += PE64_THUNK_BYTES
    ) {
      if (locate(iatRva + offset, PE64_THUNK_BYTES) !== section) return false;
      const address = thunkAt(iatRva + offset, true);
      const name = thunkAt(namesRva + offset, false);
      if (
        address === undefined ||
        name === undefined ||
        (name === 0n) !== (address === 0n)
      )
        return false;
      if (name === 0n) return offset > 0;
      if (!validImportName(name)) return false;
    }
    return false;
  };
  const readableName = (rva: number, prefixBytes = 0): boolean => {
    const section = locate(rva, prefixBytes + 1);
    if (
      section === undefined ||
      (section.characteristics & IMAGE_SCN_MEM_READ) === 0
    )
      return false;
    const start = section.offset + rva - section.virtual_address + prefixBytes;
    return bytes.subarray(start, section.offset + section.size).indexOf(0) > 0;
  };
  const validImportName = (thunk: bigint): boolean =>
    (thunk & PE64_IMPORT_BY_ORDINAL) !== 0n
      ? (thunk & ~(PE64_IMPORT_BY_ORDINAL | 0xffffn)) === 0n
      : thunk <= 0x7fff_ffffn && readableName(Number(thunk), 2);
  const writableModuleHandle = (rva: number): boolean => {
    // The loader may keep its initially zero handle in zero-filled image data.
    const section = locate(rva, PE64_THUNK_BYTES, "image");
    if (
      section === undefined ||
      (section.characteristics & IMAGE_SCN_MEM_WRITE) === 0
    )
      return false;
    const offset = rva - section.virtual_address;
    const backedBytes = Math.min(
      PE64_THUNK_BYTES,
      Math.max(0, section.size - offset),
    );
    const start = section.offset + offset;
    // The helper treats a nonzero slot as an already-loaded HMODULE.
    // An unbacked image tail is zero-filled by the loader.
    return bytes
      .subarray(start, start + backedBytes)
      .every((byte) => byte === 0);
  };
  const isNullDescriptor = (offset: number) =>
    bytes
      .subarray(offset, offset + DELAY_DESCRIPTOR_BYTES)
      .every((byte) => byte === 0);
  const end = start + directory.size;
  for (
    let descriptor = start;
    descriptor < end;
    descriptor += DELAY_DESCRIPTOR_BYTES
  ) {
    const attributes = reader.u32(descriptor);
    const nameRva = reader.u32(descriptor + 4);
    const moduleHandleRva = reader.u32(descriptor + 8);
    const iatRva = reader.u32(descriptor + 12);
    const namesRva = reader.u32(descriptor + 16);
    if (descriptor > start && isNullDescriptor(descriptor))
      return ok(undefined);
    if (
      descriptor !== start ||
      attributes !== 1 ||
      nameRva === 0 ||
      iatRva === 0 ||
      namesRva === 0
    )
      return fail("has an invalid RVA-based delay-import descriptor");
    // GNU dlltool emits no bound/unload tables or bound timestamp.
    if (
      reader.u32(descriptor + 20) !== 0 ||
      reader.u32(descriptor + 24) !== 0 ||
      reader.u32(descriptor + 28) !== 0
    )
      return fail("has unsupported bound/unload/timestamp delay-import fields");
    if (!writableIat(iatRva, namesRva))
      return fail(
        "has a delay-import address table outside writable PE data or inconsistent with its name table; check the MinGW linker",
      );
    if (!readableName(nameRva))
      return fail("has an unreadable or unterminated delay-import DLL name");
    if (moduleHandleRva === 0 || !writableModuleHandle(moduleHandleRva))
      return fail(
        "has a delay-import module handle outside writable PE data or with a nonzero initial value",
      );
  }
  // GNU ld places the null descriptor immediately after the advertised size.
  // Require the complete descriptor to remain mapped in the same section.
  if (
    locate(directory.address, directory.size + DELAY_DESCRIPTOR_BYTES) ===
      owner &&
    isNullDescriptor(end)
  )
    return ok(undefined);
  return fail("has an unterminated delay-import directory");
};

/** Produce metadata only for a Windows x64 PE32+ artifact. */
export const createWindowsNativeManifest = (
  packageVersion: string,
  bytes: Buffer,
): Result<WindowsNativeManifest, WindowsNativeArtifactError> => {
  const valid = validateWindowsPeArtifact(
    bytes,
    WINDOWS_NATIVE_ARTIFACT.architecture,
  );
  if (!valid.ok) return valid;
  return parseWindowsNativeManifest(
    {
      ...WINDOWS_NATIVE_ARTIFACT,
      packageVersion,
      artifactSha256: sha256Hex(bytes),
    },
    packageVersion,
  );
};
