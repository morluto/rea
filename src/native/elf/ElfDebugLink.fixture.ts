import { concatBytes as concat } from "../../../tests/fixtures/bufferConcat.js";
import {
  elfSectionTableFixture,
  type ElfFixtureSection,
} from "./ElfSectionTable.fixture.js";
import { gnuBuildIdNote } from "./ElfNotes.fixture.js";

export const FIXTURE_BUILD_ID_HEX = "0123456789abcdef0123456789abcdef01234567";

export const FIXTURE_DEBUG_NAME = "prog.debug";

export const XZ_DEBUGDATA_STUB = Buffer.from([
  0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x01, 0x02,
]);

export const debuglinkSection = (
  name: string,
  crc: number,
  little: boolean,
): Buffer => {
  const encoded = Buffer.from(`${name}\0`, "latin1");
  const crcOffset = (encoded.length + 3) & ~3;
  const bytes = Buffer.alloc(crcOffset + 4);
  encoded.copy(bytes, 0);
  if (little) bytes.writeUInt32LE(crc >>> 0, crcOffset);
  else bytes.writeUInt32BE(crc >>> 0, crcOffset);
  return bytes;
};

export const debugaltlinkSection = (name: string, buildId: Buffer): Buffer =>
  concat(Buffer.from(`${name}\0`, "latin1"), buildId);

export interface ElfDebugLinkFixtureOptions {
  readonly bits?: 32 | 64;
  readonly little?: boolean;
  readonly type?: number;
  readonly machine?: number;
  readonly debuglink?: Buffer | null;
  readonly debugaltlink?: Buffer | null;
  readonly debugdata?: Buffer | null;
  readonly notes?: Buffer | null;
  readonly debugInfo?: Buffer | null;
  readonly zdebugInfo?: boolean;
  readonly symtab?: Buffer | null;
  readonly sectionNames?: boolean;
  readonly debuglinkFlags?: number;
  readonly debuglinkType?: number;
  readonly repeatDebuglink?: boolean;
}

export const elfDebugLinkFixture = (
  options: ElfDebugLinkFixtureOptions = {},
): Buffer => {
  const bits = options.bits ?? 64;
  const little = options.little ?? true;
  const chosen = (
    value: Buffer | null | undefined,
    fallback: () => Buffer,
  ): Buffer | null =>
    value === null ? null : value === undefined ? fallback() : value;
  const bodies: ElfFixtureSection[] = [];
  const add = (
    name: string,
    type: number,
    body: Buffer | null,
    flags = 0,
    align = 1,
  ): void => {
    if (body !== null) bodies.push({ name, type, body, flags, align });
  };
  add(
    ".note.gnu.build-id",
    7,
    chosen(options.notes, () => gnuBuildIdNote(FIXTURE_BUILD_ID_HEX, little)),
    0,
    4,
  );
  add(
    ".gnu_debuglink",
    options.debuglinkType ?? 1,
    chosen(options.debuglink, () =>
      debuglinkSection(FIXTURE_DEBUG_NAME, 0x12345678, little),
    ),
    options.debuglinkFlags ?? 0,
    1,
  );
  if (options.repeatDebuglink === true) {
    const first = bodies.find((section) => section.name === ".gnu_debuglink");
    if (first !== undefined)
      bodies.push({ ...first, body: Buffer.from(first.body) });
  }
  add(".gnu_debugaltlink", 1, options.debugaltlink ?? null);
  add(".gnu_debugdata", 1, options.debugdata ?? null);
  add(
    options.zdebugInfo === true ? ".zdebug_info" : ".debug_info",
    1,
    options.debugInfo ?? null,
  );
  add(".symtab", 1, options.symtab ?? null);
  return elfSectionTableFixture(bodies, {
    bits,
    little,
    type: options.type ?? 3,
    machine: options.machine ?? (bits === 64 ? 62 : 20),
    sectionNames: options.sectionNames !== false,
  });
};

export const elfDebugCandidateFixture = (
  options: {
    readonly bits?: 32 | 64;
    readonly little?: boolean;
    readonly machine?: number;
    readonly type?: number;
    readonly buildIdHex?: string | null;
    readonly debugInfo?: Buffer | null;
    readonly zdebugInfo?: boolean;
    readonly symtab?: Buffer | null;
  } = {},
): Buffer => {
  const little = options.little ?? true;
  const notes =
    options.buildIdHex === null
      ? null
      : gnuBuildIdNote(options.buildIdHex ?? FIXTURE_BUILD_ID_HEX, little);
  return elfDebugLinkFixture({
    ...(options.bits === undefined ? {} : { bits: options.bits }),
    little,
    ...(options.machine === undefined ? {} : { machine: options.machine }),
    ...(options.type === undefined ? {} : { type: options.type }),
    debuglink: null,
    notes,
    ...(options.zdebugInfo === true ? { zdebugInfo: true } : {}),
    debugInfo:
      options.debugInfo === undefined
        ? Buffer.from("debug-info", "latin1")
        : options.debugInfo,
    symtab:
      options.symtab === undefined ? Buffer.alloc(16, 0x11) : options.symtab,
  });
};
