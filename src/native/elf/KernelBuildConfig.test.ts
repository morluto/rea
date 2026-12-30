import { createHash } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import {
  inspectKernelBuildConfigInputSchema,
  kernelBuildConfigSchema,
  type InspectKernelBuildConfigInput,
} from "../../domain/native/kernelBuildConfig.js";
import {
  armZImageFixture,
  badCrcKernelConfigFixture,
  bzImageFixture,
  bzImageGzipFixture,
  bzImageTruncatedGzipFixture,
  bzImageXzFixture,
  efiZbootFixture,
  embeddedKernelConfig,
  headerCrcGzipMember,
  kernelBuildConfigFixture,
  LONG_KERNEL_CONFIG_STRING,
  longStringKernelConfigFixture,
  nonConfigGzipFixture,
  plainIkcfgStringFixture,
  SAMPLE_KERNEL_BANNER,
  SAMPLE_KERNEL_CONFIG,
  trailingBytesKernelConfigFixture,
  truncatedKernelConfigFixture,
} from "./KernelBuildConfig.fixture.js";
import {
  KernelBuildConfigBudgetFailure,
  parseKernelBuildConfigFromHandle,
} from "./KernelBuildConfig.js";
import { bufferByteSource } from "../../domain/byteSource.js";

const artifactPath = "/artifacts/vmlinux";

const parse = async (
  bytes: Buffer,
  extra: Partial<Omit<InspectKernelBuildConfigInput, "path">> = {},
) =>
  kernelBuildConfigSchema.parse(
    await parseKernelBuildConfigFromHandle(
      bufferByteSource(bytes),
      { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
      inspectKernelBuildConfigInputSchema.parse({
        path: artifactPath,
        ...extra,
      }),
    ),
  );

it("reads the banner and the gzip IKCFG config after skipping a decoy marker", async () => {
  const bytes = kernelBuildConfigFixture();
  const report = await parse(bytes);
  expect(report.format).toBe("elf");
  expect(report.payload.status).toBe("uncompressed");
  expect(report.banner).toMatchObject({
    status: "present",
    text: SAMPLE_KERNEL_BANNER,
    version: "6.6.0",
    builder: "build@host",
    compiler:
      "gcc (Debian 12.2.0-14) 12.2.0, GNU ld (GNU Binutils for Debian) 2.40",
    location: { space: "file", offset: 64 },
  });
  const embedded = embeddedKernelConfig();
  const marker = bytes.indexOf(embedded);
  expect(report.config).toMatchObject({
    status: "present",
    reason: null,
    option_count: 9,
    matched_count: 9,
    marker: { space: "file", offset: marker, bytes: 8 },
    gzip: { space: "file", offset: marker + 8, bytes: embedded.length - 16 },
    end_marker: { offset: marker + embedded.length - 8, bytes: 8 },
    sha256: createHash("sha256").update(SAMPLE_KERNEL_CONFIG).digest("hex"),
  });
  expect(
    report.config.entries.map((entry) => [entry.name, entry.kind, entry.value]),
  ).toEqual([
    ["CONFIG_SECURITY_SELINUX", "y", "y"],
    ["CONFIG_STACKPROTECTOR", "y", "y"],
    ["CONFIG_MODULE_SIG", "m", "m"],
    ["CONFIG_LOCALVERSION", "string", ""],
    ["CONFIG_DEFAULT_HOSTNAME", "string", "(none)"],
    ["CONFIG_CMDLINE", "string", 'console=ttyS0 "debug"'],
    ["CONFIG_HZ", "number", "250"],
    ["CONFIG_PAGE_OFFSET", "number", "0xC0000000"],
    ["CONFIG_MODULE_SIG_FORCE", "not_set", null],
  ]);
  expect(report.coverage).toEqual({
    status: "complete",
    examined_bytes: bytes.length,
    examined_entries: 9,
  });
});

it("filters by exact name and pages without changing the option count", async () => {
  const named = await parse(kernelBuildConfigFixture(), {
    name: "CONFIG_MODULE_SIG_FORCE",
  });
  expect(named.config).toMatchObject({
    option_count: 9,
    matched_count: 1,
    name: "CONFIG_MODULE_SIG_FORCE",
    entries: [{ name: "CONFIG_MODULE_SIG_FORCE", kind: "not_set" }],
  });
  const paged = await parse(kernelBuildConfigFixture(), {
    offset: 7,
    limit: 5,
  });
  expect(paged.config.entries.map((entry) => entry.name)).toEqual([
    "CONFIG_PAGE_OFFSET",
    "CONFIG_MODULE_SIG_FORCE",
  ]);
  expect(
    (await parse(kernelBuildConfigFixture(), { offset: 50 })).config.entries,
  ).toEqual([]);
});

it("accepts a string value longer than 4096 characters", async () => {
  expect(LONG_KERNEL_CONFIG_STRING.length).toBeGreaterThan(4096);
  const report = await parse(longStringKernelConfigFixture());
  expect(report.config).toMatchObject({
    status: "present",
    option_count: 2,
  });
  expect(report.config.entries[1]).toMatchObject({
    name: "CONFIG_EXTRA_FIRMWARE",
    kind: "string",
    value: `${LONG_KERNEL_CONFIG_STRING} "q" \\`,
  });
  expect(
    (
      await parse(longStringKernelConfigFixture(), {
        name: "CONFIG_SECURITY_SELINUX",
      })
    ).config,
  ).toMatchObject({ status: "present", matched_count: 1 });
});

it.each(["disabled", "assigned"])(
  "retains a long %s config name",
  async (kind) => {
    const name = `CONFIG_${"A".repeat(260)}`;
    const option = kind === "disabled" ? `# ${name} is not set` : `${name}=y`;
    const bytes = framed(gzipSync(Buffer.from(`${option}\nCONFIG_OK=y\n`)));
    const report = await parse(bytes, { name });
    expect(report.config).toMatchObject({
      status: "present",
      option_count: 2,
      matched_count: 1,
      entries: [{ name, kind: kind === "disabled" ? "not_set" : "y" }],
    });
  },
);

it("reads the options that Linux v6.6 conf writes without a value", async () => {
  const config = [
    "CONFIG_BCM_CHIP_NUMBER=",
    "CONFIG_BCM_BASE=",
    "CONFIG_HZ=250",
    'CONFIG_LOCALVERSION=""',
    "CONFIG_EMBEDDED=y",
    "# CONFIG_MODULE_SIG is not set",
  ];
  for (const ending of ["\n", "\r\n"]) {
    const report = await parse(
      framed(gzipSync(config.map((line) => `${line}${ending}`).join(""))),
    );
    expect(report.config).toMatchObject({
      status: "present",
      reason: null,
      option_count: 6,
    });
    expect(
      report.config.entries.map(({ name, kind, value }) => [name, kind, value]),
    ).toEqual([
      ["CONFIG_BCM_CHIP_NUMBER", "empty", ""],
      ["CONFIG_BCM_BASE", "empty", ""],
      ["CONFIG_HZ", "number", "250"],
      ["CONFIG_LOCALVERSION", "string", ""],
      ["CONFIG_EMBEDDED", "y", "y"],
      ["CONFIG_MODULE_SIG", "not_set", null],
    ]);
    expect(report.coverage).toMatchObject({
      status: "complete",
      examined_entries: 6,
    });
  }
});

it("keeps an empty builder unknown and the Kconfig source spellings unchanged", async () => {
  const banner = "Linux version 6.1.0 () (gcc 12.2.0) #1 SMP";
  const text = 'oracle"quote\\slash\u2028line\u2029paragraph';
  const config = [
    `CONFIG_LOCALVERSION=${JSON.stringify(text)}`,
    "CONFIG_BARE_HEX=AbCd",
    "CONFIG_PADDED_HEX=00042",
    "CONFIG_PREFIXED_HEX=0xABcd",
    "CONFIG_NEGATIVE_INT=-42",
    "",
  ].join("\n");
  const report = await parse(
    Buffer.concat([Buffer.from(`${banner}\0`), framed(gzipSync(config))]),
  );
  expect(report.banner).toMatchObject({
    status: "present",
    text: banner,
    version: "6.1.0",
    builder: null,
    compiler: "gcc 12.2.0",
    location: { space: "file", offset: 0, bytes: banner.length },
  });
  expect(report.config.sha256).toBe(
    createHash("sha256").update(config).digest("hex"),
  );
  expect(
    report.config.entries.map(({ name, kind, value }) => [name, kind, value]),
  ).toEqual([
    ["CONFIG_LOCALVERSION", "string", text],
    ["CONFIG_BARE_HEX", "number", "AbCd"],
    ["CONFIG_PADDED_HEX", "number", "00042"],
    ["CONFIG_PREFIXED_HEX", "number", "0xABcd"],
    ["CONFIG_NEGATIVE_INT", "number", "-42"],
  ]);
});

it("refuses malformed Kconfig values without returning entries", async () => {
  for (const value of [
    '"open',
    '"bad \\q"',
    '"a"b"',
    '"tail\\"',
    '"a\rb"',
    "y\u2028",
    "xyz",
    " ",
  ]) {
    const report = await parse(framed(gzipSync(`CONFIG_X=${value}\n`)));
    expect(report.config, JSON.stringify(value)).toMatchObject({
      status: "malformed",
      reason: "config_text_invalid",
      entries: [],
    });
  }
});

it("does not treat an ordinary IKCFG_ST string as a config", async () => {
  const report = await parse(plainIkcfgStringFixture());
  expect(report.config).toMatchObject({
    status: "absent",
    reason: null,
    marker: null,
  });
  expect(report.banner.status).toBe("present");
  expect(report.coverage.status).toBe("complete");
});

it("skips a member that is not immediately followed by IKCFG_ED", async () => {
  expect((await parse(trailingBytesKernelConfigFixture())).config.status).toBe(
    "absent",
  );
});

it("reports a framed member whose text fails the grammar as malformed, not absent", async () => {
  const bytes = nonConfigGzipFixture();
  const report = await parse(bytes);
  expect(report.config).toMatchObject({
    status: "malformed",
    reason: "config_text_invalid",
    marker: { space: "file", offset: 64, bytes: 8 },
    gzip: { space: "file", offset: 72, bytes: bytes.length - 64 - 16 },
    end_marker: { space: "file", offset: bytes.length - 8, bytes: 8 },
    sha256: null,
    option_count: 0,
    entries: [],
  });
  expect(report.coverage.status).toBe("unknown");
  expect(
    report.limitations.some((line) => line.includes("not a .config")),
  ).toBe(true);
});

it("reports a framed member with a bad CRC-32 as malformed, not absent", async () => {
  const report = await parse(badCrcKernelConfigFixture());
  expect(report.config).toMatchObject({
    status: "malformed",
    reason: "config_gzip_invalid",
    marker: { offset: 64 },
    sha256: null,
    option_count: 0,
  });
  expect(report.coverage.status).toBe("unknown");
  expect(report.limitations.some((line) => line.includes("CRC-32"))).toBe(true);
});

it("reads the full little-endian gzip extra field before the config", async () => {
  const member = gzipSync(Buffer.from(SAMPLE_KERNEL_CONFIG, "latin1"));
  const header = Buffer.from(member.subarray(0, 10));
  header[3] = 0x04;
  const extra = Buffer.concat([
    Buffer.from([4, 1, 0x52, 0x45, 0, 1]),
    Buffer.alloc(256),
  ]);
  const frame = (payload: Buffer) =>
    Buffer.concat([
      Buffer.from("IKCFG_ST"),
      header,
      extra,
      payload,
      Buffer.from("IKCFG_ED"),
    ]);
  expect((await parse(frame(member.subarray(10)))).config).toMatchObject({
    status: "present",
    option_count: 9,
  });
  expect((await parse(frame(Buffer.alloc(0)))).config.status).not.toBe(
    "present",
  );
});

it("checks the optional gzip header CRC before accepting a member", async () => {
  const plain = Buffer.from(SAMPLE_KERNEL_CONFIG, "latin1");
  expect(
    (await parse(framed(headerCrcGzipMember(plain)))).config,
  ).toMatchObject({
    status: "present",
    option_count: 9,
  });
  const good = headerCrcGzipMember(plain);
  const damaged = headerCrcGzipMember(
    plain,
    (good.readUInt16LE(17) ^ 0xffff) & 0xffff,
  );
  expect((await parse(framed(damaged))).config.status).not.toBe("present");
  const payload = await parse(
    bzImageFixture(
      headerCrcGzipMember(
        Buffer.concat([
          Buffer.from(`${SAMPLE_KERNEL_BANNER}\0`, "latin1"),
          embeddedKernelConfig(),
        ]),
        0,
      ),
    ),
  );
  expect(payload.payload.status).toBe("malformed");
  expect(payload.config.reason).toBe("payload_gzip_invalid");
});

it("reports a framed member that does not decode as malformed, not absent", async () => {
  const member = gzipSync(Buffer.from(SAMPLE_KERNEL_CONFIG, "latin1"));
  const damaged = Buffer.from(member);
  damaged[10] = 0x07;
  const cutOff = member.subarray(0, member.length - 20);
  for (const body of [damaged, cutOff]) {
    const bytes = framed(body);
    const report = await parse(bytes);
    expect(report.config).toMatchObject({
      status: "malformed",
      reason: "config_gzip_invalid",
      marker: { space: "file", offset: 0, bytes: 8 },
      gzip: { space: "file", offset: 8, bytes: body.length },
      end_marker: { space: "file", offset: bytes.length - 8, bytes: 8 },
    });
    expect(report.coverage.status).toBe("unknown");
    expect(
      (await parse(Buffer.concat([bytes, embeddedKernelConfig()]))).config
        .status,
    ).toBe("present");
  }
});

it("prefers a valid config over an earlier malformed blob", async () => {
  const report = await parse(
    Buffer.concat([badCrcKernelConfigFixture(), embeddedKernelConfig()]),
  );
  expect(report.config).toMatchObject({ status: "present", option_count: 9 });
  expect(report.coverage.status).toBe("complete");
});

it("reports a truncated IKCFG member as incomplete, not absent", async () => {
  const report = await parse(truncatedKernelConfigFixture());
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_gzip_truncated",
  });
  expect(report.coverage.status).toBe("partial");
});

it.each([1, 8])(
  "reports an IKCFG member cut %i byte(s) before the end of its gzip trailer as incomplete",
  async (missing) => {
    const member = gzipSync(Buffer.from(SAMPLE_KERNEL_CONFIG, "latin1"));
    const report = await parse(
      Buffer.concat([
        Buffer.from("IKCFG_ST"),
        member.subarray(0, member.length - missing),
      ]),
    );
    expect(report.config).toMatchObject({
      status: "incomplete",
      reason: "config_gzip_truncated",
    });
    expect(report.coverage.status).toBe("partial");
  },
);

it("inflates a bzImage gzip payload and reports payload-relative offsets", async () => {
  const report = await parse(bzImageGzipFixture());
  expect(report.format).toBe("file");
  expect(report.payload).toMatchObject({
    container: "bzimage",
    codec: "gzip",
    status: "inflated",
    offset: 5 * 512 + 16,
  });
  expect(report.banner).toMatchObject({
    status: "present",
    version: "6.6.0",
    location: { space: "inflated_payload", offset: 0 },
  });
  expect(report.config).toMatchObject({
    status: "present",
    option_count: 9,
    marker: { space: "inflated_payload" },
  });
  expect(report.coverage.examined_bytes).toBe(report.payload.inflated_bytes);
});

it("names an xz bzImage payload as unsupported without searching it", async () => {
  const report = await parse(bzImageXzFixture());
  expect(report).toMatchObject({
    payload: { container: "bzimage", codec: "xz", status: "unsupported" },
    next_probe: { operation: "external_decompression" },
    banner: { status: "unknown" },
    config: { status: "unsupported", reason: "payload_codec_unsupported" },
    coverage: { status: "unsupported", examined_bytes: 0 },
  });
});

it("keeps coverage unknown for truncated and unusable bzImage payloads", async () => {
  const truncated = await parse(bzImageTruncatedGzipFixture());
  expect(truncated.payload.status).toBe("truncated");
  expect(truncated.config.reason).toBe("payload_truncated");
  expect(truncated.coverage.status).toBe("unknown");

  const old = await parse(bzImageFixture(gzipSync("x"), { version: 0x0206 }));
  expect(old.payload.status).toBe("unavailable");
  expect(old.config.reason).toBe("setup_header_payload_unavailable");
  expect(old.coverage).toMatchObject({ status: "unknown", examined_bytes: 0 });

  const short = bzImageFixture(gzipSync("x"));
  short.writeUInt32LE(0xffff, 0x24c);
  expect((await parse(short)).config.reason).toBe("payload_truncated");

  const garbage = bzImageFixture(Buffer.from("not compressed"));
  expect(await parse(garbage)).toMatchObject({
    payload: { codec: null, status: "unsupported" },
    config: { reason: "unrecognized_payload_codec" },
  });
});

it("detects the bzImage payload codec within the declared payload only", async () => {
  const image = bzImageXzFixture();
  image.writeUInt32LE(1, 0x24c);
  expect(await parse(image)).toMatchObject({
    payload: { codec: null, status: "unsupported", bytes: 1 },
    config: { reason: "unrecognized_payload_codec" },
  });
});

it("names a whole-file codec stream without inflating it", async () => {
  const report = await parse(gzipSync(Buffer.from(SAMPLE_KERNEL_CONFIG)));
  expect(report).toMatchObject({
    payload: { container: "file", codec: "gzip", status: "unsupported" },
    config: { status: "unsupported" },
    next_probe: { operation: "external_decompression" },
  });
});

it.each([
  ["little-endian ARM zImage", armZImageFixture(), null],
  ["big-endian ARM zImage", armZImageFixture("016f2818"), null],
  ["EFI zboot image", efiZbootFixture(), "gzip"],
] as const)(
  "does not report an absent config for a compressed kernel: %s",
  async (_name, bytes, codec) => {
    expect(await parse(bytes)).toMatchObject({
      format: "file",
      payload: {
        container: "file",
        codec,
        status: "unsupported",
        offset: 0,
        bytes: bytes.length,
      },
      next_probe: { operation: "external_decompression" },
      banner: { status: "unknown" },
      config: { status: "unsupported", reason: "payload_codec_unsupported" },
      coverage: { status: "unsupported", examined_bytes: 0 },
    });
  },
);

it.each([
  ["an arm64 Image that starts with MZ", "4d5a40fa00000000", 64],
  ["zimg without MZ", "000000007a696d67", 64],
  ["a zboot header cut before its payload offset", "4d5a00007a696d67", 8],
])(
  "searches a file that only resembles zboot: %s",
  async (_name, hex, size) => {
    const header = Buffer.alloc(size);
    Buffer.from(hex, "hex").copy(header);
    const report = await parse(
      size === 8 ? header : Buffer.concat([header, kernelBuildConfigFixture()]),
    );
    expect(report.payload.status).toBe("uncompressed");
    expect(report.config.option_count).toBe(size === 8 ? 0 : 9);
  },
);

it("fails closed when a config exceeds its entry or inflation budget", async () => {
  for (const [bytes, knob, maximum] of [
    [kernelBuildConfigFixture(), "max_entries", 2],
    [kernelBuildConfigFixture(), "max_config_bytes", 64],
    [bzImageGzipFixture(), "max_payload_bytes", 64],
  ] as const) {
    const failure = parse(bytes, { [knob]: maximum });
    await expect(failure).rejects.toBeInstanceOf(
      KernelBuildConfigBudgetFailure,
    );
    await expect(failure).rejects.toMatchObject({
      failure: {
        kind: "limit",
        format: "kernel-build-config",
        limit: { name: knob, maximum },
      },
    });
  }
});

it("ignores banner-shaped text that is unterminated or lacks a version", async () => {
  const bytes = Buffer.concat([
    Buffer.from("Linux version of the docs\0"),
    Buffer.from("Linux version 5.10.0"),
  ]);
  expect((await parse(bytes)).banner.status).toBe("absent");
});

const framed = (member: Buffer): Buffer =>
  Buffer.concat([Buffer.from("IKCFG_ST"), member, Buffer.from("IKCFG_ED")]);

it("reuses a positional scan window across nearby marker probes", async () => {
  const decoys = Buffer.from("IKCFG_ST compatible sample text\0".repeat(6));
  const image = Buffer.concat([decoys, embeddedKernelConfig()]);
  let reads = 0;
  const input = inspectKernelBuildConfigInputSchema.parse({
    path: artifactPath,
  });
  const report = await parseKernelBuildConfigFromHandle(
    {
      size: image.length,
      readRange: async (offset, length) => {
        reads++;
        return image.subarray(offset, offset + length);
      },
    },
    { path: artifactPath, sha256: "ab".repeat(32), bytes: image.length },
    input,
  );
  expect(report.config).toMatchObject({
    status: "present",
    marker: { space: "file", offset: decoys.length, bytes: 8 },
    option_count: 9,
  });
  expect(reads).toBeLessThanOrEqual(5);
});

it("reports the compressed candidate allowance for framed gzip and incomplete coverage without a closing marker", async () => {
  const plain = gzipSync("CONFIG_X=y\n");
  const header = Buffer.from(plain.subarray(0, 10));
  header[3] = 0x10;
  const comment = Buffer.alloc(1024 * 1024, 0x61);
  const image = framed(
    Buffer.concat([header, comment, Buffer.alloc(1), plain.subarray(10)]),
  );
  await expect(parse(image, { max_config_bytes: 64 })).rejects.toMatchObject({
    failure: {
      kind: "limit",
      limit: { name: "compressed_candidate_bytes", maximum: 1024 * 1024 },
    },
  });
  expect((await parse(image)).config).toMatchObject({
    status: "present",
    option_count: 1,
  });
  const unframed = image.subarray(0, -8);
  for (const limits of [{}, { max_config_bytes: 64 }]) {
    const report = await parse(unframed, limits);
    expect(report.config).toMatchObject({
      status: "incomplete",
      reason: "config_gzip_truncated",
    });
    expect(report.coverage.status).toBe("partial");
  }
});

it("rejects a short positional read of an admitted banner range", async () => {
  const bannerOffset = 1024;
  const banner = Buffer.from(SAMPLE_KERNEL_BANNER);
  const image = Buffer.concat([
    Buffer.alloc(bannerOffset),
    banner,
    Buffer.alloc(1),
  ]);
  const input = inspectKernelBuildConfigInputSchema.parse({
    path: artifactPath,
  });
  await expect(
    parseKernelBuildConfigFromHandle(
      {
        size: image.length,
        readRange: async (offset, length) => {
          const end = offset + length;
          if (offset === bannerOffset && length === banner.length)
            return image.subarray(offset, end - 1);
          return image.subarray(offset, end);
        },
      },
      { path: artifactPath, sha256: "ab".repeat(32), bytes: image.length },
      input,
    ),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
    message: "Kernel image ended before the admitted file range.",
  });
});

it("stops inflating decoy candidates after the candidate cap and reports incomplete", async () => {
  const decoy = framed(gzipSync(Buffer.from("hello world\n")));
  const report = await parse(
    Buffer.concat([
      ...Array.from({ length: 16 }, () => decoy),
      embeddedKernelConfig(),
    ]),
  );
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_search_exhausted",
    marker: null,
  });
  expect(report.coverage.status).toBe("partial");
  expect(
    report.limitations.some((line) => line.includes("16 IKCFG_ST gzip")),
  ).toBe(true);
});

it("caps total inflated bytes across candidates below each member's own budget", async () => {
  const decoy = framed(gzipSync(Buffer.alloc(4000, 0x61)));
  const report = await parse(
    Buffer.concat([
      ...Array.from({ length: 5 }, () => decoy),
      embeddedKernelConfig(),
    ]),
    { max_config_bytes: 4096 },
  );
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_search_exhausted",
  });
  expect(
    (
      await parse(Buffer.concat([decoy, decoy, embeddedKernelConfig()]), {
        max_config_bytes: 4096,
      })
    ).config.status,
  ).toBe("present");
});

it("charges cut-off decoy members against the total inflate budget", async () => {
  const noise = Buffer.concat(
    Array.from({ length: 1875 }, (_, index) =>
      createHash("sha256").update(String(index)).digest(),
    ),
  );
  const decoy = framed(gzipSync(noise).subarray(0, 30_000));
  const report = await parse(
    Buffer.concat([
      ...Array.from({ length: 4 }, () => decoy),
      embeddedKernelConfig(),
    ]),
    { max_config_bytes: 65536 },
  );
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_search_exhausted",
  });
});

it("does not let an oversized decoy hide a later config", async () => {
  const decoy = Buffer.concat([
    Buffer.from("IKCFG_ST"),
    gzipSync(Buffer.alloc(200_000)),
    Buffer.from("IKCFG_ED"),
  ]);
  const report = await parse(Buffer.concat([decoy, embeddedKernelConfig()]), {
    max_config_bytes: 65536,
  });
  expect(report.config).toMatchObject({ status: "present", option_count: 9 });
});

it("finds a banner after overlapping unterminated repeats in one linear scan", async () => {
  const repeats = Buffer.from("Linux version ".repeat(200_000));
  const rejected = await parse(Buffer.concat([repeats, Buffer.from([0x01])]));
  expect(rejected.banner.status).toBe("absent");
  const bytes = Buffer.concat([
    repeats,
    Buffer.from([0x01]),
    Buffer.from("Linux version x ".repeat(100)),
    Buffer.from("Linux version 6.1.0 (a@b) (gcc) #1\n"),
  ]);
  const report = await parse(bytes);
  expect(report.banner).toMatchObject({
    status: "present",
    text: "Linux version 6.1.0 (a@b) (gcc) #1",
    version: "6.1.0",
    location: { offset: bytes.length - 35, bytes: 34 },
  });
});

it("reports the link-time banner after the kbuild placeholder banner", async () => {
  const head = "Linux version 6.18.0 (u@h) (gcc 13.2.0) #";
  const other = "Linux version 1.0.0 (x@y) (cc) #2";
  const linked = `${head}1 SMP PREEMPT Tue Oct  6 19:13:07 UTC 2026`;
  for (const placeholder of [`${head} SMP PREEMPT `, `${head}1 SMP PREEMPT `]) {
    const bytes = Buffer.from(
      `${placeholder}\n\0${other}\n\0${placeholder}\n\0${linked}\n`,
    );
    expect((await parse(bytes)).banner).toMatchObject({
      text: linked,
      version: "6.18.0",
      builder: "u@h",
      compiler: "gcc 13.2.0",
      location: { offset: bytes.length - linked.length - 1 },
    });
    expect(
      (await parse(Buffer.from(`${placeholder}\n\0${other}\n`))).banner,
    ).toMatchObject({ text: placeholder, location: { offset: 0 } });
  }
});

it("honors an abort raised while the parse is running", async () => {
  const input = inspectKernelBuildConfigInputSchema.parse({
    path: artifactPath,
  });
  const gzip = gzipSync(SAMPLE_KERNEL_CONFIG);
  for (const { stage, bytes, selectedRead } of [
    {
      stage: "config marker scan",
      bytes: Buffer.alloc((1 << 20) + 128),
      selectedRead: (offset: number, length: number) =>
        offset === 0 && length > 4096,
    },
    {
      stage: "declared bzImage payload",
      bytes: bzImageFixture(gzip),
      selectedRead: (offset: number, length: number) =>
        offset === 2576 && length === gzip.length,
    },
  ]) {
    const controller = new AbortController();
    const reason = new Error(`abort during ${stage}`);
    const gate = phaseGate();
    let readsAfterBoundary = 0;
    let paused = false;
    const pending = parseKernelBuildConfigFromHandle(
      {
        size: bytes.length,
        readRange: async (offset, length) => {
          if (paused) readsAfterBoundary += 1;
          if (selectedRead(offset, length)) {
            paused = true;
            await gate.hold();
          }
          return bytes.subarray(offset, offset + length);
        },
      },
      { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
      input,
      controller.signal,
    );
    try {
      await gate.reached(pending, stage);
      controller.abort(reason);
      gate.release();
      const failure = await pending.catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected cancellation");
      expect(failure.reason).toBe("cancelled");
      expect(failure.cause).toBe(reason);
      expect(readsAfterBoundary).toBe(0);
    } finally {
      gate.release();
      await pending.catch(() => undefined);
    }
  }
});

it.each(["one long value", "no markers"] as const)(
  "yields to the event loop while scanning %s",
  async (scenario) => {
    const longValue = scenario === "one long value";
    const bytes = longValue
      ? embeddedKernelConfig(`CONFIG_EXTRA_FIRMWARE="${"a".repeat(8 << 20)}"\n`)
      : Buffer.alloc(8 << 20, 0x49);
    const input = inspectKernelBuildConfigInputSchema.parse({
      path: artifactPath,
      ...(longValue ? { max_config_bytes: 16 << 20 } : {}),
    });
    const signal = new AbortController().signal;
    const seen: number[] = [];
    let turns = 0;
    const tick = (): void => {
      turns += 1;
      timer = setImmediate(tick);
    };
    const checkpoints = vi
      .spyOn(signal, "aborted", "get")
      .mockImplementation(() => {
        seen.push(turns);
        return false;
      });
    let timer = setImmediate(tick);
    try {
      const report = await parseKernelBuildConfigFromHandle(
        bufferByteSource(bytes),
        { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
        input,
        signal,
      );
      if (longValue)
        expect(report.config).toMatchObject({
          status: "present",
          option_count: 1,
        });
      else {
        expect(report.config.status).toBe("absent");
        expect(report.banner.status).toBe("absent");
      }
      expect(
        new Set(seen.slice(longValue ? 1 : 0)).size,
      ).toBeGreaterThanOrEqual(8);
    } finally {
      clearImmediate(timer);
      checkpoints.mockRestore();
    }
  },
);
it("does not keep the decoded config alive through a one-entry page", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const KEPT = "a page value long enough to be a slice";
  const lines = Array.from(
    { length: 3500 },
    (_, index) =>
      `CONFIG_OPTION_NUMBER_${String(index)}="${"v".repeat(240)}${String(index)}"`,
  );
  const fixtures = Array.from({ length: 8 }, (_, page) =>
    embeddedKernelConfig(
      [...lines, `CONFIG_PAGE_${String(page)}="${KEPT}"`, ""].join("\n"),
    ),
  );
  const pages = [];
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  for (const [page, bytes] of fixtures.entries())
    pages.push(await parse(bytes, { name: `CONFIG_PAGE_${String(page)}` }));
  gc();
  gc();
  const retained = process.memoryUsage().heapUsed - before;
  expect(pages.map((report) => report.config.entries[0]?.value)).toEqual(
    Array.from({ length: 8 }, () => KEPT),
  );
  expect(retained).toBeLessThan(2 << 20);
});

it("finds markers that straddle a search window boundary", async () => {
  for (const shift of [1, 4, 6]) {
    const at = (1 << 20) + shift;
    const config = embeddedKernelConfig();
    const banner = Buffer.from("Linux version 6.1.0 (a@b) (gcc) #1\n");
    const bytes = Buffer.alloc((3 << 20) + config.length);
    banner.copy(bytes, at);
    config.copy(bytes, (2 << 20) + shift);
    const report = await parse(bytes);
    expect(report.banner).toMatchObject({
      status: "present",
      location: { offset: at },
    });
    expect(report.config).toMatchObject({
      status: "present",
      marker: { offset: (2 << 20) + shift },
    });
  }
});

it("retains incomplete coverage for a partial config end marker", async () => {
  const bytes = kernelBuildConfigFixture();
  const end = bytes.indexOf(
    Buffer.from("IKCFG_ED"),
    bytes.indexOf(Buffer.from("IKCFG_ST")) + 20,
  );
  const report = await parse(bytes.subarray(0, end + 7));
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_gzip_truncated",
    entries: [],
  });
  expect(report.coverage.status).toBe("partial");
});

it("reports an IKCFG gzip magic cut to its first byte as incomplete", async () => {
  const bytes = Buffer.concat([
    Buffer.from("IKCFG_ST", "latin1"),
    Buffer.from([0x1f]),
  ]);
  const report = await parse(bytes);
  expect(report.config).toMatchObject({
    status: "incomplete",
    reason: "config_gzip_truncated",
    entries: [],
  });
  expect(report.coverage.status).toBe("partial");
});

it.each([
  ["no bytes", []],
  ["a different first byte", [0x2f]],
  ["a different second byte", [0x1f, 0x00]],
] as const)(
  "keeps an IKCFG opening marker followed by %s absent",
  async (_, suffix) => {
    const bytes = Buffer.concat([
      Buffer.from("IKCFG_ST", "latin1"),
      Buffer.from(suffix),
    ]);
    const report = await parse(bytes);
    expect(report.config).toMatchObject({ status: "absent", reason: null });
    expect(report.coverage.status).toBe("complete");
  },
);

it.each([1, 2, 3])(
  "reports a bzImage setup header cut after %i HdrS byte(s) as truncated",
  async (signatureBytes) => {
    const bytes = Buffer.alloc(0x202 + signatureBytes);
    Buffer.from("HdrS").copy(bytes, 0x202, 0, signatureBytes);
    const report = await parse(bytes);
    expect(report.payload).toMatchObject({
      container: "bzimage",
      codec: null,
      status: "truncated",
      offset: null,
      bytes: null,
    });
    expect(report.config).toMatchObject({
      status: "incomplete",
      reason: "payload_truncated",
    });
  },
);

it("keeps a non-matching setup header signature prefix a plain file", async () => {
  const bytes = Buffer.alloc(0x205);
  bytes.write("Hdx", 0x202, "latin1");
  const report = await parse(bytes);
  expect(report.payload.container).toBe("file");
  expect(report.payload.status).toBe("uncompressed");
});

it("ignores marker bytes inside a gzip member", async () => {
  const bytes = Buffer.concat([
    kernelBuildConfigFixture().subarray(0, 64),
    Buffer.from("IKCFG_ST"),
    gzipSync(Buffer.from('CONFIG_LOCALVERSION="IKCFG_ED"\n'), { level: 0 }),
    Buffer.from("IKCFG_ED"),
  ]);
  expect((await parse(bytes)).config.status).toBe("present");
});
