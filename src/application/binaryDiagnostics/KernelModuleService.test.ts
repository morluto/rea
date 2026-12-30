import { expect, it } from "vitest";
import { KernelModuleService } from "./KernelModuleService.js";
import { KERNEL_MODULE_PROVIDER } from "../../domain/investigationProviders.js";
import type { KernelModule } from "../../domain/native/kernelModule.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const identity = KERNEL_MODULE_PROVIDER;
const digest = "a".repeat(64);
const report: KernelModule = {
  artifact: { path: "/artifacts/demo.ko", sha256: digest, bytes: 512 },
  format: "elf64",
  byte_order: "little",
  machine: 62,
  type: 1,
  type_name: "relocatable",
  applicability: "applicable",
  compression: null,
  next_probe: null,
  modinfo: {
    status: "present",
    location: { offset: 64, bytes: 0 },
    sha256: digest,
    entries: [],
    reason: null,
  },
  versions: {
    status: "absent",
    layout: "elf64_unsigned_long_name56",
    entry_bytes: 64,
    location: null,
    sha256: null,
    entries: [],
    reason: null,
  },
  this_module: {
    status: "absent",
    location: null,
    layout: "unknown",
  },
  ksymtab: { status: "observed", sections: [] },
  init_text: {
    status: "absent",
    location: null,
    bytes: null,
    compressed: null,
  },
  exit_text: {
    status: "absent",
    location: null,
    bytes: null,
    compressed: null,
  },
  signature: {
    status: "absent",
    magic: null,
    info: null,
    pkcs7: null,
    reason: null,
  },
  coverage: { status: "complete", examined_entries: 0 },
  limitations: ["Kernel module metadata was not executed."],
};

const inspect = (value: KernelModule) =>
  new KernelModuleService({
    identity,
    inspect: () => Promise.resolve(ok(value)),
  }).inspect({ path: report.artifact.path });

const expectInvalid = async (value: KernelModule, defect: string) => {
  expect(await inspect(value), defect).toMatchObject({
    ok: false,
    error: expect.any(AnalysisOutputError),
  });
};

it("requires a nonempty PKCS#7 range ending at the file trailer", async () => {
  const valid = {
    status: "present",
    reason: null,
    magic: { offset: 484, bytes: 28 },
    info: {
      location: { offset: 472, bytes: 12 },
      algo: 0,
      hash: 0,
      id_type: 2,
      signer_len: 0,
      key_id_len: 0,
      pad: [0, 0, 0],
      sig_len: 5,
    },
    pkcs7: { location: { offset: 467, bytes: 5 }, sha256: digest },
  } satisfies KernelModule["signature"];
  const empty = {
    ...valid,
    info: { ...valid.info, sig_len: 0 },
    pkcs7: {
      location: { offset: valid.info.location.offset, bytes: 0 },
      sha256:
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
  };
  const beforeEof = {
    ...valid,
    magic: { ...valid.magic, offset: 483 },
    info: { ...valid.info, location: { ...valid.info.location, offset: 471 } },
    pkcs7: {
      ...valid.pkcs7,
      location: { ...valid.pkcs7.location, offset: 466 },
    },
  };
  const signed = await inspect({ ...report, signature: valid });
  if (!signed.ok) throw signed.error;
  expect(signed.value.locations).toEqual(
    expect.arrayContaining([
      { kind: "file-offset-range", start: 467, end: 472 },
      { kind: "file-offset-range", start: 472, end: 484 },
      { kind: "file-offset-range", start: 484, end: 512 },
    ]),
  );
  await expectInvalid({ ...report, signature: empty }, "empty signature");
  await expectInvalid({ ...report, signature: beforeEof }, "trailing byte");
});

it("rejects a report whose entry count does not match the examined sections", async () => {
  await expectInvalid(
    { ...report, coverage: { status: "complete", examined_entries: 1 } },
    "missing entry",
  );
});

it("accepts variable-length version records only with their own layout", async () => {
  const versions = {
    status: "present",
    layout: "u32_next_u32_crc_name",
    entry_bytes: null,
    location: { offset: 64, bytes: 25 },
    sha256: digest,
    entries: [
      {
        index: 0,
        location: { offset: 64, bytes: 16 },
        crc_hex: "12345678",
        name: "printk",
        status: "observed",
        reason: null,
      },
    ],
    reason: null,
  } satisfies KernelModule["versions"];
  const value: KernelModule = {
    ...report,
    versions,
    coverage: { status: "complete", examined_entries: 1 },
  };
  expect(await inspect(value)).toMatchObject({ ok: true });
  await expectInvalid(
    { ...value, versions: { ...versions, entry_bytes: 64 } },
    "fixed record size",
  );
  await expectInvalid(
    {
      ...value,
      versions: { ...versions, layout: "elf64_unsigned_long_name56" },
    },
    "fixed layout without a record size",
  );
});

it("accepts an omitted version name only for an oversized variable-length record", async () => {
  const withRecord = (bytes: number, name: string | null): KernelModule => ({
    ...report,
    versions: {
      status: "present",
      layout: "u32_next_u32_crc_name",
      entry_bytes: null,
      location: { offset: 64, bytes: bytes + 9 },
      sha256: digest,
      entries: [
        {
          index: 0,
          location: { offset: 64, bytes },
          crc_hex: "12345678",
          name,
          status: "observed",
          reason: null,
          omitted: true,
        },
      ],
      reason: null,
    },
    coverage: { status: "partial", examined_entries: 1 },
    artifact: { ...report.artifact, bytes: 8192 },
  });
  expect(await inspect(withRecord(4108, null))).toMatchObject({ ok: true });
  await expectInvalid(withRecord(16, null), "short record");
  await expectInvalid(withRecord(4108, "printk"), "omitted name with text");
});

it.each([
  ["__ksymtab", "ksymtab_name_exceeds_limit"],
  [null, null],
] as const)(
  "rejects a __ksymtab listing whose name %s disagrees with reason %s",
  async (name, reason) => {
    await expectInvalid(
      {
        ...report,
        ksymtab: {
          status: "observed",
          sections: [
            {
              name,
              location: { offset: 64, bytes: 0 },
              compressed: false,
              reason,
            },
          ],
        },
        coverage: { status: "complete", examined_entries: 1 },
      },
      "inconsistent section name",
    );
  },
);

it("validates ksymtab strings, kcrctab, and extended_versions invariants and retains Evidence locations", async () => {
  const validExtended: KernelModule = {
    ...report,
    extended_versions: {
      status: "present",
      entry_crc_bytes: 4,
      names_section: {
        status: "present",
        location: { offset: 128, bytes: 7 },
        sha256: digest,
        count: 1,
        reason: null,
      },
      crcs_section: {
        status: "present",
        location: { offset: 140, bytes: 4 },
        sha256: digest,
        count: 1,
        reason: null,
      },
      entries: [
        {
          index: 0,
          crc_hex: "12345678",
          crc_location: { offset: 140, bytes: 4 },
          name: "printk",
          name_location: { offset: 128, bytes: 7 },
          name_sha256: digest,
          name_raw_hex: "7072696e746b00",
          status: "observed",
          reason: null,
          omitted: false,
        },
      ],
      reason: null,
    },
    ksymtab: {
      status: "observed",
      sections: [],
      strings: {
        status: "present",
        location: { offset: 160, bytes: 4 },
        sha256: digest,
        entries: [
          {
            index: 0,
            location: { offset: 160, bytes: 4 },
            value: "sym",
            raw_sha256: digest,
            raw_hex: "73796d00",
            status: "observed",
            reason: null,
            omitted: false,
          },
        ],
        reason: null,
      },
      kcrctab: {
        status: "unsupported",
        entry_bytes: null,
        location: { offset: 168, bytes: 4 },
        sha256: digest,
        entries: [],
        reason: "kcrctab_layout_unsupported",
      },
      kcrctab_gpl: {
        status: "absent",
        entry_bytes: null,
        location: null,
        sha256: null,
        entries: [],
        reason: null,
      },
    },
    coverage: { status: "partial", examined_entries: 2 },
  };
  const validResult = await inspect(validExtended);
  if (!validResult.ok) throw validResult.error;
  expect(validResult.value.locations).toEqual(
    expect.arrayContaining([
      { kind: "file-offset-range", start: 128, end: 135 },
      { kind: "file-offset-range", start: 140, end: 144 },
      { kind: "file-offset-range", start: 160, end: 164 },
      { kind: "file-offset-range", start: 168, end: 172 },
    ]),
  );

  const defects: Record<string, (value: KernelModule) => void> = {
    "unsupported CRC width": (v) => {
      v.ksymtab!.kcrctab!.entry_bytes = 4;
    },
    "CRC table past EOF": (v) => {
      v.ksymtab!.kcrctab!.location = { offset: 511, bytes: 4 };
    },
    "undercounted entries": (v) => {
      v.coverage.examined_entries = 1;
    },
    "decoded entry in unsupported CRC table": (v) => {
      v.ksymtab!.kcrctab!.entries.push({
        index: 0,
        location: { offset: 168, bytes: 4 },
        crc_hex: "abcdef01",
      });
      v.coverage.examined_entries = 3;
    },
    "wrong name count": (v) => {
      v.extended_versions!.names_section.count = 2;
    },
    "name outside section": (v) => {
      v.extended_versions!.entries[0]!.name_location = {
        offset: 200,
        bytes: 7,
      };
    },
    "name crosses section end": (v) => {
      v.extended_versions!.entries[0]!.name_location = {
        offset: 130,
        bytes: 7,
      };
    },
    "string outside section": (v) => {
      v.ksymtab!.strings!.entries[0]!.location.offset = 200;
    },
    "string crosses section end": (v) => {
      v.ksymtab!.strings!.entries[0]!.location.offset = 162;
    },
  };
  for (const [defect, mutate] of Object.entries(defects)) {
    const invalid = structuredClone(validExtended);
    mutate(invalid);
    await expectInvalid(invalid, defect);
  }
});
