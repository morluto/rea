import { createHash } from "node:crypto";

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

/** Node header release pinned by the Windows native build and source verifier. */
export const WINDOWS_NATIVE_NODE_VERSION = "22.19.0";

/** Native C++ and build-recipe inputs whose digest binds built artifacts to current sources. */
export const WINDOWS_NATIVE_SOURCE_FILES = [
  "native/windows/src/addon.cc",
  "native/windows/src/authority.hpp",
  "native/windows/src/filesystem.cc",
  "native/windows/src/handle_close.hpp",
  "native/windows/src/private_dacl.hpp",
  "native/windows/src/process.cc",
  "native/windows/src/process_identity.hpp",
  "native/windows/src/process_sample.cc",
  "native/windows/src/ui.cc",
  "scripts/build-windows-native.mjs",
] as const;

/** Native C++ and build-recipe inputs used when building the controlled inspection-failure fixture. */
export const WINDOWS_NATIVE_INSPECTION_FIXTURE_SOURCE_FILES = [
  "native/windows/src/addon.cc",
  "native/windows/src/authority.hpp",
  "tests/fixtures/windows-native-inspection-failure.cc",
  "native/windows/src/handle_close.hpp",
  "native/windows/src/private_dacl.hpp",
  "native/windows/src/process.cc",
  "native/windows/src/process_identity.hpp",
  "native/windows/src/process_sample.cc",
  "native/windows/src/ui.cc",
  "scripts/build-windows-native.mjs",
] as const;

/** Packaged artifact and PE machine for each admitted Windows architecture. */
export const WINDOWS_NATIVE_TARGETS = {
  x64: { artifact: "rea-windows-x64.node", machine: 0x8664 },
  arm64: { artifact: "rea-windows-arm64.node", machine: 0xaa64 },
} as const;
export type WindowsNativeArchitecture = keyof typeof WINDOWS_NATIVE_TARGETS;

/** Package-relative path to the bundled native addon for an admitted Windows architecture. */
export const windowsNativeArtifactRelativePath = (
  architecture: WindowsNativeArchitecture,
): string =>
  `native/windows/build/${WINDOWS_NATIVE_TARGETS[architecture].artifact}`;

export type WindowsNativeArtifactEntry<
  A extends WindowsNativeArchitecture = WindowsNativeArchitecture,
> = {
  readonly artifact: (typeof WINDOWS_NATIVE_TARGETS)[A]["artifact"];
  readonly artifactSha256: string;
};

export type WindowsNativeArtifactsMap = {
  readonly [A in WindowsNativeArchitecture]?: WindowsNativeArtifactEntry<A>;
};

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
  readonly sourceSha256?: string;
  readonly artifacts?: WindowsNativeArtifactsMap;
};

/** The packaged manifest or artifact bytes do not prove this package's addon. */
export class WindowsNativeArtifactError extends Error {
  readonly _tag = "WindowsNativeArtifactError" as const;
}

const isSha256Hex = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

const isWindowsNativeArchitecture = (
  value: unknown,
): value is WindowsNativeArchitecture =>
  typeof value === "string" && Object.hasOwn(WINDOWS_NATIVE_TARGETS, value);

/** Compute the source digest over pinned Node headers, native C++ inputs, and the build script. */
export const computeWindowsNativeSourceSha256 = (
  sources: Readonly<Record<string, Uint8Array>>,
  options: {
    readonly nodeVersion?: string;
    readonly inspectionFixture?: boolean;
  } = {},
): Result<string, WindowsNativeArtifactError> => {
  const nodeVersion = options.nodeVersion ?? WINDOWS_NATIVE_NODE_VERSION;
  const inspectionFixture = options.inspectionFixture === true;
  const paths = inspectionFixture
    ? WINDOWS_NATIVE_INSPECTION_FIXTURE_SOURCE_FILES
    : WINDOWS_NATIVE_SOURCE_FILES;
  const hash = createHash("sha256")
    .update(`node:${nodeVersion}\n`)
    .update(`fixture:${String(inspectionFixture)}\n`);
  for (const path of paths) {
    const bytes = sources[path];
    if (bytes === undefined)
      return err(
        new WindowsNativeArtifactError(
          `Missing Windows native build source input ${path}`,
        ),
      );
    hash.update(`${path.length}:${path}:${bytes.byteLength}:`);
    hash.update(bytes);
  }
  return ok(hash.digest("hex"));
};

const parseWindowsNativeArtifactsMap = (
  value: unknown,
): Result<WindowsNativeArtifactsMap, WindowsNativeArtifactError> => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid artifacts",
      ),
    );
  const raw = value as Record<string, unknown>;
  const parsed: {
    x64?: WindowsNativeArtifactEntry<"x64">;
    arm64?: WindowsNativeArtifactEntry<"arm64">;
  } = {};
  for (const key of Object.keys(raw)) {
    if (!isWindowsNativeArchitecture(key))
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has missing or unknown fields",
        ),
      );
    const entry = raw[key];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has an invalid artifacts",
        ),
      );
    const entryRecord = entry as Record<string, unknown>;
    const entryKeys = ["artifact", "artifactSha256"];
    if (
      Object.keys(entryRecord).length !== entryKeys.length ||
      entryKeys.some((entryKey) => !Object.hasOwn(entryRecord, entryKey))
    )
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has missing or unknown fields",
        ),
      );
    const expectedArtifact =
      key === "x64"
        ? WINDOWS_NATIVE_TARGETS.x64.artifact
        : WINDOWS_NATIVE_TARGETS.arm64.artifact;
    if (entryRecord.artifact !== expectedArtifact)
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has an invalid artifact",
        ),
      );
    if (!isSha256Hex(entryRecord.artifactSha256))
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has an invalid artifactSha256",
        ),
      );
    if (key === "x64")
      parsed.x64 = {
        artifact: WINDOWS_NATIVE_TARGETS.x64.artifact,
        artifactSha256: entryRecord.artifactSha256,
      };
    else
      parsed.arm64 = {
        artifact: WINDOWS_NATIVE_TARGETS.arm64.artifact,
        artifactSha256: entryRecord.artifactSha256,
      };
  }
  return ok(parsed);
};

/** Parse the exact package manifest before acquiring or loading its artifact. */
export const parseWindowsNativeManifest = (
  value: unknown,
  packageVersion: string,
  architecture?: WindowsNativeArchitecture,
): Result<WindowsNativeManifest, WindowsNativeArtifactError> => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest must be an object",
      ),
    );
  const manifest = value as Record<string, unknown>;
  const requiredKeys = [
    "packageVersion",
    ...Object.keys(WINDOWS_NATIVE_ARTIFACT),
    "artifactSha256",
  ];
  const allowedKeys = new Set([...requiredKeys, "sourceSha256", "artifacts"]);
  if (
    requiredKeys.some((key) => !Object.hasOwn(manifest, key)) ||
    Object.keys(manifest).some((key) => !allowedKeys.has(key))
  )
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has missing or unknown fields",
      ),
    );
  for (const key of ["platform", "abiVersion", "nodeApiVersion"] as const)
    if (manifest[key] !== WINDOWS_NATIVE_ARTIFACT[key])
      return err(
        new WindowsNativeArtifactError(
          `Windows native artifact manifest has an invalid ${key}`,
        ),
      );
  if (!isWindowsNativeArchitecture(manifest.architecture))
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid architecture",
      ),
    );
  const topLevelArch = manifest.architecture;
  const topLevelContract = windowsNativeArtifactFor(topLevelArch);
  if (manifest.artifact !== topLevelContract.artifact)
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid artifact",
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
  if (!isSha256Hex(manifest.artifactSha256))
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid artifactSha256",
      ),
    );
  let sourceSha256: string | undefined;
  if (Object.hasOwn(manifest, "sourceSha256")) {
    if (!isSha256Hex(manifest.sourceSha256))
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has an invalid sourceSha256",
        ),
      );
    sourceSha256 = manifest.sourceSha256;
  }
  let artifacts: WindowsNativeArtifactsMap | undefined;
  if (Object.hasOwn(manifest, "artifacts")) {
    const parsedArtifacts = parseWindowsNativeArtifactsMap(manifest.artifacts);
    if (!parsedArtifacts.ok) return parsedArtifacts;
    const primary = parsedArtifacts.value[topLevelArch];
    if (
      primary === undefined ||
      primary.artifact !== manifest.artifact ||
      primary.artifactSha256 !== manifest.artifactSha256
    )
      return err(
        new WindowsNativeArtifactError(
          "Windows native manifest artifacts table does not match top-level metadata",
        ),
      );
    artifacts = parsedArtifacts.value;
  }
  if (manifest.packageVersion !== packageVersion)
    return err(
      new WindowsNativeArtifactError(
        `Windows native artifact belongs to another REA version: its manifest declares packageVersion ${JSON.stringify(manifest.packageVersion)} and this REA package is ${JSON.stringify(packageVersion)}`,
      ),
    );
  const selectedArch = architecture ?? topLevelArch;
  if (artifacts === undefined) {
    if (selectedArch !== topLevelArch)
      return err(
        new WindowsNativeArtifactError(
          "Windows native artifact manifest has an invalid architecture",
        ),
      );
    return ok({
      ...topLevelContract,
      packageVersion: manifest.packageVersion,
      artifactSha256: manifest.artifactSha256,
      ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    });
  }
  const selectedEntry = artifacts[selectedArch];
  if (selectedEntry === undefined)
    return err(
      new WindowsNativeArtifactError(
        "Windows native artifact manifest has an invalid architecture",
      ),
    );
  return ok({
    ...windowsNativeArtifactFor(selectedArch),
    packageVersion: manifest.packageVersion,
    artifactSha256: selectedEntry.artifactSha256,
    ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    artifacts,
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

export interface CreateWindowsNativeManifestOptions {
  readonly architecture?: WindowsNativeArchitecture | undefined;
  readonly sourceSha256?: string | undefined;
  readonly preservedArtifacts?: WindowsNativeArtifactsMap | undefined;
  readonly includeArtifactsTable?: boolean | undefined;
}

/** Produce metadata for a Windows x64 or arm64 PE32+ artifact. */
export const createWindowsNativeManifest = (
  packageVersion: string,
  bytes: Buffer,
  options: CreateWindowsNativeManifestOptions = {},
): Result<WindowsNativeManifest, WindowsNativeArtifactError> => {
  const architecture =
    options.architecture ?? WINDOWS_NATIVE_ARTIFACT.architecture;
  const valid = validateWindowsPeArtifact(bytes, architecture);
  if (!valid.ok) return valid;
  const contract = windowsNativeArtifactFor(architecture);
  const artifactSha256 = sha256Hex(bytes);
  const currentEntry = {
    artifact: contract.artifact,
    artifactSha256,
  };
  const includeArtifacts =
    options.includeArtifactsTable === true ||
    options.preservedArtifacts !== undefined;
  const artifacts: WindowsNativeArtifactsMap | undefined = includeArtifacts
    ? {
        ...options.preservedArtifacts,
        ...(architecture === "x64"
          ? { x64: currentEntry as WindowsNativeArtifactEntry<"x64"> }
          : { arm64: currentEntry as WindowsNativeArtifactEntry<"arm64"> }),
      }
    : undefined;
  return parseWindowsNativeManifest(
    {
      ...contract,
      packageVersion,
      artifactSha256,
      ...(options.sourceSha256 === undefined
        ? {}
        : { sourceSha256: options.sourceSha256 }),
      ...(artifacts === undefined ? {} : { artifacts }),
    },
    packageVersion,
    architecture,
  );
};
