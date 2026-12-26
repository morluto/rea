import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { cortexM0Fixture } from "../../tests/conformance/ghidra/cortexM.fixture.mjs";
import { attestGhidraRawBinaryLoadImage } from "./GhidraLoadImageValues.js";
import {
  fixtureRawBinaryLoadImage,
  fixtureRawBinaryLoadImageForArch,
} from "./GhidraRawBinaryLoadImage.fixture.js";
import {
  GHIDRA_RAW_ENTRY_CONTEXT,
  GHIDRA_VARIANT_LANGUAGES,
  GHIDRA_VARIANT_LIMITATIONS,
  ghidraRawBinaryLanguage,
  ghidraRawBinaryLimitations,
} from "./GhidraRawBinaryLanguage.js";
import {
  ARCHITECTURE_VARIANT_NAMES,
  ARCHITECTURE_VARIANTS,
} from "../domain/architectureVariant.js";
import type { RawBinaryLoad } from "../domain/binaryTargetTypes.js";
import {
  admittedRawLoad,
  rawLoadAtEntry,
} from "../domain/rawBinary.fixture.js";

type Fixture = ReturnType<typeof fixtureRawBinaryLoadImage>;

const attest = ({
  snapshot,
  target,
  observation,
}: {
  readonly snapshot: Parameters<typeof attestGhidraRawBinaryLoadImage>[0];
  readonly target: Parameters<typeof attestGhidraRawBinaryLoadImage>[1];
  readonly observation: Parameters<typeof attestGhidraRawBinaryLoadImage>[2];
}) => {
  const result = attestGhidraRawBinaryLoadImage(snapshot, target, observation);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const failedCheck = (name: string, facts: object = {}) =>
  expect.arrayContaining([
    expect.objectContaining({ name, matched: false, ...facts }),
  ]);

describe("raw-binary Ghidra language binding", () => {
  it("maps the big-endian m68k family to the default 68000 language", () => {
    expect(ghidraRawBinaryLanguage("m68k")).toEqual({
      languageId: "68000:BE:32:default",
      compilerSpecId: "default",
      defaultAddressSpace: "ram",
    });
  });
  it("maps 8051 to the big-endian MCS-51 language in the CODE space", () => {
    expect(ghidraRawBinaryLanguage("8051")).toEqual({
      languageId: "8051:BE:16:default",
      compilerSpecId: "default",
      defaultAddressSpace: "CODE",
    });
  });
  it("maps the admitted little-endian families to generic languages", () => {
    expect(ghidraRawBinaryLanguage("riscv32")).toEqual({
      languageId: "RISCV:LE:32:default",
      compilerSpecId: "gcc",
      defaultAddressSpace: "ram",
    });
    expect(ghidraRawBinaryLanguage("x86")).toEqual({
      languageId: "x86:LE:32:default",
      compilerSpecId: "gcc",
      defaultAddressSpace: "ram",
    });
    expect(ghidraRawBinaryLanguage("x86_64")).toEqual({
      languageId: "x86:LE:64:default",
      compilerSpecId: "gcc",
      defaultAddressSpace: "ram",
    });
    expect(ghidraRawBinaryLanguage("arm")).toEqual({
      languageId: "ARM:LE:32:v7",
      compilerSpecId: "default",
      defaultAddressSpace: "ram",
    });
    expect(ghidraRawBinaryLanguage("arm64")).toEqual({
      languageId: "AARCH64:LE:64:v8A",
      compilerSpecId: "default",
      defaultAddressSpace: "ram",
    });
  });
});

describe("raw-binary variant Ghidra binding", () => {
  it.each(ARCHITECTURE_VARIANT_NAMES)(
    "binds %s to its little-endian ARM decoder and Thumb entry context",
    (variant) => {
      const row = ARCHITECTURE_VARIANTS[variant];
      expect(ghidraRawBinaryLanguage(row.architecture, variant)).toEqual({
        languageId: GHIDRA_VARIANT_LANGUAGES[variant],
        compilerSpecId: "default",
        defaultAddressSpace: "ram",
      });
      expect(GHIDRA_VARIANT_LANGUAGES[variant]).toMatch(/^ARM:LE:32:/u);
      expect(GHIDRA_RAW_ENTRY_CONTEXT[row.isaMode]).toMatchObject({
        register: "TMode",
        value: "0x1",
      });
    },
  );
  it("keeps the generic ARM decoder when no variant is named", () => {
    expect(ghidraRawBinaryLanguage("arm").languageId).toBe("ARM:LE:32:v7");
  });
  it.each([
    ["riscv32", true],
    ["arm", false],
    ["8051", false],
  ] as const)(
    "warns that the %s calling convention is assumed: %s",
    (architecture, warns) => {
      const limitations = ghidraRawBinaryLimitations(
        rawLoadAtEntry("0x1000"),
        ghidraRawBinaryLanguage(architecture),
      );
      expect(limitations.some((text) => text.includes("ilp32d"))).toBe(warns);
    },
  );
  it.each(ARCHITECTURE_VARIANT_NAMES)(
    "reports Ghidra's low-overhead-loop flow only for armv8.1-m.main: %s",
    (variant) => {
      const loopFlow = (text: string) => text.includes("low-overhead-loop");
      expect(GHIDRA_VARIANT_LIMITATIONS[variant].some(loopFlow)).toBe(
        variant === "armv8.1-m.main",
      );
      const limitations = ghidraRawBinaryLimitations(
        admittedRawLoad({
          architecture: "arm",
          architectureVariant: variant,
          baseAddress: "0x8000000",
          entryPoint: "0x8000000",
          fileBytes: 4,
        }),
        ghidraRawBinaryLanguage("arm", variant),
      );
      expect(limitations).toEqual(
        expect.arrayContaining([...GHIDRA_VARIANT_LIMITATIONS[variant]]),
      );
      expect(limitations.some(loopFlow)).toBe(variant === "armv8.1-m.main");
    },
  );
});

describe("raw-binary mapped-block state", () => {
  it.each([
    ["6502", "6502:LE:16:default", "0x8001", "0x8004", "RAM", "ram"],
    ["8051", "8051:BE:16:default", "0x0", "0x3", "CODE", "ram"],
    ["m68k", "68000:BE:32:default", "0x1000", "0x1003", "ram", "RAM"],
  ] as const)(
    "requires the bound address space for %s observations",
    (architecture, language, entry, end, bound, other) => {
      for (const space of [bound, other]) {
        const f = fixtureRawBinaryLoadImage();
        const rawLoad = rawLoadAtEntry(entry);
        const target = {
          ...f.target,
          architecture,
          availableArchitectures: [architecture],
          rawLoad,
        };
        f.observation.language_id = language;
        f.observation.default_address_space = space;
        f.observation.entry_points = [rawLoad.entryPoint];
        Object.assign(f.observation.mappings[0]!, {
          start: rawLoad.baseAddress,
          end,
          address_space: space,
        });
        expect(attest({ ...f, target })).toMatchObject({
          status: space === bound ? "verified" : "mismatch",
          language_id: language,
          checks: expect.arrayContaining([
            expect.objectContaining({
              name: "default_address_space",
              expected: bound,
              observed: space,
              matched: space === bound,
            }),
          ]),
        });
      }
    },
  );
  it.each([
    ["initialized", false],
    ["loaded", false],
    ["overlay", true],
    ["address_space", "overlay"],
  ] as const)(
    "retains a mismatch when the file mapping declares %s=%s",
    (property, value) => {
      const f = fixtureRawBinaryLoadImage();
      const mapping = f.observation.mappings[0]!;
      Object.assign(mapping, { [property]: value });
      expect(attest(f)).toMatchObject({
        status: "mismatch",
        observations: f.observation,
        checks: expect.arrayContaining([
          expect.objectContaining({
            name: `mapping.${property}`,
            matched: false,
            observed: value,
          }),
        ]),
      });
    },
  );
  it("does not verify a foreign default address space even when its mapping agrees", () => {
    const f = fixtureRawBinaryLoadImage();
    f.observation.default_address_space = "foreign";
    const mapping = f.observation.mappings[0]!;
    mapping.address_space = "foreign";
    expect(attest(f)).toMatchObject({
      status: "mismatch",
      observations: f.observation,
      checks: failedCheck("default_address_space", { observed: "foreign" }),
    });
  });
});

describe("raw-binary independent load-image checks", () => {
  it("retains uninitialized language memory without treating it as file-backed bytes", () => {
    const f = fixtureRawBinaryLoadImage();
    const zeroPage = {
      block: "ZERO_PAGE",
      start: "0x0",
      end: "0xff",
      address_space: "ram",
      initialized: false,
      loaded: true,
      overlay: false,
      readable: true,
      writable: true,
      executable: false,
      length: 256,
      source_file_index: null,
      file_offset: null,
      sha256: null,
    };
    f.observation.mappings.unshift(zeroPage);
    expect(attest(f)).toMatchObject({
      status: "verified",
      observations: f.observation,
    });
    zeroPage.initialized = true;
    expect(attest(f)).toMatchObject({
      status: "mismatch",
      checks: failedCheck("initialized_unbacked_mappings"),
    });
  });

  it("keeps the complete load image of a load based at its caller entry", () => {
    const f = fixtureRawBinaryLoadImage();
    const result = attest(f);
    expect(
      createHash("sha256").update(JSON.stringify(result)).digest("hex"),
    ).toBe("22e87550552b7d26eb5547161f6d7b815ceab8e158642058ee4796bc3848f948");
  });
});

describe("raw-binary multi-architecture load-image checks", () => {
  it.each(["x86", "x86_64", "arm", "arm64"] as const)(
    "verifies mapped bytes across admitted CPU architecture %s",
    (architecture) => {
      const f = fixtureRawBinaryLoadImageForArch(architecture);
      const result = attest(f);
      const language = ghidraRawBinaryLanguage(architecture);
      expect(result).toMatchObject({
        status: "verified",
        format: "raw-binary",
        architecture,
        language_id: language.languageId,
        compiler_spec_id: language.compilerSpecId,
        base_address: f.target.rawLoad.baseAddress,
        file_bytes: f.snapshot.bytes,
        entry: { address: f.target.rawLoad.entryPoint, file_offset: 0 },
      });
      if (result.status !== "verified")
        throw new Error("Expected verified status");
      expect(result.checks.every((item) => item.matched)).toBe(true);
    },
  );
});

const RAW_BINARY_MISMATCH_CASES = [
  {
    label: "mapping.sha256",
    name: "mapping.sha256",
    mutate: (f: Fixture) => {
      f.observation.mappings[0]!.sha256 = "0".repeat(64);
    },
  },
  {
    label: "mapping.start",
    name: "mapping.start",
    mutate: (f: Fixture) => {
      f.observation.mappings[0]!.start = "0x0";
    },
  },
  {
    label: "mapping.end",
    name: "mapping.end",
    mutate: (f: Fixture) => {
      f.observation.mappings[0]!.end = "0x8000001";
    },
  },
  {
    label: "mapping.file_offset",
    name: "mapping.file_offset",
    mutate: (f: Fixture) => {
      f.observation.mappings[0]!.file_offset = 4;
    },
  },
  {
    label: "mapping.length",
    name: "mapping.length",
    mutate: (f: Fixture) => {
      f.observation.mappings[0]!.length = 100;
    },
  },
  {
    label: "mapping_count (none)",
    name: "mapping_count",
    mutate: (f: Fixture) => {
      f.observation.mappings = [];
    },
  },
  {
    label: "mapping_count (extra)",
    name: "mapping_count",
    mutate: (f: Fixture) => {
      const m = f.observation.mappings[0]!;
      f.observation.mappings = [m, { ...m, block: "ram2" }];
    },
  },
  {
    label: "modified_file_sha256",
    name: "modified_file_sha256",
    mutate: (f: Fixture) => {
      f.observation.source_files[0]!.modified_sha256 = "1".repeat(64);
    },
  },
  {
    label: "original_file_sha256",
    name: "original_file_sha256",
    mutate: (f: Fixture) => {
      f.observation.source_files[0]!.original_sha256 = "1".repeat(64);
    },
  },
  {
    label: "source_file_count",
    name: "source_file_count",
    mutate: (f: Fixture) => {
      f.observation.source_files = [];
    },
  },
  {
    label: "source_file_size",
    name: "source_file_size",
    mutate: (f: Fixture) => {
      f.observation.source_files[0]!.size = 9999;
    },
  },
  {
    label: "image_base",
    name: "image_base",
    mutate: (f: Fixture) => {
      f.observation.image_base = "0x1000";
    },
  },
  {
    label: "executable_format",
    name: "executable_format",
    mutate: (f: Fixture) => {
      f.observation.executable_format = "ELF";
    },
  },
  {
    label: "relocation_records",
    name: "relocation_records",
    mutate: (f: Fixture) => {
      f.observation.relocations = [
        {
          address: "0x8000000",
          segment: null,
          offset: null,
          status: "applied",
          type: 1,
          symbol: null,
          values: [],
          original_bytes_hex: "00000000",
          memory_bytes_hex: "1eff2fe1",
        },
      ];
    },
  },
] as const;

describe("raw-binary load-image invariant mismatch checks", () => {
  it.each(RAW_BINARY_MISMATCH_CASES)(
    "detects mismatch in $label check when raw-binary invariant is violated",
    ({ name, mutate }) => {
      const f = fixtureRawBinaryLoadImage();
      mutate(f);
      const result = attest(f);
      expect(result).toMatchObject({
        status: "mismatch",
        checks: failedCheck(name),
      });
    },
  );

  it.each(["x86", "x86_64", "arm", "arm64"] as const)(
    "detects language_id and compiler_spec_id drift for %s",
    (architecture) => {
      for (const drift of [
        {
          language_id:
            architecture === "x86" ? "ARM:LE:32:v7" : "x86:LE:32:default",
        },
        { compiler_spec_id: "drifted_cspec" },
      ]) {
        const f = fixtureRawBinaryLoadImageForArch(architecture);
        Object.assign(f.observation, drift);
        expect(attest(f)).toMatchObject({
          status: "mismatch",
          observations: f.observation,
          checks: failedCheck(Object.keys(drift)[0]!),
        });
      }
    },
  );
});

describe("raw-binary entry point and snapshot identity checks", () => {
  it("preserves additional language entries while requiring the caller entry", () => {
    const f = fixtureRawBinaryLoadImage();
    f.observation.entry_points = [
      "0x0",
      f.target.rawLoad.entryPoint,
      "0xffff0000",
    ];
    expect(attest(f)).toMatchObject({
      status: "verified",
      observations: f.observation,
    });
    f.observation.entry_points = ["0x0", "0xffff0000"];
    expect(attest(f)).toMatchObject({
      status: "mismatch",
      checks: failedCheck("entry_point", { observed: null }),
    });
  });
  it("rejects stale snapshot identity", () => {
    const f = fixtureRawBinaryLoadImage();
    expect(
      attestGhidraRawBinaryLoadImage(
        f.snapshot,
        { ...f.target, sha256: "f".repeat(64) },
        f.observation,
      ).ok,
    ).toBe(false);
  });
});

const m0Image = cortexM0Fixture(0x08000000);
const thumbImage = (rawLoad: RawBinaryLoad, tmode: string | null = "0x1") => {
  const f = fixtureRawBinaryLoadImage(m0Image, rawLoad);
  f.observation.entry_context = [
    {
      address: rawLoad.entryPoint,
      registers: [{ name: "TMode", value_hex: tmode }],
    },
  ];
  return f;
};
const resetLoad = admittedRawLoad(
  {
    architecture: "arm",
    architectureVariant: "armv8-m.main",
    entryPoint: undefined,
    baseAddress: "0x08000000",
    fileBytes: m0Image.length,
  },
  m0Image.subarray(0, 8),
);

describe("raw-binary segments load image", () => {
  it("verifies a Reset-derived Thumb entry at the base", () => {
    const f = thumbImage(resetLoad);
    const result = attest(f);
    expect(result).toMatchObject({
      status: "verified",
      layout: "segments",
      version: 1,
      format: "raw-binary",
      architecture: "arm",
      architecture_variant: "armv8-m.main",
      language_id: "ARM:LE:32:v8-m",
      file_bytes: m0Image.length,
      segments: [
        {
          name: "image",
          address: "0x8000000",
          size: m0Image.length,
          backing: { kind: "source-range", source: 0, offset: 0 },
        },
      ],
      entries: [
        {
          address: "0x8000040",
          isa_mode: "thumb",
          role: "reset",
          basis: "vector-table",
        },
      ],
      vector_table: {
        address: "0x8000000",
        initial_stack_pointer: "0x20001000",
        reset_vector: "0x08000041",
      },
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "entry_context.TMode",
          matched: true,
          observed: "0x1",
        }),
      ]),
    });
  });

  it.each([null, "0x0"])("refuses verification when TMode is %s", (tmode) => {
    const f = thumbImage(resetLoad, tmode);
    expect(attest(f)).toMatchObject({
      status: "mismatch",
      checks: failedCheck("entry_context.TMode", { observed: tmode }),
    });
  });

  it("refuses verification when Ghidra reports another entry", () => {
    const f = thumbImage(resetLoad);
    f.observation.entry_points = ["0x4", "0x8", resetLoad.entryPoint];
    expect(attest(f)).toMatchObject({
      status: "mismatch",
      checks: failedCheck("entry_points"),
    });
  });

  it("retains a mismatch when Ghidra used the generic ARM decoder", () => {
    const f = thumbImage(resetLoad);
    f.observation.language_id = "ARM:LE:32:v7";
    expect(attest(f)).toMatchObject({ status: "mismatch" });
  });

  it("describes a caller-named Thumb entry without a vector table", () => {
    const f = thumbImage(
      admittedRawLoad({
        architecture: "arm",
        architectureVariant: "armv7-m",
        baseAddress: "0x8000000",
        entryPoint: "0x8000056",
        fileBytes: m0Image.length,
      }),
    );
    const result = attest(f);
    expect(result).toMatchObject({
      status: "verified",
      layout: "segments",
      architecture_variant: "armv7-m",
      language_id: "ARM:LE:32:Cortex",
      entries: [
        {
          address: "0x8000056",
          isa_mode: "thumb",
          role: "entry",
          basis: "caller",
        },
      ],
    });
    expect(result).not.toHaveProperty("vector_table");
  });

  it("reports the same load image for spellings of the same load", () => {
    const spelled = (baseAddress: string, vectorTableAddress?: string) => {
      const f = thumbImage(
        admittedRawLoad(
          {
            architecture: "arm",
            architectureVariant: "armv8-m.main",
            entryPoint: undefined,
            baseAddress,
            ...(vectorTableAddress === undefined ? {} : { vectorTableAddress }),
            fileBytes: m0Image.length,
          },
          m0Image.subarray(0, 8),
        ),
      );
      return attest(f);
    };
    expect(spelled("0x8000000")).toEqual(spelled("0x08000000"));
    expect(spelled("0x8000000")).toEqual(spelled("0x8000000", "0x08000000"));
  });
});
