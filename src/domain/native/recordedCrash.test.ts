import { describe, expect, it } from "vitest";
import {
  inspectRecordedCrashInputSchema,
  recordedCrashSchema,
  type RecordedCrash,
} from "./recordedCrash.js";
import {
  recordedCrashDebuggerFixture,
  recordedCrashFixture,
  recordedCrashSignalFixture,
} from "../../../tests/fixtures/binaryDiagnostics/recordedCrash.js";

const INTERPRETATION =
  "Each supported raw note requires exactly one corresponding interpretation.";
const REGISTER_RANGE = "Register source exceeds its descriptor.";
const REGISTER_SET =
  "Each recorded thread requires every supported register exactly once.";

it("preserves high uint64 registers and historical thread identity", () => {
  const value = recordedCrashSchema.parse(recordedCrashFixture());
  expect(
    value.threads[0]?.registers.find(({ name }) => name === "rdi")?.value,
  ).toBe("0x1122334455667788");
  expect(value.live_process_identity).toBe("unknown");
  expect(
    inspectRecordedCrashInputSchema.parse({ path: "/selected.core" })
      .include_debugger_context,
  ).toBe(false);
});

it("preserves a short zero-filled note-segment tail", () => {
  const value = recordedCrashSignalFixture();
  value.segments = value.segments.map((segment) => ({
    ...segment,
    file_size: "0x19b",
  }));
  value.note_padding.push({
    segment_index: 0,
    location: { offset: "0x218", bytes: "0x3" },
    bytes_base64: "AAAA",
  });
  expect(recordedCrashSchema.safeParse(value).success).toBe(true);
});

const appendNote = (value: RecordedCrash, index: 0 | 1): void => {
  value.notes.push({ ...value.notes[index]!, index: 2 });
  if (index === 0) value.threads.push({ ...value.threads[0]!, note_index: 2 });
  else value.signals.push({ ...value.signals[0]!, note_index: 2 });
};
const keepThreadNote = (value: RecordedCrash): void => {
  value.notes.pop();
  value.signals = [];
};
const mapping = (
  change: Partial<
    ReturnType<typeof recordedCrashDebuggerFixture>["maps"][number]
  >,
) => {
  const context = recordedCrashDebuggerFixture();
  return {
    ...context,
    maps: context.maps.map((map) => ({ ...map, ...change })),
  };
};

it.each<[string, (value: RecordedCrash) => void, string[]]>([
  [
    "a numeric segment type that differs from its identity",
    (value) => void (value.segments[0]!.type = 5),
    ["Numeric segment type differs from its source identity."],
  ],
  [
    "a segment header outside the artifact",
    (value) => void (value.segments[0]!.header_location.offset = "0x400"),
    ["Invalid original segment identity or header range."],
  ],
  [
    "a segment outside the artifact",
    (value) => void (value.artifact.bytes = 120),
    ["Recorded segment exceeds artifact bytes."],
  ],
  [
    "a load segment with more file bytes than memory",
    (value) => {
      value.segments.push({
        ...value.segments[0]!,
        index: 1,
        type: "PT_LOAD",
        type_id: 1,
        file_size: "0x2",
        memory_size: "0x1",
      });
    },
    ["Recorded PT_LOAD file size exceeds memory size."],
  ],
  [
    "a note out of order",
    (value) => void (value.notes[1]!.index = 2),
    ["Invalid original note identity or segment reference.", INTERPRETATION],
  ],
  [
    "a relabelled note owner",
    (value) => void (value.notes[0]!.owner_display = "OTHER"),
    ["Note owner display differs from its retained bytes."],
  ],
  [
    "a foreign note owner shown as CORE",
    (value) => {
      value.notes[0]!.owner_bytes_base64 =
        Buffer.from("EVIL\0").toString("base64");
    },
    [
      "Note owner display differs from its retained bytes.",
      "Uninterpreted note owners must retain their numeric type identity.",
      INTERPRETATION,
      "Thread references a different note kind.",
    ],
  ],
  [
    "a signal read from a foreign owner's note",
    (value) => {
      const note = value.notes[1]!;
      note.owner_bytes_base64 = Buffer.from("EVIL\0").toString("base64");
      note.owner_display = "EVIL";
      note.type = note.type_id;
    },
    [INTERPRETATION, "Signal references a different note kind."],
  ],
  [
    "a numeric note type that differs from its identity",
    (value) => void (value.notes[0]!.type = 2),
    ["Numeric note type differs from its source identity."],
  ],
  [
    "a shortened descriptor",
    (value) => void (value.notes[0]!.descriptor_bytes_base64 = "AA=="),
    ["Raw note lengths differ from their source ranges."],
  ],
  [
    "a descriptor outside its note",
    (value) => void (value.notes[1]!.descriptor_location.offset = "0x80"),
    [
      "Recorded note layout differs from its aligned header/owner/descriptor ranges.",
      "Note source ranges exceed their recorded segment.",
    ],
  ],
  [
    "a repeated thread note",
    (value) => appendNote(value, 0),
    [
      "Physical recorded note/padding ranges overlap or repeat.",
      "Recorded note/padding ranges leave a gap or overlap in their segment.",
    ],
  ],
  [
    "a repeated signal note",
    (value) => appendNote(value, 1),
    [
      "Physical recorded note/padding ranges overlap or repeat.",
      "Recorded note/padding ranges leave a gap or overlap in their segment.",
    ],
  ],
  [
    "an omitted note",
    keepThreadNote,
    ["Recorded note/padding ranges do not completely cover their segment."],
  ],
  [
    "a note stretched over its neighbour",
    (value) => {
      keepThreadNote(value);
      value.notes[0]!.location.bytes = "0x198";
    },
    [
      "Recorded note layout differs from its aligned header/owner/descriptor ranges.",
    ],
  ],
  [
    "padding in place of a note",
    (value) => {
      keepThreadNote(value);
      value.note_padding.push({
        segment_index: 0,
        location: { offset: "0x1e4", bytes: "0x34" },
        bytes_base64: Buffer.alloc(52).toString("base64"),
      });
    },
    ["Recorded note padding must be a short zero-filled segment tail."],
  ],
  [
    "padding outside any note segment",
    (value) => {
      value.note_padding.push({
        segment_index: 1,
        location: { offset: "0x20c", bytes: "0x1" },
        bytes_base64: "AA==",
      });
    },
    [
      "Recorded note padding must be a short zero-filled segment tail.",
      "Physical recorded note/padding ranges overlap or repeat.",
      "Invalid recorded note padding range.",
    ],
  ],
  ["a missing thread", (value) => void (value.threads = []), [INTERPRETATION]],
  [
    "a repeated thread",
    (value) => void value.threads.push(value.threads[0]!),
    [INTERPRETATION],
  ],
  ["a missing signal", (value) => void (value.signals = []), [INTERPRETATION]],
  [
    "a repeated signal",
    (value) => void value.signals.push(value.signals[0]!),
    [INTERPRETATION],
  ],
  [
    "a thread read from the signal note",
    (value) => void (value.threads[0]!.note_index = 1),
    ["Thread references a different note kind."],
  ],
  [
    "a signal read from the thread note",
    (value) => void (value.signals[0]!.note_index = 0),
    ["Signal references a different note kind."],
  ],
  [
    "a missing register",
    (value) => void value.threads[0]!.registers.shift(),
    [REGISTER_SET],
  ],
  [
    "an unknown register",
    (value) => void (value.threads[0]!.registers[14]!.name = "unrecognized"),
    [REGISTER_SET],
  ],
  [
    "a register named twice",
    (value) => void (value.threads[0]!.registers[14]!.name = "r15"),
    [REGISTER_SET],
  ],
  [
    "a register outside its descriptor",
    (value) =>
      void (value.threads[0]!.registers[14]!.location.offset = "0x1e4"),
    [REGISTER_RANGE],
  ],
  [
    "a 4-byte register",
    (value) => void (value.threads[0]!.registers[14]!.location.bytes = "0x4"),
    [REGISTER_RANGE],
  ],
  [
    "a fault address on another signal",
    (value) => void (value.signals[0]!.number = 6),
    ["Signal union meaning does not match recorded SIGSEGV code."],
  ],
  [
    "a mapping that ends before it starts",
    (value) => {
      value.debugger = mapping({ end: "0xfff" });
    },
    ["Debugger mapping end precedes its start."],
  ],
  [
    "permissions for unreported flags",
    (value) => {
      value.debugger = mapping({
        permissions: { read: false, write: false, execute: false },
      });
    },
    ["Unreported or unfamiliar map flags require unknown permissions."],
  ],
  [
    "permissions that differ from their flags",
    (value) => {
      value.debugger = mapping({
        reported_flags: 4,
        permissions: { read: false, write: false, execute: false },
      });
    },
    ["Mapping permissions differ from reported flags."],
  ],
])("rejects %s", (_name, change, messages) => {
  const value = recordedCrashSignalFixture();
  expect(recordedCrashSchema.safeParse(value).success).toBe(true);
  change(value);
  expect(
    recordedCrashSchema
      .safeParse(value)
      .error?.issues.map(({ message }) => message),
  ).toEqual(messages);
});

it("rejects a register value that JSON numbers cannot hold", () => {
  const value = recordedCrashFixture();
  Object.assign(value.threads[0]!.registers[14]!, { value: 9007199254740992 });
  expect(recordedCrashSchema.safeParse(value).error?.issues).toMatchObject([
    { code: "invalid_type", path: ["threads", 0, "registers", 14, "value"] },
  ]);
});

it("accepts unknown permissions for unreported mapping flags", () => {
  const value = recordedCrashFixture();
  value.debugger = recordedCrashDebuggerFixture();
  expect(recordedCrashSchema.safeParse(value).success).toBe(true);
});

describe("recorded AArch64 core profile", () => {
  it("accepts the complete AArch64 register window in ABI order", () => {
    const value = recordedCrashSchema.parse(
      recordedCrashFixture("/selected/aarch64.core", "aarch64-little-endian"),
    );
    expect(value.architecture).toBe("aarch64-little-endian");
    const registers = value.threads[0]?.registers ?? [];
    expect(registers.map(({ name }) => name)).toEqual([
      ...Array.from({ length: 31 }, (_, index) => `x${String(index)}`),
      "sp",
      "pc",
      "pstate",
    ]);
    expect(registers[14]?.value).toBe("0x1122334455667788");
    expect(registers.every(({ location }) => location.bytes === "0x8")).toBe(
      true,
    );
  });

  it("keeps the AArch64 note ranges inside their recorded segment", () => {
    const value = recordedCrashSchema.parse(
      recordedCrashSignalFixture(undefined, "aarch64-little-endian"),
    );
    const note = value.notes[0];
    const segment = value.segments[0];
    if (note === undefined || segment === undefined)
      throw new Error("Expected recorded notes");
    expect(
      BigInt(note.location.offset) + BigInt(note.location.bytes),
    ).toBeLessThanOrEqual(BigInt(segment.offset) + BigInt(segment.file_size));
    expect(value.signals[0]?.fault_address).toBe("0x1122334455667788");
  });

  it.each<[string, (value: RecordedCrash) => void, string]>([
    [
      "an amd64 register name inside an AArch64 window",
      (value) => void (value.threads[0]!.registers[0]!.name = "rax"),
      REGISTER_SET,
    ],
    [
      "the amd64 register count",
      (value) => void (value.threads[0]!.registers.length = 27),
      REGISTER_SET,
    ],
    [
      "a 4-byte AArch64 register source",
      (value) => void (value.threads[0]!.registers[0]!.location.bytes = "0x4"),
      REGISTER_RANGE,
    ],
  ])("rejects %s", (_name, change, message) => {
    const value = recordedCrashFixture(
      "/selected/aarch64.core",
      "aarch64-little-endian",
    );
    change(value);
    expect(recordedCrashSchema.safeParse(value).error?.issues).toMatchObject([
      { message },
    ]);
  });

  it("rejects an architecture outside the interpreted profiles", () => {
    const value = recordedCrashFixture();
    expect(
      recordedCrashSchema.safeParse({
        ...value,
        architecture: "arm-little-endian",
      }).success,
    ).toBe(false);
  });
});
