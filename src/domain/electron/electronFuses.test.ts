import { describe, expect, it } from "vitest";

import { refusedAt } from "../../../tests/support/issueFacts.js";

import {
  describeElectronFuseFindings,
  ELECTRON_FUSE_BUDGETS,
  electronFuseBudgetLimit,
  electronFuseName,
  electronFuseReportSchema,
  electronFuseState,
  ELECTRON_FUSE_SENTINEL,
  ELECTRON_FUSE_STATE_BYTES,
  ELECTRON_FUSE_V1_NAMES,
  inspectElectronFusesInputSchema,
  type ElectronFuseSlice,
} from "./electronFuses.js";

const artifact = {
  selected_path: "/artifacts/Electron",
  resolved_path: "/artifacts/Electron",
  sha256: "a".repeat(64),
  bytes: 128,
  format: "mach-o" as const,
};

const sentinel = (
  offset: number,
  fuses: readonly number[],
  options?: {
    readonly version?: number | null;
    readonly declared?: number | null;
    readonly complete?: boolean;
  },
) => ({
  sentinel_offset: offset,
  wire_version: options?.version === undefined ? 1 : options.version,
  declared_length:
    options?.declared === undefined ? fuses.length : options.declared,
  fuses: fuses.map((raw, index) => ({
    index,
    name: electronFuseName(
      options?.version === undefined ? 1 : (options.version ?? 1),
      index,
    ),
    state: electronFuseState(raw),
    raw_byte: raw,
  })),
  complete: options?.complete ?? true,
});

const slice = (
  sentinels: ReturnType<typeof sentinel>[],
  index = 0,
): ElectronFuseSlice => ({
  index,
  file_offset: 0,
  size: 128,
  architecture: "arm64",
  sentinel_count: sentinels.length,
  sentinels,
});

it("validates implications across repeated FAT slices and rejects a false claim", () => {
  const slices = Array.from({ length: 128 }, (_, index) => ({
    ...slice(
      Array.from({ length: 32 }, (_, offset) =>
        sentinel(
          offset * 64,
          Array.from({ length: 8 }, () => ELECTRON_FUSE_STATE_BYTES.enabled),
        ),
      ),
      index,
    ),
    size: 4096,
  }));
  const report = {
    artifact: { ...artifact, bytes: 4096, format: "mach-o-universal" as const },
    slices,
    ...describeElectronFuseFindings(slices, "mach-o-universal"),
  };
  expect(refusedAt(electronFuseReportSchema, report)).toEqual([]);
  const last = report.runtime_implications.at(-1);
  expect(last).toBeDefined();
  expect(
    refusedAt(electronFuseReportSchema, {
      ...report,
      runtime_implications: [{ ...last, outcome: "unknown" }],
    }),
  ).toEqual(["runtime_implications.0"]);
});

describe("Electron fuse wire decoding", () => {
  it("keeps the 32-byte sentinel and version-1 names pinned", () => {
    expect(ELECTRON_FUSE_SENTINEL).toHaveLength(32);
    expect(ELECTRON_FUSE_V1_NAMES[3]).toBe("EnableNodeCliInspectArguments");
    expect(electronFuseName(1, 8)).toBe("WasmTrapHandlers");
    expect(electronFuseName(1, 9)).toBeNull();
    expect(electronFuseName(2, 0)).toBeNull();
  });

  it("preserves disabled, enabled, removed, and unknown bytes", () => {
    expect(electronFuseState(ELECTRON_FUSE_STATE_BYTES.disabled)).toBe(
      "disabled",
    );
    expect(electronFuseState(ELECTRON_FUSE_STATE_BYTES.enabled)).toBe(
      "enabled",
    );
    expect(electronFuseState(ELECTRON_FUSE_STATE_BYTES.removed)).toBe(
      "removed",
    );
    expect(electronFuseState(0x99)).toBe("unknown");
  });

  it("derives runtime implications from the fuse index and leaves unknowns unknown", () => {
    const fuses = [
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.enabled,
      0x99,
      ELECTRON_FUSE_STATE_BYTES.removed,
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.enabled,
    ];
    const report = electronFuseReportSchema.parse({
      artifact,
      slices: [slice([sentinel(8, fuses)])],
      ...describeElectronFuseFindings([slice([sentinel(8, fuses)])], "mach-o"),
    });
    expect(report.runtime_implications).toEqual([
      expect.objectContaining({
        subject: "node_cli_inspect_arguments",
        fuse_index: 3,
        outcome: "not_honored",
        relationship: "derivation",
      }),
      expect.objectContaining({
        subject: "electron_run_as_node",
        fuse_index: 0,
        outcome: "not_honored",
      }),
      expect.objectContaining({
        subject: "embedded_asar_integrity_validation",
        fuse_index: 4,
        outcome: "not_enforced",
      }),
      expect.objectContaining({
        subject: "only_load_app_from_asar",
        fuse_index: 5,
        outcome: "restricted_to_app_asar",
      }),
    ]);
    expect(report.slices[0] !== undefined && "fuses" in report.slices[0]).toBe(
      false,
    );
    expect(report.slices[0]?.sentinels[0]?.fuses[2]).toMatchObject({
      index: 2,
      name: "EnableNodeOptionsEnvironmentVariable",
      state: "unknown",
      raw_byte: 0x99,
    });
  });

  it("does not treat a short wire as disabled fuses", () => {
    const truncated = describeElectronFuseFindings(
      [
        slice([
          sentinel(8, [ELECTRON_FUSE_STATE_BYTES.enabled], {
            declared: 4,
            complete: false,
          }),
        ]),
      ],
      "mach-o",
    );
    expect(truncated.runtime_implications).toEqual([
      expect.objectContaining({
        subject: "electron_run_as_node",
        outcome: "honored",
      }),
    ]);
    expect(truncated.limitations.join(" ")).toContain("truncated");
    expect(truncated.limitations.join(" ")).toContain("fuse index 3");
  });

  it("reports every sentinel and skips implications for an unpinned wire version", () => {
    const findings = describeElectronFuseFindings(
      [
        slice([
          sentinel(8, [ELECTRON_FUSE_STATE_BYTES.enabled], { version: 2 }),
          sentinel(
            40,
            Array.from({ length: 6 }, () => ELECTRON_FUSE_STATE_BYTES.disabled),
          ),
        ]),
      ],
      "mach-o",
    );
    expect(findings.runtime_implications).toHaveLength(4);
    expect(findings.limitations.join(" ")).toContain("none is selected");
    expect(findings.limitations.join(" ")).toContain("wire version 2");
    expect(
      findings.runtime_implications.every(
        (item) => item.sentinel_offset === 40,
      ),
    ).toBe(true);
  });
});

describe("ELF embedded ASAR integrity applicability", () => {
  it("does not claim ASAR integrity enforcement for an enabled fuse on ELF", () => {
    const fuses = [
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.disabled,
      ELECTRON_FUSE_STATE_BYTES.enabled,
    ];
    const slices = [slice([sentinel(4, fuses)])];
    const elf = describeElectronFuseFindings(slices, "elf");
    expect(slices[0]?.sentinels[0]?.fuses[4]).toMatchObject({
      index: 4,
      name: "EnableEmbeddedAsarIntegrityValidation",
      state: "enabled",
      raw_byte: ELECTRON_FUSE_STATE_BYTES.enabled,
    });
    expect(
      elf.runtime_implications.find(
        (item) => item.subject === "embedded_asar_integrity_validation",
      ),
    ).toMatchObject({
      relationship: "derivation",
      fuse_index: 4,
      outcome: "unknown",
    });
    expect(elf.limitations.join(" ")).toContain("only on macOS and Windows");
    expect(
      describeElectronFuseFindings(slices, "mach-o").runtime_implications.find(
        (item) => item.subject === "embedded_asar_integrity_validation",
      ),
    ).toMatchObject({ outcome: "enforced" });
    expect(
      describeElectronFuseFindings(
        slices,
        "mach-o-universal",
      ).runtime_implications.find(
        (item) => item.subject === "embedded_asar_integrity_validation",
      ),
    ).toMatchObject({ outcome: "enforced" });
  });
});

describe("PE embedded ASAR integrity applicability", () => {
  const integrityWire = (length: number, byte: number) =>
    Array.from({ length }, (_, index) =>
      index === 4 ? byte : ELECTRON_FUSE_STATE_BYTES.disabled,
    );
  const integrity = (
    length: number,
    format: "pe" | "mach-o" | "mach-o-universal",
    byte: number = ELECTRON_FUSE_STATE_BYTES.enabled,
  ) => {
    const slices = [slice([sentinel(4, integrityWire(length, byte))])];
    const findings = describeElectronFuseFindings(slices, format);
    return {
      slices,
      findings,
      outcome: findings.runtime_implications.find(
        (item) => item.subject === "embedded_asar_integrity_validation",
      )?.outcome,
    };
  };

  it("does not claim enforcement on PE for a wire from Electron 28 or earlier", () => {
    for (const length of [5, 6, 7]) {
      const pe = integrity(length, "pe");
      expect(pe.slices[0]?.sentinels[0]?.fuses[4]).toMatchObject({
        name: "EnableEmbeddedAsarIntegrityValidation",
        state: "enabled",
      });
      expect(pe.outcome).toBe("unknown");
      expect(pe.findings.limitations.join(" ")).toContain(
        "on Windows only from Electron 30",
      );
      expect(
        electronFuseReportSchema.safeParse({
          artifact: { ...artifact, format: "pe" },
          slices: pe.slices,
          runtime_implications: pe.findings.runtime_implications.map((fact) =>
            fact.subject === "embedded_asar_integrity_validation"
              ? { ...fact, outcome: "enforced" }
              : fact,
          ),
          limitations: pe.findings.limitations,
        }).success,
      ).toBe(false);
      expect(
        integrity(length, "pe", ELECTRON_FUSE_STATE_BYTES.disabled).outcome,
      ).toBe("unknown");
      expect(integrity(length, "mach-o").outcome).toBe("enforced");
      expect(integrity(length, "mach-o-universal").outcome).toBe("enforced");
    }
  });

  it("keeps the enforcement outcome on PE for an eight- or nine-fuse wire", () => {
    for (const length of [8, 9]) {
      const pe = integrity(length, "pe");
      expect(pe.outcome).toBe("enforced");
      expect(pe.findings.limitations.join(" ")).not.toContain(
        "embedded ASAR integrity",
      );
    }
  });
});

it("rejects claimed wire bytes outside their slice and unsupported derivations", () => {
  const slices = [slice([sentinel(4, [ELECTRON_FUSE_STATE_BYTES.disabled])])];
  const findings = describeElectronFuseFindings(slices, "mach-o");
  const report = { artifact, slices, ...findings };
  expect(refusedAt(electronFuseReportSchema, report)).toEqual([]);
  expect(
    refusedAt(electronFuseReportSchema, {
      ...report,
      artifact: { ...artifact, bytes: 36 },
      slices: [{ ...slices[0], size: 36 }],
    }),
  ).toEqual(["slices.0.sentinels.0"]);
  expect(
    refusedAt(electronFuseReportSchema, {
      ...report,
      runtime_implications: findings.runtime_implications.map((fact) => ({
        ...fact,
        outcome: "honored",
      })),
    }),
  ).toEqual(["runtime_implications.0"]);
  expect(
    refusedAt(electronFuseReportSchema, {
      ...report,
      runtime_implications: [
        {
          relationship: "derivation",
          subject: "node_cli_inspect_arguments",
          fuse_index: 3,
          outcome: "honored",
          slice_index: 0,
          sentinel_offset: 4,
        },
      ],
    }),
  ).toEqual(["runtime_implications.0"]);
});

it("accepts incomplete sentinel prefixes only within a slice ending at EOF", () => {
  const accepts = (offset: number, sliceSize: number) => {
    const slices = [
      {
        ...slice([
          sentinel(offset, [], {
            version: null,
            declared: null,
            complete: false,
          }),
        ]),
        size: sliceSize,
      },
    ];
    return electronFuseReportSchema.safeParse({
      artifact,
      slices,
      ...describeElectronFuseFindings(slices, "mach-o"),
    }).success;
  };
  expect(accepts(124, 128)).toBe(true);
  expect(accepts(125, 128)).toBe(false);
  expect(accepts(128, 128)).toBe(false);
  expect(accepts(129, 128)).toBe(false);
  expect(accepts(120, 124)).toBe(false);
});

describe("Electron fuse per-call budgets", () => {
  it("defaults and bounds max_file_bytes and max_sentinels_per_slice", () => {
    expect(
      inspectElectronFusesInputSchema.parse({ path: "/artifacts/Electron" }),
    ).toEqual({
      path: "/artifacts/Electron",
      max_file_bytes: ELECTRON_FUSE_BUDGETS.max_file_bytes.default_value,
      max_sentinels_per_slice:
        ELECTRON_FUSE_BUDGETS.max_sentinels_per_slice.default_value,
      max_fuses: ELECTRON_FUSE_BUDGETS.max_fuses.default_value,
    });
    expect(
      refusedAt(inspectElectronFusesInputSchema, {
        path: "/artifacts/Electron",
        max_file_bytes: 1,
        max_sentinels_per_slice: 1,
        max_fuses: 1,
      }),
    ).toEqual([]);
    expect(
      refusedAt(inspectElectronFusesInputSchema, {
        path: "/artifacts/Electron",
        max_file_bytes: ELECTRON_FUSE_BUDGETS.max_file_bytes.maximum,
        max_sentinels_per_slice:
          ELECTRON_FUSE_BUDGETS.max_sentinels_per_slice.maximum,
        max_fuses: ELECTRON_FUSE_BUDGETS.max_fuses.maximum,
      }),
    ).toEqual([]);
    for (const field of [
      "max_file_bytes",
      "max_sentinels_per_slice",
      "max_fuses",
    ] as const)
      for (const value of [0, 1.5, ELECTRON_FUSE_BUDGETS[field].maximum + 1])
        expect(
          refusedAt(inspectElectronFusesInputSchema, {
            path: "/artifacts/Electron",
            [field]: value,
          }),
        ).toEqual([field]);
  });

  it("builds typed parameter limits with required_value only when supplied", () => {
    expect(electronFuseBudgetLimit("max_file_bytes", 64, 65)).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 64,
      unit: "bytes",
      minimum: 1,
      maximum: 4 * 1024 * 1024 * 1024,
      default_value: 1024 * 1024 * 1024,
      applies_at: "next_call",
      required_value: 65,
    });
    const sentinelLimit = electronFuseBudgetLimit("max_sentinels_per_slice", 1);
    expect(sentinelLimit).toEqual({
      control_kind: "parameter",
      parameter: "max_sentinels_per_slice",
      effective_value: 1,
      unit: "count",
      minimum: 1,
      maximum: 4096,
      default_value: 32,
      applies_at: "next_call",
    });
    expect("required_value" in sentinelLimit).toBe(false);
    const fuseLimit = electronFuseBudgetLimit("max_fuses", 64);
    expect(fuseLimit).toEqual({
      control_kind: "parameter",
      parameter: "max_fuses",
      effective_value: 64,
      unit: "count",
      minimum: 1,
      maximum: 262_144,
      default_value: 65_536,
      applies_at: "next_call",
    });
    expect("required_value" in fuseLimit).toBe(false);
  });

  it("validates a raised sentinel-count report with indexed sentinel offsets", () => {
    const count = 4096;
    const sentinels = Array.from({ length: count }, (_, index) =>
      sentinel(
        index * 64,
        Array.from({ length: 6 }, () => ELECTRON_FUSE_STATE_BYTES.enabled),
      ),
    );
    const size = count * 64;
    const slices = [{ ...slice(sentinels, 0), size }];
    const report = {
      artifact: { ...artifact, bytes: size },
      slices,
      ...describeElectronFuseFindings(slices, "mach-o"),
    };
    expect(report.runtime_implications).toHaveLength(count * 4);
    expect(refusedAt(electronFuseReportSchema, report)).toEqual([]);
    const last = report.runtime_implications.at(-1);
    if (last === undefined) throw new Error("Expected runtime implication");
    expect(
      refusedAt(electronFuseReportSchema, {
        ...report,
        runtime_implications: [
          ...report.runtime_implications.slice(0, -1),
          { ...last, sentinel_offset: size + 64 },
        ],
      }),
    ).toEqual(["runtime_implications.16383", "runtime_implications.16383"]);
  });
});
