import {
  DEFAULT_BUN_READER_LIMITS,
  type BunReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import { bufferByteSource } from "../../domain/byteSource.js";
import { expect, it, vi } from "vitest";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../../tests/fixtures/universalMacho.js";
import { probeBunStandaloneGraph } from "./BunModuleGraphLayout.js";
import { decodeBunModuleGraph } from "./BunModuleGraphMembers.js";
import {
  locateBunGraphFixture,
  BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
  BUN_FIXTURE_TRAILER,
  bunModuleGraphPayload,
  bunPrefixedPayload,
  machoBunSection,
  machoBunSections,
  peBunSection,
  elfBunSection,
  elfAppendedBunPayload,
  elfPrefix,
} from "./BunStandalone.fixture.js";

const presentGraphFailure = (
  reason: "malformed" | "truncated",
  text: string,
) => ({
  status: "present",
  failure: { reason, message: expect.stringContaining(text) },
});

const locate = (bytes: Buffer) =>
  locateBunGraphFixture(bufferByteSource(bytes));

async function probe(bytes: Buffer, limits?: BunReaderLimits) {
  const input = bufferByteSource(bytes, 0);
  let bytesRead = 0;
  const result = await probeBunStandaloneGraph(
    {
      size: input.size,
      async readRange(offset, length) {
        const range = await input.readRange(offset, length);
        bytesRead += range.length;
        return range;
      },
    },
    undefined,
    limits,
  );
  return { result, bytesRead };
}

it("reports lost read coverage when the Bun carrier ends inside an admitted range", async () => {
  await expect(
    probeBunStandaloneGraph({
      size: 128,
      readRange: async () => Buffer.alloc(0),
    }),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});

it.each([
  ["Mach-O", machoBunSection],
  ["PE", peBunSection],
  ["ELF", elfBunSection],
] as const)(
  "decodes section carrier %s with preserved names and auxiliary regions",
  async (_name, carrier) => {
    const result = await locate(
      carrier(
        bunPrefixedPayload(
          bunModuleGraphPayload({
            modules: [
              {
                name: "/$bunfs/root/main.js",
                contents: Buffer.from("hello"),
                sourcemap: Buffer.from("map"),
                bytecode: Buffer.from([1]),
              },
            ],
            compileExecArgv: "--smol",
          }),
        ),
      ),
    );
    expect(result.status).toBe("present");
    if (result.status !== "present" || !result.graph)
      throw new Error("missing graph");
    const decoded = await decodeBunModuleGraph(result.graph);
    expect(decoded.compileExecArgv.text).toBe("--smol");
    expect(decoded.modules[0]).toMatchObject({
      nameText: { text: "/$bunfs/root/main.js" },
      contents: { length: 5 },
      sourcemap: { length: 3 },
      bytecode: { length: 1 },
    });
  },
);

it.each([
  ["Mach-O", 0, machoBunSection, "mach-o-section"],
  ["Mach-O", 16, machoBunSection, "mach-o-section"],
  ["PE", 0, peBunSection, "pe-section"],
  ["PE", 16, peBunSection, "pe-section"],
] as const)(
  "decodes legacy %s four-byte prefixes with %s padding bytes",
  async (_label, padding, carrier, carrierName) => {
    const payload = bunModuleGraphPayload({
      revision: "bun-1.3.3",
      modules: [
        { name: "/$bunfs/root/main.js", contents: Buffer.from("hello") },
      ],
    });
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(payload.length);
    const section = Buffer.concat([prefix, payload, Buffer.alloc(padding)]);
    const bytes = carrier(section);
    const result = await locate(bytes);
    if (result.status !== "present" || !result.graph)
      throw new Error("missing graph");
    expect(result.graph.carrier).toBe(carrierName);
    expect(result.graph.payloadOffset).toBe(bytes.indexOf(section) + 4);
    expect(result.graph.payloadLength).toBe(payload.length);
    const module = (await decodeBunModuleGraph(result.graph)).modules[0]!;
    expect(module.nameText.text).toBe("/$bunfs/root/main.js");
    expect(
      (
        await result.graph.data.read(
          module.contents.offset,
          module.contents.length,
        )
      ).toString(),
    ).toBe("hello");
  },
);

it.each([
  ["Mach-O", "trailer", machoBunSection],
  ["Mach-O", "byte_count", machoBunSection],
  ["PE", "trailer", peBunSection],
  ["PE", "byte_count", peBunSection],
] as const)(
  "rejects legacy %s prefixes with invalid %s",
  async (_label, field, carrier) => {
    const payload = bunModuleGraphPayload({
      revision: "bun-1.3.3",
      modules: [{ name: "/$bunfs/root/main.js" }],
    });
    if (field === "trailer") payload[payload.length - 1] = 0;
    else
      payload.writeBigUInt64LE(
        0n,
        payload.length - BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
      );
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(payload.length);
    expect(
      await locate(carrier(Buffer.concat([prefix, payload]))),
    ).toMatchObject({ status: "present", failure: expect.anything() });
  },
);

it.each(["bun-1.3.3", "bun-1.3.9"] as const)(
  "decodes appended %s and retains duplicate names",
  async (revision) => {
    const result = await locate(
      elfAppendedBunPayload(
        bunModuleGraphPayload({
          revision,
          modules: [{ name: "same" }, { name: "same" }],
        }),
      ),
    );
    if (result.status !== "present" || !result.graph)
      throw new Error("missing graph");
    expect(
      (await decodeBunModuleGraph(result.graph)).modules.map(
        (m) => m.nameText.text,
      ),
    ).toEqual(["same", "same"]);
  },
);

it("names the loaders added in Bun 1.5.0 and leaves an undefined one unknown", async () => {
  const result = await locate(
    machoBunSection(
      bunPrefixedPayload(
        bunModuleGraphPayload({
          modules: [22, 23, 24, 25, 26, 27].map((loader) => ({ loader })),
        }),
      ),
    ),
  );
  if (result.status !== "present" || !result.graph)
    throw new Error("missing graph");
  const { modules } = await decodeBunModuleGraph(result.graph);
  expect(modules.map((m) => [m.loader, m.loaderName])).toEqual([
    [22, "binary"],
    [23, "empty"],
    [24, "copy"],
    [25, "local-css"],
    [26, "global-css"],
    [27, null],
  ]);
});

it.each([
  [
    { modules: [{ contentsPointer: { offset: 99999, length: 1 } }] },
    "pointer exceeds",
  ],
  [{ modules: [{}], tableLength: 53 }, "unsupported"],
  [
    { modules: [{ loader: 0, moduleFormat: 0 }], tableLength: 468 },
    "more than one known revision",
  ],
  [{ modules: [{}], entryPointId: 8 }, "entry_point_id"],
])("fails closed for invalid module declarations", async (input, reason) => {
  const result = await locate(
    elfAppendedBunPayload(bunModuleGraphPayload(input)),
  );
  if (result.status !== "present" || !result.graph)
    throw new Error("missing graph");
  const graph = result.graph;
  await expect(decodeBunModuleGraph(graph)).rejects.toThrow(reason);
});

it("recognizes a truncated section as truncated", async () => {
  const section = bunPrefixedPayload(bunModuleGraphPayload({ modules: [{}] }));
  const result = await locate(
    machoBunSection(section.subarray(0, section.length - 1)),
  );
  expect(result).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      message: expect.stringContaining(
        "Bun standalone module graph is truncated:",
      ),
    },
  });
});

it.each([BUN_FIXTURE_TRAILER.length, 32, BUN_FIXTURE_GRAPH_SUFFIX_BYTES - 1])(
  "reports a trailer-bearing %i-byte file as truncated before its fixed suffix",
  async (length) => {
    const bytes = Buffer.concat([
      Buffer.alloc(length - BUN_FIXTURE_TRAILER.length, 0x61),
      BUN_FIXTURE_TRAILER,
    ]);
    expect((await probe(bytes)).result).toMatchObject(
      presentGraphFailure(
        "truncated",
        "Bun standalone module graph is truncated:",
      ),
    );
  },
);

it("leaves a short file without the Bun trailer sentinel absent", async () => {
  expect((await probe(Buffer.alloc(47, 0x61))).result).toEqual({
    status: "absent",
  });
});

const cutBunTrailer = (keptBytes: number, diverge = false): Buffer => {
  const bytes = elfAppendedBunPayload(
    bunModuleGraphPayload({ modules: [{ name: "main.js" }] }),
  );
  const cut = Buffer.from(
    bytes.subarray(0, bytes.length - (BUN_FIXTURE_TRAILER.length - keptBytes)),
  );
  if (diverge) cut[cut.length - 1] = 0x58;
  return cut;
};

it.each([10, 11, 12, 13, 14, 15])(
  "reports a file cut after %i bytes of the Bun trailer as truncated",
  async (keptBytes) => {
    expect((await probe(cutBunTrailer(keptBytes))).result).toMatchObject(
      presentGraphFailure("truncated", "trailer is truncated"),
    );
  },
);

it.each([1, 5, 9])(
  "keeps a file ending after %i bytes of the Bun trailer without a graph",
  async (keptBytes) => {
    expect((await probe(cutBunTrailer(keptBytes))).result).toEqual({
      status: "absent",
    });
  },
);

it.each([1, 5, 10, 15])(
  "does not claim a Bun trailer prefix that differs at byte %i",
  async (keptBytes) => {
    expect((await probe(cutBunTrailer(keptBytes, true))).result).toEqual({
      status: "absent",
    });
  },
);

it("reports a short file ending inside the Bun trailer as truncated", async () => {
  const bytes = Buffer.concat([
    Buffer.alloc(32, 0x61),
    BUN_FIXTURE_TRAILER.subarray(0, 10),
  ]);
  expect((await probe(bytes)).result).toMatchObject(
    presentGraphFailure("truncated", "trailer is truncated"),
  );
});

it("locates the legacy trailer before its final carrier length", async () => {
  const bytes = elfAppendedBunPayload(
    bunModuleGraphPayload({ modules: [{ name: "main.js" }] }),
  );
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(bytes.length + 8));
  const result = await locate(Buffer.concat([bytes, length]));
  if (result.status !== "present" || !result.graph)
    throw new Error("missing graph");
  expect((await decodeBunModuleGraph(result.graph)).modules).toHaveLength(1);
});

it("rejects truncated length prefixes and ignores empty placeholders", async () => {
  expect(await locate(machoBunSection(Buffer.from([1])))).toMatchObject({
    status: "present",
    failure: { reason: "truncated" },
  });
  expect(await locate(machoBunSection(Buffer.alloc(8)))).toEqual({
    status: "absent",
  });
});

it.each([
  {
    name: "Mach-O section",
    carrier: (payload: Buffer) => machoBunSection(bunPrefixedPayload(payload)),
    breakExtent: (bytes: Buffer, payload: Buffer) =>
      bytes.writeBigUInt64LE(
        BigInt(payload.length + 1),
        bytes.length - payload.length - 8,
      ),
  },
  {
    name: "appended ELF trailer",
    carrier: elfAppendedBunPayload,
    breakExtent: (bytes: Buffer) =>
      bytes.writeBigUInt64LE(
        BigInt(bytes.length),
        bytes.length - BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
      ),
  },
])(
  "checks the $name payload extent before its configured limit",
  async ({ carrier, breakExtent }) => {
    const payload = bunModuleGraphPayload({ modules: [{ name: "main.js" }] });
    const bytes = carrier(payload);
    const limits = {
      ...DEFAULT_BUN_READER_LIMITS,
      payload_bytes: payload.length - 1,
    };
    expect((await probe(bytes, limits)).result).toMatchObject({
      status: "present",
      failure: {
        reason: "limit",
        readerLimit: { parameter: "artifact_limits.bun.payload_bytes" },
      },
    });
    breakExtent(bytes, payload);
    expect((await probe(bytes, limits)).result).toMatchObject(
      presentGraphFailure("truncated", "truncated"),
    );
  },
);

it("reports an impossible Bun suffix byte count as a format error", async () => {
  const payload = bunModuleGraphPayload({ modules: [{ name: "main.js" }] });
  const limits = {
    ...DEFAULT_BUN_READER_LIMITS,
    payload_bytes: payload.length,
  };
  const section = () => peBunSection(bunPrefixedPayload(payload));
  expect((await probe(section(), limits)).result).toMatchObject({
    status: "present",
    claim: { payloadLength: payload.length },
  });
  payload.writeBigUInt64LE(
    BigInt(payload.length + 1),
    payload.length - BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
  );
  expect((await probe(section(), limits)).result).toMatchObject(
    presentGraphFailure("malformed", "byte_count"),
  );
});

it("refuses multiple embedded graphs instead of selecting one", async () => {
  const section = bunPrefixedPayload(bunModuleGraphPayload({ modules: [{}] }));
  expect(await locate(machoBunSections([section, section]))).toMatchObject({
    status: "present",
    failure: { reason: "unavailable" },
  });
});

it.each([
  ["zero-fill", (bytes: Buffer) => bytes.writeUInt32LE(0x12, 32 + 72 + 64)],
  ["file extent", (bytes: Buffer) => bytes.writeBigUInt64LE(1n, 32 + 48)],
  [
    "virtual extent",
    (bytes: Buffer) => bytes.writeBigUInt64LE(1n, 32 + 72 + 32),
  ],
] as const)(
  "refuses a named Mach-O Bun section with invalid %s backing",
  async (reason, change) => {
    const section = bunPrefixedPayload(
      bunModuleGraphPayload({ modules: [{}] }),
    );
    const bytes = machoBunSection(section);
    change(bytes);
    expect(await locate(bytes)).toMatchObject(
      presentGraphFailure("malformed", reason),
    );
  },
);

it.each(["thin", "universal"] as const)(
  "requires a Bun segment to fit its %s Mach-O image",
  async (format) => {
    const payload = bunPrefixedPayload(
      bunModuleGraphPayload({
        modules: [{ name: "main.js", contents: Buffer.from("body") }],
      }),
    );
    const wrap = (thin: Buffer) =>
      format === "thin"
        ? thin
        : universalMacho([{ bytes: thin, cpuType: CPU_ARM64, cpuSubtype: 0 }])
            .bytes;
    const thin = machoBunSection(payload);
    const control = await probe(wrap(thin));
    expect(control.result).toMatchObject({
      status: "present",
      claim: { carrier: "mach-o-section" },
    });
    const malformed = Buffer.from(thin);
    const segment = 32;
    const size = BigInt(payload.length) + 1n;
    malformed.writeBigUInt64LE(size, segment + 32);
    malformed.writeBigUInt64LE(size, segment + 48);
    const { result } = await probe(wrap(malformed));
    expect(result).toMatchObject(
      presentGraphFailure("malformed", "segment range is outside the file"),
    );
  },
);

it.each(["cpu-type", "cpu-subtype"] as const)(
  "requires a matching FAT %s for a Bun section claim",
  async (field) => {
    const thin = (name: string) =>
      machoBunSection(
        bunPrefixedPayload(bunModuleGraphPayload({ modules: [{ name }] })),
      );
    const candidate = {
      bytes: thin("candidate.js"),
      cpuType: CPU_ARM64,
      cpuSubtype: 0,
    };
    const conflicting = {
      ...candidate,
      ...(field === "cpu-type"
        ? { tableCpuType: CPU_X86_64 }
        : { tableCpuSubtype: 1 }),
    };
    const matching = universalMacho([candidate]);
    expect((await probe(matching.bytes)).result).toMatchObject({
      status: "present",
      claim: { carrier: "mach-o-section" },
    });
    const wrong = universalMacho([conflicting]);
    const unpadded = wrong.bytes.subarray(
      0,
      wrong.slices[0]!.offset + wrong.slices[0]!.size,
    );
    expect((await probe(unpadded)).result).toMatchObject(
      presentGraphFailure("malformed", "CPU type/subtype disagrees"),
    );
    const unnamed = Buffer.from(conflicting.bytes);
    unnamed.write("__note", 32 + 72);
    expect(
      (await probe(universalMacho([{ ...conflicting, bytes: unnamed }]).bytes))
        .result,
    ).toEqual({ status: "absent" });
    const validSibling = { ...candidate, bytes: thin("independent.js") };
    const mixed = universalMacho([conflicting, validSibling]);
    const result = await locate(mixed.bytes);
    if (result.status !== "present" || !result.graph)
      throw new Error("Expected the independent Bun graph");
    expect(
      (await decodeBunModuleGraph(result.graph)).modules[0]?.nameText.text,
    ).toBe("independent.js");
    const oversizedCommands = machoBunSections([
      bunPrefixedPayload(
        bunModuleGraphPayload({ modules: [{ name: "first.js" }] }),
      ),
      bunPrefixedPayload(
        bunModuleGraphPayload({ modules: [{ name: "second.js" }] }),
      ),
    ]);
    const limited = universalMacho([
      { ...conflicting, bytes: oversizedCommands },
      validSibling,
    ]);
    const { result: underBudget } = await probe(limited.bytes, {
      ...DEFAULT_BUN_READER_LIMITS,
      recognition_load_command_bytes: validSibling.bytes.readUInt32LE(20),
    });
    expect(underBudget).toMatchObject({
      status: "present",
      claim: {
        carrier: "mach-o-section",
        payloadOffset: limited.slices[1]!.offset + 32 + 72 + 80 + 8,
      },
    });
  },
);

it("keeps refused FAT bytes outside the appended graph fallback", async () => {
  const graph = (name: string) =>
    bunModuleGraphPayload({ modules: [{ name }] });
  const thin = machoBunSection(bunPrefixedPayload(graph("refused.js")));
  const fixture = universalMacho([
    {
      bytes: thin,
      cpuType: CPU_ARM64,
      cpuSubtype: 0,
      tableCpuType: CPU_X86_64,
    },
  ]);
  const slice = fixture.slices[0]!;
  const unpadded = fixture.bytes.subarray(0, slice.offset + slice.size);
  const limits = {
    ...DEFAULT_BUN_READER_LIMITS,
    recognition_load_command_bytes: thin.readUInt32LE(20) - 1,
  };
  expect((await probe(unpadded, limits)).result).toEqual({ status: "absent" });

  const outside = graph("outside.js");
  const outer = Buffer.concat([unpadded, outside]);
  for (const selected of [limits, DEFAULT_BUN_READER_LIMITS]) {
    expect((await probe(outer, selected)).result).toMatchObject({
      status: "present",
      claim: {
        carrier: "appended-trailer",
        payloadOffset: unpadded.length,
        payloadLength: outside.length,
      },
    });
  }

  const legacySize = Buffer.alloc(8);
  legacySize.writeBigUInt64LE(BigInt(outer.length + legacySize.length));
  expect(
    (await probe(Buffer.concat([outer, legacySize]), limits)).result,
  ).toMatchObject({
    status: "present",
    claim: {
      carrier: "appended-trailer",
      payloadOffset: unpadded.length,
      payloadLength: outside.length,
    },
  });

  const overlapping = Buffer.from(outside);
  const offsets = overlapping.length - BUN_FIXTURE_GRAPH_SUFFIX_BYTES;
  overlapping.writeBigUInt64LE(
    overlapping.readBigUInt64LE(offsets) + 1n,
    offsets,
  );
  expect(
    (await probe(Buffer.concat([unpadded, overlapping]), limits)).result,
  ).toEqual({
    status: "absent",
  });
});

it("probes a section graph without reading its payload data", async () => {
  const contents = Buffer.alloc(1024 * 1024, 0x61);
  const bytes = machoBunSection(
    bunPrefixedPayload(
      bunModuleGraphPayload({ modules: [{ name: "main.js", contents }] }),
    ),
  );
  const { result, bytesRead } = await probe(bytes);
  expect(result).toMatchObject({
    status: "present",
    claim: { carrier: "mach-o-section" },
  });
  expect(bytesRead).toBeLessThan(4096);
});

it.each([
  [
    "Mach-O",
    (section: Buffer) => {
      const bytes = machoBunSection(Buffer.concat([section, Buffer.alloc(16)]));
      return bytes.subarray(0, bytes.length - 8);
    },
  ],
  [
    "ELF",
    (section: Buffer) => {
      const bytes = elfBunSection(section);
      const sectionOffset = 64 + "\0.shstrtab\0.bun\0".length;
      bytes.writeBigUInt64LE(
        BigInt(bytes.length - sectionOffset + 1),
        bytes.length - 64 + 32,
      );
      return bytes;
    },
  ],
] as const)(
  "rejects %s sections whose declared tail is missing",
  async (_name, carrier) => {
    const section = bunPrefixedPayload(
      bunModuleGraphPayload({ modules: [{ name: "main.js" }] }),
    );
    expect(await locate(carrier(section))).toMatchObject(
      presentGraphFailure("truncated", "past the end of the file"),
    );
  },
);

it.each([
  ["an unsupported version", (bytes: Buffer) => bytes.writeUInt32LE(0, 20)],
  [
    "a header smaller than the fixed fields",
    (bytes: Buffer) => bytes.writeUInt16LE(63, 52),
  ],
  [
    "a header extending past EOF",
    (bytes: Buffer) => bytes.writeUInt16LE(bytes.length + 1, 52),
  ],
] as const)(
  "does not claim a Bun section in an ELF image with %s",
  async (_reason, invalidate) => {
    const bytes = elfBunSection(
      bunPrefixedPayload(
        bunModuleGraphPayload({ modules: [{ name: "main.js" }] }),
      ),
    );
    invalidate(bytes);
    expect((await probe(bytes)).result).toEqual({ status: "absent" });
  },
);

it("requires PE raw section padding to fit before reading a Bun graph", async () => {
  const payload = bunPrefixedPayload(
    bunModuleGraphPayload({ modules: [{ name: "main.js" }] }),
  );
  const valid = peBunSection(payload);
  expect((await probe(valid)).result).toMatchObject({
    status: "present",
    claim: { carrier: "pe-section" },
  });
  expect((await probe(valid.subarray(0, -1))).result).toMatchObject(
    presentGraphFailure("truncated", "past the end of the file"),
  );
});

it("reads a shared long ELF section name once without materializing its string table", async () => {
  const shnum = 16_383;
  const stringOffset = 64;
  const strings = Buffer.alloc(1024 * 1024, 0x61);
  strings[0] = 0;
  strings[strings.length - 1] = 0;
  const tableOffset = stringOffset + strings.length;
  const bytes = Buffer.alloc(tableOffset + shnum * 64);
  elfPrefix().copy(bytes, 0);
  bytes.writeBigUInt64LE(BigInt(tableOffset), 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(shnum, 60);
  bytes.writeUInt16LE(1, 62);
  strings.copy(bytes, stringOffset);
  for (let index = 1; index < shnum; index += 1) {
    const header = tableOffset + index * 64;
    bytes.writeUInt32LE(1, header);
    bytes.writeUInt32LE(index === 1 ? 3 : 1, header + 4);
    bytes.writeBigUInt64LE(BigInt(stringOffset), header + 24);
    bytes.writeBigUInt64LE(BigInt(strings.length), header + 32);
  }
  const observed = await probe(bytes);
  expect(observed.result).toEqual({ status: "absent" });
  expect(observed.bytesRead).toBeLessThan(shnum * 64 + 1024);
});

it("refuses an excessive table count before reading or allocating the module table", async () => {
  const count = 100_001;
  const result = await locate(
    elfAppendedBunPayload(
      bunModuleGraphPayload({ modules: [{}], tableLength: count * 52 }),
    ),
  );
  if (result.status !== "present" || result.graph === undefined)
    throw new Error("Missing graph");
  const read = vi.fn(result.graph.data.read);
  await expect(
    decodeBunModuleGraph({
      ...result.graph,
      data: { ...result.graph.data, read },
    }),
  ).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.bun.module_count",
      effective_value: 100_000,
      required_value: 100_001,
      unit: "count",
    },
  });
  expect(read).not.toHaveBeenCalled();
});

it.each([
  {
    carrier: "ELF",
    encode: elfBunSection,
    field: "recognition_table_bytes",
    needed: 192,
  },
  {
    carrier: "Mach-O",
    encode: machoBunSection,
    field: "recognition_load_command_bytes",
    needed: 152,
  },
] as const)(
  "keeps $carrier recognition unknown at its selected boundary and recovers the same graph",
  async ({ encode, field, needed }) => {
    const bytes = encode(
      bunPrefixedPayload(
        bunModuleGraphPayload({
          modules: [{ name: "main.js", contents: Buffer.from("retained") }],
        }),
      ),
    );
    const limited = await probe(bytes, {
      ...DEFAULT_BUN_READER_LIMITS,
      [field]: needed - 1,
    });
    expect(limited.result).toMatchObject({
      status: "limited",
      failure: {
        reason: "limit",
        readerLimit: {
          parameter: `artifact_limits.bun.${field}`,
          effective_value: needed - 1,
          required_value: needed,
        },
      },
    });
    const recovered = await probe(bytes, {
      ...DEFAULT_BUN_READER_LIMITS,
      [field]: needed,
    });
    expect(recovered.result).toMatchObject({
      status: "present",
      claim: {
        carrier: encode === elfBunSection ? "elf-section" : "mach-o-section",
      },
    });
  },
);

it("recognizes an ELF Bun section name deep in the string table by reading only that name", async () => {
  const bytes = elfBunSection(
    bunPrefixedPayload(
      bunModuleGraphPayload({
        modules: [{ name: "main.js", contents: Buffer.from("retained") }],
      }),
    ),
    1024 * 1024 + 8,
  );
  const observed = await probe(bytes);
  expect(observed.result).toMatchObject({
    status: "present",
    claim: { carrier: "elf-section" },
  });
  expect(observed.bytesRead).toBeLessThan(1024);
});

it.each([
  ["missing command", (image: Buffer) => image.writeUInt32LE(2, 16)],
  [
    "unused command bytes",
    (image: Buffer) => image.writeUInt32LE(image.readUInt32LE(20) + 8, 20),
  ],
] as const)("refuses a Mach-O Bun graph with %s", async (_label, damage) => {
  const image = machoBunSection(
    bunPrefixedPayload(
      bunModuleGraphPayload({
        modules: [{ name: "main.js", contents: Buffer.from("hello") }],
      }),
    ),
  );
  damage(image);
  const { result } = await probe(image);
  expect(result).toMatchObject({
    status: "present",
    failure: { reason: "malformed" },
  });
});

it("preserves Bun metadata UTF-8 text and keeps undecodable bytes as hex", async () => {
  const result = await locate(
    elfAppendedBunPayload(
      bunModuleGraphPayload({
        modules: [
          { name: "\uFEFF資料𐐷.js" },
          { name: Buffer.from([0xc3, 0x28]) },
        ],
        compileExecArgv: Buffer.from([0xff]),
      }),
    ),
  );
  if (result.status !== "present" || !result.graph)
    throw new Error("missing graph");
  const decoded = await decodeBunModuleGraph(result.graph);
  expect(decoded.modules.map(({ nameText }) => nameText)).toEqual([
    { text: "\uFEFF資料𐐷.js", hex: null },
    { text: null, hex: "c328" },
  ]);
  expect(decoded.compileExecArgv).toEqual({ text: null, hex: "ff" });
});

it.each([
  ["bun-1.3.9", 0, "binary"],
  ["bun-1.3.9", 1, "latin1"],
  ["bun-1.3.9", 2, "utf16"],
  ["bun-1.3.3", 2, "utf8"],
] as const)(
  "names %s module encoding %i as %s",
  async (revision, encoding, encodingName) => {
    const result = await locate(
      elfAppendedBunPayload(
        bunModuleGraphPayload({
          revision,
          modules: [
            {
              name: "/$bunfs/root/main.js",
              contents: Buffer.from("\u00e9 = 1", "utf16le"),
              encoding,
            },
          ],
        }),
      ),
    );
    if (result.status !== "present" || !result.graph)
      throw new Error("missing graph");
    const module = (await decodeBunModuleGraph(result.graph)).modules[0]!;
    expect(module).toMatchObject({ encoding, encodingName });
  },
);

it("reports exact offsets and extents for truncated Bun sections and trailers", async () => {
  const payload = bunModuleGraphPayload({ modules: [{ name: "main.js" }] });

  const shortSection = Buffer.from([1, 2]);
  const shortMacho = machoBunSection(shortSection);
  expect(await locate(shortMacho)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: shortMacho.length - shortSection.length,
        field: "length-prefix",
        extent: { availableBytes: 2, requiredBytes: 8 },
      },
    },
  });

  const oversizedLength = bunPrefixedPayload(payload);
  oversizedLength.writeBigUInt64LE(BigInt(payload.length + 1));
  const oversizedMacho = machoBunSection(oversizedLength);
  expect(await locate(oversizedMacho)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: oversizedMacho.length - oversizedLength.length,
        field: "mach-o-section",
        extent: {
          availableBytes: payload.length + 8,
          requiredBytes: payload.length + 9,
        },
      },
    },
  });

  const shortShortLength = Buffer.alloc(16);
  shortShortLength.writeBigUInt64LE(12n);
  const shortShortMacho = machoBunSection(shortShortLength);
  expect(await locate(shortShortMacho)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: shortShortMacho.length - shortShortLength.length,
        field: "mach-o-section",
        extent: { availableBytes: 16, requiredBytes: 20 },
      },
    },
  });

  const unsafeLength = bunPrefixedPayload(payload);
  unsafeLength.writeBigUInt64LE(BigInt(Number.MAX_SAFE_INTEGER) + 100n);
  const unsafeMacho = machoBunSection(unsafeLength);
  const unsafeResult = await locate(unsafeMacho);
  expect(unsafeResult).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: unsafeMacho.length - unsafeLength.length,
        field: "mach-o-section",
      },
    },
  });
  if (unsafeResult.status === "present" && unsafeResult.failure) {
    expect(unsafeResult.failure.parseFailure).not.toHaveProperty("extent");
  }

  const undersizedLength = bunPrefixedPayload(payload);
  undersizedLength.writeBigUInt64LE(12n);
  const undersizedMacho = machoBunSection(undersizedLength);
  expect(await locate(undersizedMacho)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: undersizedMacho.length - undersizedLength.length + 8,
        field: "trailer",
        extent: {
          availableBytes: 12,
          requiredBytes: BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
        },
      },
    },
  });

  const elfSection = elfBunSection(bunPrefixedPayload(payload));
  const elfBunOffset = 64 + "\0.shstrtab\0.bun\0".length;
  const elfDeclared = elfSection.length - elfBunOffset + 1;
  elfSection.writeBigUInt64LE(BigInt(elfDeclared), elfSection.length - 64 + 32);
  expect(await locate(elfSection)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: elfBunOffset,
        field: "elf-section",
        extent: {
          availableBytes: elfDeclared - 1,
          requiredBytes: elfDeclared,
        },
      },
    },
  });

  const elfPastEof = elfBunSection(bunPrefixedPayload(payload));
  elfPastEof.writeBigUInt64LE(
    BigInt(elfPastEof.length + 16),
    elfPastEof.length - 64 + 24,
  );
  expect(await locate(elfPastEof)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: elfPastEof.length + 16,
        field: "elf-section",
        extent: {
          availableBytes: 0,
          requiredBytes: payload.length + 8,
        },
      },
    },
  });

  const peInner = bunPrefixedPayload(payload);
  const peSection = peBunSection(peInner);
  expect(
    await locate(peSection.subarray(0, peSection.length - 4)),
  ).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: peSection.length - 512,
        field: "pe-section",
        extent: {
          availableBytes: 508,
          requiredBytes: 512,
        },
      },
    },
  });

  const shortWithTrailer = Buffer.concat([
    Buffer.alloc(4, 0x61),
    BUN_FIXTURE_TRAILER,
  ]);
  expect(await locate(shortWithTrailer)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: 0,
        field: "trailer",
        extent: {
          availableBytes: shortWithTrailer.length,
          requiredBytes: BUN_FIXTURE_GRAPH_SUFFIX_BYTES,
        },
      },
    },
  });

  const cutTrailer = Buffer.concat([
    Buffer.alloc(32, 0x61),
    BUN_FIXTURE_TRAILER.subarray(0, 10),
  ]);
  expect(await locate(cutTrailer)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: 32,
        field: "trailer",
        extent: {
          availableBytes: 10,
          requiredBytes: BUN_FIXTURE_TRAILER.length,
        },
      },
    },
  });

  const appended = elfAppendedBunPayload(payload);
  const offset = appended.length - BUN_FIXTURE_GRAPH_SUFFIX_BYTES;
  const overstatedByteCount = BigInt(appended.length + 12);
  appended.writeBigUInt64LE(
    overstatedByteCount - BigInt(BUN_FIXTURE_GRAPH_SUFFIX_BYTES),
    offset,
  );
  expect(await locate(appended)).toMatchObject({
    status: "present",
    failure: {
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bun-standalone",
        offset: 0,
        field: "trailer",
        extent: {
          availableBytes: appended.length,
          requiredBytes: Number(overstatedByteCount),
        },
      },
    },
  });
});
