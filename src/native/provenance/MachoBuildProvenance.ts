import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  machoWordReader,
  readMachoHeaderDeclarations,
} from "../../domain/apple/machoLoadCommands.js";
import {
  classifyMachoVersionMinCommand,
  legacyMachoPlatform,
} from "../../domain/apple/machoPlatform.js";
import { malformedInput } from "../../domain/parseFailure.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import {
  provenanceStatus,
  type ProvenanceFindingSink,
  type ProvenanceStatus,
} from "./ProvenanceFindingSink.js";

const PLATFORMS: Readonly<Record<number, string>> = {
  1: "macOS",
  2: "iOS",
  3: "tvOS",
  4: "watchOS",
  5: "bridgeOS",
  6: "Mac Catalyst",
  7: "iOS Simulator",
  8: "tvOS Simulator",
  9: "watchOS Simulator",
  10: "DriverKit",
  11: "visionOS",
  12: "visionOS Simulator",
};
const TOOLS: Readonly<Record<number, string>> = {
  1: "clang",
  2: "swift",
  3: "ld",
  4: "lld",
  1024: "Metal",
  1025: "AIR LLD",
  1026: "AIR Metal",
  1027: "AIR Metal Library",
};

/** Mach-O packs X.Y.Z as xxxx.yy.zz nibbles of one 32-bit word. */
export const machoPackedVersion = (value: number): string =>
  `${String(value >>> 16)}.${String((value >>> 8) & 0xff)}.${String(value & 0xff)}`;

type Read32 = (at: number) => number;

/** One LC_BUILD_VERSION; throws when its tool list overruns the command. */
const readBuildVersion = (
  at: number,
  size: number,
  u32: Read32,
  sink: ProvenanceFindingSink,
): void => {
  const target = (
    name: string,
    value: string,
    meaning: string | null,
    offset: number,
  ) =>
    sink.add({
      kind: "target_attribute",
      source: "macho_build_version",
      name,
      version: null,
      value,
      meaning,
      confidence: "observed",
      basis: "Mach-O LC_BUILD_VERSION",
      location: { offset, bytes: 4 },
    });
  const platform = u32(at + 8);
  target("platform", String(platform), PLATFORMS[platform] ?? null, at + 8);
  target("minos", machoPackedVersion(u32(at + 12)), null, at + 12);
  target("sdk", machoPackedVersion(u32(at + 16)), null, at + 16);
  const tools = u32(at + 20);
  if (24 + tools * 8 > size)
    throw malformedInput(
      "macho",
      "LC_BUILD_VERSION declares more tools than it holds.",
      { offset: at + 20 },
    );
  for (let index = 0; index < tools; index += 1) {
    const entry = at + 24 + index * 8;
    const id = u32(entry);
    const name = TOOLS[id] ?? `tool ${String(id)}`;
    const version = machoPackedVersion(u32(entry + 4));
    sink.add({
      kind: id === 3 || id === 4 ? "linker" : "compiler",
      source: "macho_build_version",
      name,
      version,
      value: `${name} ${version}`,
      meaning: null,
      confidence: "observed",
      basis: "Mach-O LC_BUILD_VERSION build_tool_version",
      location: { offset: entry, bytes: 8 },
    });
  }
};

const readVersionMin = (
  at: number,
  platform: string,
  u32: Read32,
  sink: ProvenanceFindingSink,
): void =>
  sink.add({
    kind: "target_attribute",
    source: "macho_build_version",
    name: `${platform} minimum version`,
    version: null,
    value: `${machoPackedVersion(u32(at + 8))} (sdk ${machoPackedVersion(u32(at + 12))})`,
    meaning: null,
    confidence: "observed",
    basis: "Mach-O LC_VERSION_MIN_* load command",
    location: { offset: at + 8, bytes: 8 },
  });

/** LC_BUILD_VERSION and LC_VERSION_MIN_* of a thin Mach-O image. */
export const readMachoBuildVersion = (
  bytes: Buffer,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  const malformed = (note: string) =>
    provenanceStatus("macho_build_version", "malformed", note);
  const declared = readMachoHeaderDeclarations(bytes, bytes.length);
  if (!declared.ok) return malformed(declared.error);
  if (declared.value === null)
    return provenanceStatus("macho_build_version", "not_applicable");
  const { headerSize, littleEndian, commandCount: count } = declared.value;
  const reader = machoWordReader(bytes, littleEndian);
  const u32: Read32 = (at) => reader.u32(at);
  const commandsEnd = headerSize + declared.value.commandBytes;
  if (commandsEnd > bytes.length)
    return malformed("Load commands run past the end of the file.");
  let at = headerSize;
  let found = false;
  try {
    for (let index = 0; index < count; index += 1) {
      if (at + 8 > commandsEnd)
        return malformed(`Load command ${String(index)} is truncated.`);
      const command = u32(at);
      const size = u32(at + 4);
      if (size < 8 || at + size > commandsEnd)
        return malformed(
          `Load command ${String(index)} declares size ${String(size)}.`,
        );
      // The shared Mach-O size rules: LC_BUILD_VERSION needs its 24-byte
      // fixed part, and a version-min command is exactly 16 bytes.
      if (command === LC.BUILD_VERSION) {
        if (size < 24)
          return malformed(
            `Load command ${String(index)} is too short for LC_BUILD_VERSION.`,
          );
        readBuildVersion(at, size, u32, sink);
        found = true;
      }
      const versionMin = classifyMachoVersionMinCommand(command, size);
      if (versionMin !== null) {
        if (versionMin.kind !== "exact")
          return malformed(
            `Load command ${String(index)} is ${versionMin.kind === "truncated" ? "too short" : "too long"} for a version-min command.`,
          );
        // An x86 or x86_64 image with a phone, TV or watch version-min
        // command targets that platform's simulator.
        const platform = legacyMachoPlatform(
          versionMin.platform,
          declared.value.identity.cpuType,
        );
        readVersionMin(
          at,
          PLATFORMS[platform] ?? `platform ${String(platform)}`,
          u32,
          sink,
        );
        found = true;
      }
      at += size;
    }
  } catch (cause: unknown) {
    return malformed(errorMessage(cause));
  }
  return provenanceStatus("macho_build_version", found ? "read" : "absent");
};
