import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import { machoWordReader } from "../../domain/apple/machoLoadCommands.js";
import type { MachoLoadCommandVisit } from "../../domain/apple/machoImage.js";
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

/** Decode provenance payloads during the format owner's single command walk. */
export const createMachoBuildVersionReader = (
  sink: ProvenanceFindingSink,
): {
  readonly visit: (command: MachoLoadCommandVisit) => void;
  readonly finish: () => ProvenanceStatus;
} => {
  let found = false;
  let failure: string | undefined;
  return {
    visit: ({ command, size, body, littleEndian, fileOffset, cpuType }) => {
      const reader = machoWordReader(body, littleEndian);
      const u32: Read32 = (at) => reader.u32(at - fileOffset);
      try {
        if (command === LC.BUILD_VERSION) {
          if (size < 24)
            throw malformedInput("macho", "LC_BUILD_VERSION is too short.", {
              offset: fileOffset,
            });
          readBuildVersion(fileOffset, size, u32, sink);
          found = true;
        }
        const versionMin = classifyMachoVersionMinCommand(command, size);
        if (versionMin !== null) {
          if (versionMin.kind !== "exact")
            throw malformedInput("macho", "Invalid version-min command size.", {
              offset: fileOffset,
            });
          const platform = legacyMachoPlatform(versionMin.platform, cpuType);
          readVersionMin(
            fileOffset,
            PLATFORMS[platform] ?? `platform ${String(platform)}`,
            u32,
            sink,
          );
          found = true;
        }
      } catch (cause: unknown) {
        // A malformed payload must not abort the shared framing walk or hide readable siblings.
        failure ??= errorMessage(cause);
      }
    },
    finish: () =>
      provenanceStatus(
        "macho_build_version",
        failure !== undefined ? "malformed" : found ? "read" : "absent",
        failure ?? null,
      ),
  };
};
