import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  identifyNativeToolchainInputSchema,
  nativeToolchainSchema,
  NATIVE_TOOLCHAIN_VERSION_BYTES,
  toolchainVersionBytes,
} from "../../domain/native/nativeToolchain.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../../tests/fixtures/universalMacho.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { elfImage, macho64, peImage } from "../dwarf/DwarfUnits.fixture.js";
import { NativeToolchainProvider } from "./NativeToolchainProvider.js";

/** NUL-separated strings, as compilers store literals and symbol names. */
const strings = (...values: readonly string[]): Buffer =>
  Buffer.from(`\0${values.join("\0")}\0`, "latin1");

const inspect = async (
  bytes: Buffer,
  extra: {
    readonly architecture?: "x86_64" | "arm64";
    readonly max_scan_bytes?: number;
    readonly max_version_bytes?: number;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-native-toolchain-");
  const path = join(root, "image");
  await writeFile(path, bytes);
  const provider = new NativeToolchainProvider();
  try {
    const result = await provider.inspect(
      identifyNativeToolchainInputSchema.parse({ path, ...extra }),
    );
    return { result, bytes };
  } finally {
    await provider.close();
  }
};

const report = async (bytes: Buffer, extra?: Parameters<typeof inspect>[1]) => {
  const { result } = await inspect(bytes, extra);
  if (!result.ok) throw result.error;
  return result.value;
};

it("rejects a report whose verdict basis contradicts its markers", async () => {
  const image = elfImage({
    type: 2,
    sections: [
      {
        name: ".rodata",
        body: strings(
          "SIGSEGV: Illegal storage access. (Attempt to read from nil?)",
          "/x/lib/system/fatal.nim",
        ),
      },
    ],
  });
  const value = await report(image);
  const forged = {
    ...value,
    verdict: { ...value.verdict, basis: "WRONG BASIS INVENTED" },
  };
  expect(nativeToolchainSchema.safeParse(forged).success).toBe(false);
});

it("identifies a stripped Nim ELF from runtime text alone", async () => {
  const rodata = strings(
    "SIGSEGV: Illegal storage access. (Attempt to read from nil?)",
    "/home/user/.choosenim/toolchains/nim-2.0.8/lib/system/fatal.nim",
  );
  const image = elfImage({
    type: 2,
    sections: [{ name: ".rodata", body: rodata }],
  });
  const value = await report(image);
  expect(value.verdict).toMatchObject({
    status: "identified",
    language: "nim",
    confidence: "medium",
    version: null,
    unknown_reason: null,
  });
  expect(value.markers.map((marker) => marker.id)).toEqual([
    "nim.nil_access",
    "nim.stdlib_path",
  ]);
  const [first] = value.markers;
  // The ELF64 fixture places section data after its header and three section headers.
  const rodataStart = 64 + 3 * 64;
  expect(first?.locations).toEqual([
    {
      offset: rodataStart + 1,
      section: ".rodata",
      segment: null,
      text: "SIGSEGV: Illegal storage access. (Attempt to read from nil?)",
      text_truncated: false,
    },
  ]);
  expect(
    image.toString("latin1", first!.locations[0]!.offset).startsWith("SIGSEGV"),
  ).toBe(true);
  expect(value.coverage).toMatchObject({
    status: "complete",
    examined_bytes: image.length,
    image_bytes: image.length,
    stopped_by: null,
    reason: null,
  });
});

it("identifies Zig and reads the version a producer string states", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".strtab",
          type: 3,
          body: strings(
            "std.builtin.default_panic",
            "start.posixCallMainAndExit",
          ),
        },
        { name: ".rodata", body: strings("attempt to unwrap error") },
        { name: ".debug_str", body: strings("zig 0.13.0") },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({
    language: "zig",
    confidence: "high",
    version: "0.13.0",
  });
  expect(
    value.markers.find((marker) => marker.id === "zig.std_builtin")
      ?.locations[0]?.section,
  ).toBe(".strtab");
  expect(value.candidates).toEqual([
    {
      language: "zig",
      strong_markers: 4,
      weak_markers: 0,
      supported: true,
      versions: ["0.13.0"],
    },
  ]);
});

it("identifies GHC in a Mach-O with underscore-prefixed symbol names", async () => {
  const value = await report(
    macho64({
      cpuType: CPU_ARM64,
      sections: [
        {
          name: "__cstring",
          segment: "__TEXT",
          body: strings("GHCRTS", "_hs_init", "_stg_upd_frame_info"),
        },
      ],
    }),
  );
  expect(value.format).toBe("macho");
  expect(value.verdict).toMatchObject({
    language: "haskell",
    confidence: "high",
  });
  expect(
    value.markers.map((marker) => [marker.id, marker.locations[0]?.section]),
  ).toEqual([
    ["haskell.hs_init", "__TEXT,__cstring"],
    ["haskell.stg", "__TEXT,__cstring"],
    ["haskell.GHCRTS", "__TEXT,__cstring"],
  ]);
});

it("identifies OCaml in a PE image with its runtime version", async () => {
  const value = await report(
    peImage([
      {
        name: ".rdata",
        body: strings(
          "OCAMLRUNPARAM",
          "caml_startup",
          "The OCaml runtime, version 4.14.1",
        ),
      },
    ]),
  );
  expect(value.format).toBe("pe");
  expect(value.verdict).toMatchObject({
    language: "ocaml",
    confidence: "high",
    version: "4.14.1",
  });
});

it("identifies D from druntime names and options", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".dynstr",
          body: strings("_D4core6thread5Fiber6__ctorMFZv", "_d_run_main"),
        },
        {
          name: ".rodata",
          body: strings("--DRT-gcopt", "core/thread/fiber.d"),
        },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({ language: "d", confidence: "high" });
  expect(value.candidates[0]).toMatchObject({
    strong_markers: 3,
    weak_markers: 1,
  });
});

it("identifies a stripped gfortran Mach-O from imports and check messages", async () => {
  // gfortran on macOS: imports in __LINKEDIT-style symbol strings, compile-time
  // bounds-check text in __cstring, no DWARF.
  const value = await report(
    macho64({
      cpuType: CPU_X86_64,
      sections: [
        {
          name: "__cstring",
          segment: "__TEXT",
          body: strings(
            "../src/hello.f90",
            "In file '../src/hello.f90', around line 36",
            "At line 38 of file ../src/hello.f90",
          ),
        },
        {
          name: "__const",
          segment: "__DATA",
          body: strings(
            "__gfortran_st_write",
            "__gfortran_set_args",
            "___geometry_MOD_circle_area",
            "_MAIN__",
          ),
        },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({
    status: "identified",
    language: "fortran",
    confidence: "high",
    version: null,
  });
  expect(
    value.markers.map((marker) => [marker.id, marker.occurrences]),
  ).toEqual([
    ["fortran.gfortran_runtime", 2],
    ["fortran.gfortran_module", 1],
    ["fortran.gfortran_check_message", 2],
    ["fortran.main_program", 1],
    ["fortran.source_path", 1],
  ]);
  expect(
    value.markers.find((marker) => marker.id === "fortran.gfortran_module")
      ?.locations[0]?.text,
  ).toBe("___geometry_MOD_circle_area");
});

it("identifies Intel Fortran in a PE image with its compiler version", async () => {
  const value = await report(
    peImage([
      {
        name: ".rdata",
        body: strings(
          "libifcoremd.dll",
          "for_write_seq_lis",
          "GEOMETRY_mp_CIRCLE_AREA",
          "Intel(R) Fortran Intel(R) 64 Compiler Classic for applications running on Intel(R) 64, Version 2021.10.0 Build 20230609_000000",
        ),
      },
    ]),
  );
  expect(value.verdict).toMatchObject({
    language: "fortran",
    confidence: "high",
    version: "2021.10.0",
  });
  expect(value.candidates).toEqual([
    {
      language: "fortran",
      strong_markers: 3,
      weak_markers: 1,
      supported: true,
      versions: ["2021.10.0"],
    },
  ]);
});

it("identifies an LLVM Flang ELF from its runtime API and main program", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".dynstr",
          body: strings(
            "_FortranAioBeginExternalListOutput",
            "_FortranAProgramStart",
          ),
        },
        { name: ".strtab", type: 3, body: strings("_QQmain") },
        { name: ".comment", body: strings("flang version 19.1.7") },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({
    language: "fortran",
    confidence: "high",
    version: "19.1.7",
  });
});

it("keeps a C image with one Fortran-looking name unknown", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".rodata",
          body: strings("MAIN__", "hello, world", "data/table.f"),
        },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({
    status: "unknown",
    unknown_reason: "insufficient_markers",
  });
});

it("reports conflicting markers as unknown while keeping every observation", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".rodata",
          body: strings(
            "NimMain",
            "Illegal storage access. (Attempt to read from nil?)",
            "caml_startup",
            "OCAMLRUNPARAM",
          ),
        },
      ],
    }),
  );
  expect(value.verdict).toMatchObject({
    status: "unknown",
    language: null,
    confidence: null,
    unknown_reason: "conflicting_markers",
    version: null,
  });
  expect(value.candidates.map((candidate) => candidate.language)).toEqual([
    "nim",
    "ocaml",
  ]);
  expect(value.markers).toHaveLength(4);
});

it("reports no markers in an image without them", async () => {
  const value = await report(
    elfImage({
      sections: [{ name: ".rodata", body: strings("hello, world", "main") }],
    }),
  );
  expect(value.verdict).toMatchObject({
    status: "unknown",
    unknown_reason: "no_markers",
  });
  expect(value.markers).toEqual([]);
  expect(value.candidates).toEqual([]);
  expect(value.coverage.status).toBe("complete");
  expect(value.coverage.strings_examined).toBeGreaterThan(0);
});

it("keeps one marker insufficient", async () => {
  const value = await report(
    elfImage({ sections: [{ name: ".dynstr", body: strings("NimMain") }] }),
  );
  expect(value.verdict).toMatchObject({
    status: "unknown",
    unknown_reason: "insufficient_markers",
  });
  expect(value.candidates).toEqual([
    {
      language: "nim",
      strong_markers: 1,
      weak_markers: 0,
      supported: false,
      versions: [],
    },
  ]);
});

it("reports partial coverage when max_scan_bytes stops before a marker", async () => {
  // SHF_ALLOC | SHF_EXECINSTR: an instruction section is searched last.
  const image = elfImage({
    sections: [
      { name: ".text", flags: 6n, body: strings("GHCRTS", "hs_init") },
      { name: ".data", body: Buffer.alloc(8192) },
    ],
  });
  const value = await report(image, { max_scan_bytes: 4096 });
  expect(value.verdict.unknown_reason).toBe("no_markers");
  expect(value.coverage).toMatchObject({
    status: "partial",
    examined_bytes: 4096,
    image_bytes: image.length,
  });
  expect(value.coverage.stopped_by).toBe("max_scan_bytes");
  expect(value.coverage.reason).toContain("max_scan_bytes");
  expect(value.limitations).toContain(value.coverage.reason);
  const full = await report(image);
  expect(full.verdict.language).toBe("haskell");
  expect(full.markers[0]?.locations[0]?.section).toBe(".text");
});

it("searches data sections before instruction sections", async () => {
  const image = elfImage({
    sections: [
      { name: ".text", flags: 6n, body: Buffer.alloc(16384, 0x90) },
      { name: ".rodata", body: strings("GHCRTS", "hs_init") },
    ],
  });
  const value = await report(image, { max_scan_bytes: 4096 });
  expect(value.coverage.status).toBe("partial");
  expect(value.verdict).toMatchObject({
    status: "identified",
    language: "haskell",
  });
});

it("matches a string that straddles a read chunk", async () => {
  const chunk = 1024 * 1024;
  // .rodata is the only data section, so its reads start at its file offset
  // and the first chunk boundary falls five bytes into OCAMLRUNPARAM.
  const lead = Buffer.alloc(chunk - 6);
  const image = elfImage({
    sections: [
      {
        name: ".rodata",
        body: Buffer.concat([lead, strings("OCAMLRUNPARAM", "caml_startup")]),
      },
    ],
  });
  // The ELF64 fixture places section data after its header and three section headers.
  const rodataStart = 64 + 3 * 64;
  const value = await report(image);
  expect(value.verdict.language).toBe("ocaml");
  const location = value.markers.find(
    (marker) => marker.id === "ocaml.OCAMLRUNPARAM",
  )?.locations[0];
  expect(location).toMatchObject({
    offset: rodataStart + chunk - 5,
    section: ".rodata",
    text: "OCAMLRUNPARAM",
  });
  expect(location!.offset - rodataStart).toBeLessThan(chunk);
  expect(
    location!.offset - rodataStart + "OCAMLRUNPARAM".length,
  ).toBeGreaterThan(chunk);
});

it("lists every distinct stated version", async () => {
  const versions = Array.from(
    { length: 12 },
    (_, index) => `zig 0.${String(index)}.0`,
  );
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".rodata",
          body: strings(...versions, ...versions, "attempt to unwrap error"),
        },
      ],
    }),
  );
  const producer = value.markers.find((marker) => marker.id === "zig.producer");
  expect(producer).toMatchObject({ occurrences: 24 });
  expect(producer?.versions).toEqual(versions.map((text) => text.slice(4)));
  expect(value.verdict).toMatchObject({ language: "zig", version: null });
  expect(value.verdict.basis).toContain("12 different versions");
});

it("reads one selected universal Mach-O slice and reports original file offsets", async () => {
  const arm = macho64({
    cpuType: CPU_ARM64,
    sections: [
      {
        name: "__const",
        segment: "__TEXT",
        body: strings("_d_run_main", "__Dmain"),
      },
    ],
  });
  const intel = macho64({ cpuType: CPU_X86_64 });
  const fat = universalMacho([
    { bytes: intel, cpuType: CPU_X86_64, cpuSubtype: 0 },
    { bytes: arm, cpuType: CPU_ARM64, cpuSubtype: 0 },
  ]).bytes;
  const { result: missing } = await inspect(fat);
  expect(missing.ok).toBe(false);
  if (!missing.ok)
    expect(missing.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [{ path: ["architecture"] }],
    });
  const selected = await report(fat, { architecture: "arm64" });
  expect(selected.selected_slice?.cpu_type).toBe(CPU_ARM64);
  expect(selected.verdict).toMatchObject({ language: "d", confidence: "high" });
  const location = selected.markers[0]!.locations[0]!;
  expect(fat.toString("latin1", location.offset, location.offset + 11)).toBe(
    "_d_run_main",
  );
  const other = await report(fat, { architecture: "x86_64" });
  expect(other.verdict.unknown_reason).toBe("no_markers");
});

it("caps retained locations while counting every occurrence", async () => {
  const value = await report(
    elfImage({
      sections: [
        {
          name: ".rodata",
          body: strings(
            ...Array.from({ length: 9 }, () => "GHCRTS"),
            "hs_main",
          ),
        },
      ],
    }),
  );
  const marker = value.markers.find((entry) => entry.id === "haskell.GHCRTS");
  expect(marker?.occurrences).toBe(9);
  expect(marker?.locations).toHaveLength(4);
});

it("refuses a non-native file as a target failure", async () => {
  const { result } = await inspect(Buffer.from("plain text, not an image"));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error._tag).toBe("AnalysisTargetFailureError");
});

it("stops before a string that would take stated versions past their byte bound", async () => {
  const versions = Array.from(
    { length: 8000 },
    (_, index) => `zig 0.0.${String(index)}`,
  );
  let kept = 0;
  let used = 0;
  while (
    used + toolchainVersionBytes(versions[kept]!.slice(4)) <=
    NATIVE_TOOLCHAIN_VERSION_BYTES.default_value
  ) {
    used += toolchainVersionBytes(versions[kept]!.slice(4));
    kept += 1;
  }
  const { result, bytes } = await inspect(
    elfImage({
      sections: [
        {
          name: ".rodata",
          body: strings("attempt to unwrap error", ...versions),
        },
      ],
    }),
  );
  if (!result.ok) throw new Error(result.error.message);
  const value = result.value;
  const stop =
    bytes.indexOf(Buffer.from(`\0${versions[kept]!}\0`, "latin1")) + 1;
  const producer = value.markers.find((marker) => marker.id === "zig.producer");
  expect(producer?.versions).toEqual(
    versions.slice(0, kept).map((text) => text.slice(4)),
  );
  expect(producer?.occurrences).toBe(kept);
  expect(value.coverage).toMatchObject({
    status: "partial",
    stopped_by: "max_version_bytes",
  });
  expect(value.coverage.reason).toContain(`file offset ${String(stop)}`);
  expect(value.coverage.examined_bytes).toBeLessThan(
    value.coverage.image_bytes,
  );
  expect(value.verdict).toMatchObject({ language: "zig", version: null });

  expect(value.coverage.reason).toContain(
    "Retry with a larger max_version_bytes",
  );

  // Raising the control searches the whole image and keeps every version.
  const { result: raised } = await inspect(bytes, {
    max_version_bytes: NATIVE_TOOLCHAIN_VERSION_BYTES.default_value * 4,
  });
  if (!raised.ok) throw new Error(raised.error.message);
  expect(raised.value.coverage).toMatchObject({
    status: "complete",
    stopped_by: null,
  });
  expect(
    raised.value.markers.find((marker) => marker.id === "zig.producer")
      ?.versions,
  ).toHaveLength(versions.length);
});
